import fs from "fs/promises";
import path from "path";
import { Op } from "sequelize";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { buildBrowserHeaders } from "../../shared/http.client.js";
import { parseSourceUrl } from "../../shared/query.params.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  cleanPostContentToMarkdown,
  decodeHtmlEntities,
  DEFAULT_PAGE_SIZE,
  extractPostMedia,
  GACHOK_API_BASE,
  isGachokUrl,
} from "./gachok.types.js";

export class GachokDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    this.downloadPdf = this.option("downloadPdf", true);
    this.downloadImages = this.option("downloadImages", true);
    this.saveMarkdown = this.option("saveMarkdown", true);
    this.pageSize = Math.min(this.option("pageSize", DEFAULT_PAGE_SIZE), 100);

    // Initial parsing of target URL
    const { pathname, query } = parseSourceUrl(searchConfig.url);
    this.pathname = pathname;
    this.query = query;

    // Target configuration (resolved lazily in _resolveTarget)
    this.targetMode = null; // 'post' | 'category' | 'tag' | 'search' | 'all'
    this.targetId = null;
    this.targetSlug = null;
    this.searchQuery = null;
    this.preloadedPost = null;

    // Check for explicit options override or query parameters
    const pParam = query.p;
    const sParam = query.s || this.option("search");

    if (pParam) {
      this.targetMode = "post";
      this.targetId = pParam;
    } else if (sParam) {
      this.targetMode = "search";
      this.searchQuery = sParam;
    } else if (this.option("category")) {
      this.targetMode = "category";
      this.targetSlug = this.option("category");
    } else if (this.option("tag")) {
      this.targetMode = "tag";
      this.targetSlug = this.option("tag");
    }

    print(`[Gachok] Initialized for URL: ${searchConfig.url}`, "system");
  }

  /**
   * Browser headers for gachok.work requests.
   * @returns {Record<string, string>}
   */
  _headers() {
    return {
      ...buildBrowserHeaders({ referer: "https://gachok.work/" }),
      Origin: "https://gachok.work",
      Accept: "application/json, text/html, */*",
      "Accept-Language": "uk,en-US;q=0.9,en;q=0.8",
    };
  }

  /**
   * Dynamically resolves the target mode (single post, category, tag, or catalog).
   */
  async _resolveTarget() {
    if (this.targetMode) {
      if (this.targetMode === "category" && !this.targetId && this.targetSlug) {
        const catRes = await this.http.get(
          `${GACHOK_API_BASE}/categories?slug=${encodeURIComponent(this.targetSlug)}`,
          { headers: this._headers() },
        );
        if (catRes.data && catRes.data.length > 0) {
          this.targetId = catRes.data[0].id;
        }
      } else if (this.targetMode === "tag" && !this.targetId && this.targetSlug) {
        const tagRes = await this.http.get(
          `${GACHOK_API_BASE}/tags?slug=${encodeURIComponent(this.targetSlug)}`,
          { headers: this._headers() },
        );
        if (tagRes.data && tagRes.data.length > 0) {
          this.targetId = tagRes.data[0].id;
        }
      }
      return;
    }

    const segments = this.pathname.split("/").filter(Boolean);

    // Root path -> all catalog posts
    if (segments.length === 0) {
      this.targetMode = "all";
      print("[Gachok] Mode resolved to: All posts (catalog)", "info");
      return;
    }

    // Explicit category prefix: /category/<slug>/
    if (segments[0] === "category" && segments[1]) {
      this.targetSlug = segments[1];
      const catRes = await this.http.get(
        `${GACHOK_API_BASE}/categories?slug=${encodeURIComponent(this.targetSlug)}`,
        { headers: this._headers() },
      );
      if (catRes.data && catRes.data.length > 0) {
        this.targetMode = "category";
        this.targetId = catRes.data[0].id;
        print(`[Gachok] Mode resolved to Category: ${catRes.data[0].name} (#${this.targetId})`, "info");
        return;
      }
    }

    // Explicit tag prefix: /tag/<slug>/
    if (segments[0] === "tag" && segments[1]) {
      this.targetSlug = segments[1];
      const tagRes = await this.http.get(
        `${GACHOK_API_BASE}/tags?slug=${encodeURIComponent(this.targetSlug)}`,
        { headers: this._headers() },
      );
      if (tagRes.data && tagRes.data.length > 0) {
        this.targetMode = "tag";
        this.targetId = tagRes.data[0].id;
        print(`[Gachok] Mode resolved to Tag: ${tagRes.data[0].name} (#${this.targetId})`, "info");
        return;
      }
    }

    // Last segment is either post slug or category slug
    const lastSegment = segments[segments.length - 1];

    // 1. Try resolving as a single post slug
    try {
      const postRes = await this.http.get(
        `${GACHOK_API_BASE}/posts?slug=${encodeURIComponent(lastSegment)}&_embed=true`,
        { headers: this._headers() },
      );
      if (postRes.data && postRes.data.length > 0) {
        this.targetMode = "post";
        this.preloadedPost = postRes.data[0];
        this.targetId = this.preloadedPost.id;
        print(
          `[Gachok] Mode resolved to Single Post: "${decodeHtmlEntities(this.preloadedPost.title?.rendered)}" (#${this.targetId})`,
          "info",
        );
        return;
      }
    } catch {
      // Continue to category check
    }

    // 2. Try resolving as a category slug
    try {
      const catRes = await this.http.get(
        `${GACHOK_API_BASE}/categories?slug=${encodeURIComponent(lastSegment)}`,
        { headers: this._headers() },
      );
      if (catRes.data && catRes.data.length > 0) {
        this.targetMode = "category";
        this.targetId = catRes.data[0].id;
        this.targetSlug = lastSegment;
        print(`[Gachok] Mode resolved to Category: ${catRes.data[0].name} (#${this.targetId})`, "info");
        return;
      }
    } catch {
      // Continue to tag check
    }

    // 3. Try resolving as a tag slug
    try {
      const tagRes = await this.http.get(
        `${GACHOK_API_BASE}/tags?slug=${encodeURIComponent(lastSegment)}`,
        { headers: this._headers() },
      );
      if (tagRes.data && tagRes.data.length > 0) {
        this.targetMode = "tag";
        this.targetId = tagRes.data[0].id;
        this.targetSlug = lastSegment;
        print(`[Gachok] Mode resolved to Tag: ${tagRes.data[0].name} (#${this.targetId})`, "info");
        return;
      }
    } catch {
      // Fallback
    }

    // Default fallback: all posts
    this.targetMode = "all";
    print("[Gachok] Mode fallback to: All posts", "info");
  }

  /**
   * Fetches a page of posts from WordPress REST API.
   * @param {number} pageNumber
   * @returns {Promise<object>}
   */
  async fetchPage(pageNumber) {
    if (!this.targetMode) {
      await this._resolveTarget();
    }

    // Single post mode
    if (this.targetMode === "post") {
      if (pageNumber > 1) {
        return { isSinglePost: true, posts: [], isLast: true, pageNumber };
      }

      if (this.preloadedPost) {
        return {
          isSinglePost: true,
          posts: [this.preloadedPost],
          isLast: true,
          pageNumber: 1,
        };
      }

      const res = await this.http.get(`${GACHOK_API_BASE}/posts/${this.targetId}?_embed=true`, {
        headers: this._headers(),
      });
      return {
        isSinglePost: true,
        posts: res.data ? [res.data] : [],
        isLast: true,
        pageNumber: 1,
      };
    }

    // Catalog / Category / Tag / Search mode
    const params = {
      per_page: this.pageSize,
      page: pageNumber,
      _embed: true,
    };

    if (this.targetMode === "category" && this.targetId) {
      params.categories = this.targetId;
    } else if (this.targetMode === "tag" && this.targetId) {
      params.tags = this.targetId;
    } else if (this.targetMode === "search" && this.searchQuery) {
      params.search = this.searchQuery;
    }

    const res = await this.http.get(`${GACHOK_API_BASE}/posts`, {
      params,
      headers: this._headers(),
    });

    const totalPages = parseInt(res.headers["x-wp-totalpages"] || "1", 10);
    const totalCount = parseInt(res.headers["x-wp-total"] || "0", 10);
    const isLast = pageNumber >= totalPages;

    return {
      isSinglePost: false,
      posts: Array.isArray(res.data) ? res.data : [],
      isLast,
      pageNumber,
      totalCount,
    };
  }

  /**
   * Parses fetched posts, pre-checking the database to avoid redundant network calls.
   * @param {object} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    const rawPosts = pageData.posts || [];
    if (rawPosts.length === 0) return [];

    // Pre-check database to skip already downloaded posts instantly
    const skipDownloaded =
      this.appConfig?.download?.skipDownloaded && this.searchConfig?.skipDownloaded !== false;
    let alreadySavedIds = new Set();

    if (skipDownloaded && this.appConfig?.database?.enabled && this.appConfig?.download?.useDatabase) {
      try {
        const candidateIds = rawPosts.map((p) => `gachok_${p.id}`);
        const rows = await DownloadedItem.findAll({
          where: {
            searchName: this.searchConfig.name,
            itemId: { [Op.in]: candidateIds },
          },
          attributes: ["itemId"],
          raw: true,
        });
        alreadySavedIds = new Set(rows.map((r) => r.itemId));
      } catch {
        // Fall back to standard processing
      }
    }

    const items = [];

    for (const post of rawPosts) {
      const itemId = `gachok_${post.id}`;
      const title = decodeHtmlEntities(post.title?.rendered || `post_${post.id}`);

      if (alreadySavedIds.has(itemId)) {
        // Instant stub item for skipped post
        items.push({
          id: post.id,
          slug: post.slug,
          title,
          url: post.link,
          alreadyDownloaded: true,
          media: [],
        });
        continue;
      }

      // Fetch attached media for undownloaded post
      let attachedMedia = [];
      try {
        const mediaRes = await this.http.get(
          `${GACHOK_API_BASE}/media?parent=${post.id}&per_page=100`,
          { headers: this._headers() },
        );
        if (Array.isArray(mediaRes.data)) {
          attachedMedia = mediaRes.data;
        }
      } catch {
        // Non-critical, continue with content and embedded media
      }

      // Extract downloadable media (PDFs + full-resolution images)
      const media = extractPostMedia(post, attachedMedia);

      // Clean instructions to readable Markdown
      const markdownContent = cleanPostContentToMarkdown(post.content?.rendered, title);

      // Extract taxonomy terms (categories and tags)
      const terms = post._embedded?.["wp:term"] || [];
      const categories = (terms[0] || []).map((t) => decodeHtmlEntities(t.name));
      const tags = (terms[1] || []).map((t) => decodeHtmlEntities(t.name));

      items.push({
        id: post.id,
        slug: post.slug,
        title,
        url: post.link,
        date: post.date,
        modified: post.modified,
        categories,
        tags,
        markdownContent,
        contentHtml: post.content?.rendered || "",
        media,
        metadata: {
          postId: post.id,
          slug: post.slug,
          title,
          url: post.link,
          date: post.date,
          categories,
          tags,
          mediaCount: media.length,
        },
      });
    }

    return items;
  }

  /**
   * Determines if another page should be requested.
   * @param {object} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (this.targetMode === "post") return false;

    const maxPages = this.option("maxPages");
    if (maxPages && pageData.pageNumber >= maxPages) return false;

    return Boolean(!pageData.isLast && items.length > 0);
  }

  /**
   * Stable unique id for an item.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    return `gachok_${item.id}`;
  }

  /**
   * Downloads an item (PDF schemes, full-res illustrations, pattern.md instructions).
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    const groupSegment =
      typeof this.searchConfig.group === "string" && this.searchConfig.group.trim()
        ? [sanitizeName(this.searchConfig.group)]
        : [];
    const downloadDir = this.appConfig.app?.downloadDir ?? "downloads";

    const titlePart = sanitizeName(item.title || "pattern").slice(0, 80).trim() || "pattern";
    const folderName = `${titlePart}_${item.id}`;
    const itemDir = path.join(
      downloadDir,
      ...groupSegment,
      sanitizeName(this.searchConfig.name),
      folderName,
    );

    await fs.mkdir(itemDir, { recursive: true });

    let primaryFilePath = null;
    const downloadedPdfs = [];
    const downloadedImages = [];

    // 1. Save pattern.md with full instructions, materials, and metadata
    if (this.saveMarkdown && item.markdownContent) {
      const mdPath = path.join(itemDir, "pattern.md");
      const mdHeader = [
        `# ${item.title}`,
        "",
        `- **Джерело**: [${item.url}](${item.url})`,
        item.date ? `- **Дата публікації**: ${item.date}` : null,
        item.categories?.length ? `- **Категорії**: ${item.categories.join(", ")}` : null,
        item.tags?.length ? `- **Теги**: ${item.tags.join(", ")}` : null,
        "",
        "---",
        "",
      ]
        .filter(Boolean)
        .join("\n");

      await fs.writeFile(mdPath, `${mdHeader}\n${item.markdownContent}\n`, "utf-8");
    }

    // 2. Download media files (PDF schemes and images)
    const mediaList = item.media || [];

    for (const mediaItem of mediaList) {
      const rawUrl = mediaItem.url;
      if (!rawUrl) continue;

      const safeUrl = encodeURI(decodeURI(rawUrl));
      const parsedUrl = new URL(rawUrl);
      const originalBasename = path.basename(parsedUrl.pathname);
      const safeBasename = sanitizeName(decodeURIComponent(originalBasename));

      if (mediaItem.type === "pdf" && this.downloadPdf) {
        const pdfFileName = safeBasename.toLowerCase().endsWith(".pdf")
          ? safeBasename
          : `${safeBasename}.pdf`;
        const destPath = path.join(itemDir, pdfFileName);

        await this.downloadToFile(safeUrl, destPath, {
          headers: this._headers(),
        });
        downloadedPdfs.push(pdfFileName);
        print(`[Gachok] Downloaded scheme PDF: ${pdfFileName}`, "success");

        if (!primaryFilePath) {
          primaryFilePath = destPath;
        }
      } else if (mediaItem.type === "image" && this.downloadImages) {
        const destPath = path.join(itemDir, safeBasename);

        await this.downloadToFile(safeUrl, destPath, {
          headers: this._headers(),
        });
        downloadedImages.push(safeBasename);

        if (!primaryFilePath) {
          primaryFilePath = destPath;
        }
      }
    }

    // Fallback if no media files were downloaded
    if (!primaryFilePath) {
      primaryFilePath = path.join(itemDir, "pattern.md");
    }

    // Supplement metadata sidecar
    item.metadata = {
      ...item.metadata,
      downloadedPdfs,
      downloadedImages,
      hasMarkdown: this.saveMarkdown,
    };

    return primaryFilePath;
  }
}

// Register module for gachok.work
registerModule(
  (url) => isGachokUrl(url),
  (searchConfig, appConfig) => new GachokDownloader(searchConfig, appConfig),
);
