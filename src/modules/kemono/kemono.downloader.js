import fs from "fs/promises";
import path from "path";
import { Op } from "sequelize";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { buildBrowserHeaders } from "../../shared/http.client.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  downloadGoogleDriveFile,
  extractGoogleDriveUrls,
  parseGoogleDriveFolderFiles,
} from "../hoyolab/hoyolab.types.js";
import {
  cleanHtml,
  COOMER_MIRRORS,
  DEFAULT_PAGE_SIZE,
  extractExternalLinks,
  isKemonoUrl,
  KEMONO_API_HEADERS,
  KEMONO_FILE_HEADERS,
  KEMONO_MIRRORS,
  parseKemonoUrl,
} from "./kemono.types.js";
import {
  downloadMegaUrl,
  extractMegaUrls,
  getMegaStorage,
} from "../../shared/mega.client.js";

export class KemonoDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseKemonoUrl(searchConfig.url);
    this.origin = target.origin;
    this.mode = target.mode;
    this.service = target.service;
    this.userId = target.userId;
    this.postId = target.postId;
    this.initialOffset = target.initialOffset || 0;
    this.searchQuery = this.option("search", target.searchQuery);

    this.downloadAttachments = this.option("downloadAttachments", true);
    this.downloadImages = this.option("downloadImages", true);
    this.downloadGoogleDrive = this.option("downloadGoogleDrive", true);
    this.downloadMega = this.option("downloadMega", true);
    this.fetchComments = this.option("fetchComments", true);
    this.saveMarkdown = this.option("saveMarkdown", true);
    this.saveLinksText = this.option("saveLinksText", true);
    this.preferThumbnailsOnTimeout = this.option("preferThumbnailsOnTimeout", true);

    this.pageSize = Math.min(this.option("pageSize", DEFAULT_PAGE_SIZE), 100);
    this.creatorCache = new Map();

    // Determine mirror list with primary origin first
    const isCoomer =
      /coomer/i.test(this.origin) ||
      ["onlyfans", "fansly", "candfans"].includes(this.service || "");
    this.isCoomer = isCoomer;

    // Normalize defunct legacy Coomer domains to the active mirror
    let effectiveOrigin = this.origin;
    if (/coomer\.(party|su|pub)/i.test(this.origin)) {
      effectiveOrigin = "https://coomer.st";
    }

    const baseMirrors = isCoomer ? COOMER_MIRRORS : KEMONO_MIRRORS;
    this.mirrors = [...new Set([effectiveOrigin, ...baseMirrors])];

    print(
      `[Kemono] Initialized mode "${this.mode}" for origin ${this.origin} (service: ${this.service || "all"}, user: ${this.userId || "all"}, coomer: ${isCoomer})`,
      "system",
    );
  }

  /**
   * Default headers for Kemono API requests.
   * @param {string} [referer]
   * @returns {Record<string, string>}
   */
  _apiHeaders(referer) {
    return {
      ...buildBrowserHeaders({ referer: referer || `${this.origin}/` }),
      ...KEMONO_API_HEADERS,
    };
  }

  /**
   * Default headers for binary file downloads from storage CDN nodes.
   * Storage CDN nodes reject browser User-Agents with HTTP 403, but permit CLI downloaders.
   * @param {string} [referer]
   * @returns {Record<string, string>}
   */
  _fileHeaders(referer) {
    return {
      ...KEMONO_FILE_HEADERS,
      ...(referer ? { Referer: referer } : {}),
    };
  }

  /**
   * Executes an API request with automatic failover across configured mirrors.
   * @param {string} apiPath e.g. "/api/v1/patreon/user/123/posts?o=0"
   * @param {string} [refererPath]
   * @param {object} [options]
   * @returns {Promise<{ data: any, origin: string }>}
   */
  async _fetchApiWithFailover(apiPath, refererPath = "", options = {}) {
    let lastError = null;

    for (const mirror of this.mirrors) {
      const url = `${mirror}${apiPath}`;
      const referer = `${mirror}${refererPath || apiPath}`;
      try {
        const res = await this.http.get(url, {
          headers: this._apiHeaders(referer),
          timeout: options.timeout || 15000,
          ...options,
        });
        if (res.status >= 200 && res.status < 300 && res.data !== undefined) {
          return { data: res.data, origin: mirror };
        }
      } catch (err) {
        lastError = err;
        // Non-200 or timeout: try next mirror
      }
    }

    throw lastError || new Error(`Failed to fetch ${apiPath} across all mirrors`);
  }

  /**
   * Looks up and caches the creator profile (name, service, etc.).
   * @param {string} service
   * @param {string} userId
   * @returns {Promise<{ name: string, service: string, id: string }|null>}
   */
  async _getCreatorProfile(service, userId) {
    if (!service || !userId) return null;
    const key = `${service}_${userId}`;
    if (this.creatorCache.has(key)) {
      return this.creatorCache.get(key);
    }

    try {
      const res = await this._fetchApiWithFailover(
        `/api/v1/${service}/user/${userId}/profile`,
        `/${service}/user/${userId}`,
        { timeout: 10000 },
      );
      if (res.data && res.data.name) {
        this.creatorCache.set(key, res.data);
        return res.data;
      }
    } catch {
      // Ignore non-critical profile failures
    }

    return null;
  }

  /**
   * Fetches a page of posts from Kemono or fallback mirrors.
   * @param {number} pageNumber
   * @returns {Promise<object>}
   */
  async fetchPage(pageNumber) {
    const offset = this.initialOffset + (pageNumber - 1) * this.pageSize;

    // 1. Single Post mode
    if (this.mode === "post") {
      if (pageNumber > 1) {
        return { isSinglePost: true, posts: [], isLast: true, pageNumber };
      }

      const res = await this._fetchApiWithFailover(
        `/api/v1/${this.service}/user/${this.userId}/post/${this.postId}`,
        `/${this.service}/user/${this.userId}/post/${this.postId}`,
      );

      return {
        isSinglePost: true,
        posts: res.data ? [res.data] : [],
        isLast: true,
        pageNumber: 1,
      };
    }

    // 2. Creator / User mode
    if (this.mode === "user") {
      const res = await this._fetchApiWithFailover(
        `/api/v1/${this.service}/user/${this.userId}/posts?o=${offset}`,
        `/${this.service}/user/${this.userId}`,
      );

      const posts = Array.isArray(res.data)
        ? res.data
        : (Array.isArray(res.data?.posts) ? res.data.posts : []);
      const isLast = posts.length < this.pageSize;

      return {
        isSinglePost: false,
        posts,
        isLast,
        pageNumber,
      };
    }

    // 3. Search / Recent posts mode
    const searchPath = this.searchQuery
      ? `/api/v1/posts?q=${encodeURIComponent(this.searchQuery)}&o=${offset}`
      : `/api/v1/posts?o=${offset}`;

    const res = await this._fetchApiWithFailover(searchPath, "/posts");

    let rawPosts = [];
    if (Array.isArray(res.data)) {
      rawPosts = res.data;
    } else if (res.data && Array.isArray(res.data.posts)) {
      rawPosts = res.data.posts;
    }

    const isLast = rawPosts.length < this.pageSize;

    return {
      isSinglePost: false,
      posts: rawPosts,
      isLast,
      pageNumber,
    };
  }

  /**
   * Parses fetched post objects and extracts attachments, comments, and cloud storage links.
   * Pre-checks database to skip already downloaded posts instantly.
   * @param {object} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    const rawPosts = pageData.posts || [];
    if (rawPosts.length === 0) return [];

    // Pre-check database for already downloaded posts
    const skipDownloaded =
      this.appConfig?.download?.skipDownloaded && this.searchConfig?.skipDownloaded !== false;
    let alreadySavedIds = new Set();

    if (skipDownloaded && this.appConfig?.database?.enabled && this.appConfig?.download?.useDatabase) {
      try {
        const candidateIds = rawPosts
          .map((entry) => {
            const p = entry.post || entry;
            return `kemono_${p.service}_${p.user}_${p.id}`;
          })
          .filter(Boolean);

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

    for (const entry of rawPosts) {
      const post = entry.post || entry;
      const postId = String(post.id);
      const service = String(post.service);
      const userId = String(post.user);
      const itemId = `kemono_${service}_${userId}_${postId}`;
      const title = post.title || `post_${postId}`;

      if (alreadySavedIds.has(itemId)) {
        // Fast stub item for instant orchestrator skip
        items.push({
          id: postId,
          service,
          user: userId,
          title,
          url: `${this.origin}/${service}/user/${userId}/post/${postId}`,
          alreadyDownloaded: true,
        });
        continue;
      }

      // Fetch creator name
      const profile = await this._getCreatorProfile(service, userId);
      const creatorName = profile?.name || userId;

      // Fetch comments if enabled
      let comments = [];
      if (this.fetchComments) {
        try {
          const commentsRes = await this._fetchApiWithFailover(
            `/api/v1/${service}/user/${userId}/post/${postId}/comments`,
            `/${service}/user/${userId}/post/${postId}`,
            { timeout: 8000 },
          );
          if (Array.isArray(commentsRes.data)) {
            comments = commentsRes.data;
          }
        } catch {
          // Non-critical, continue without comments
        }
      }

      // Collect attachments & files
      // Merge entry.attachments and post.attachments so no archives or images are omitted
      const attachmentsMap = new Map();
      const allAtts = [
        ...(Array.isArray(post.attachments) ? post.attachments : []),
        ...(Array.isArray(entry.attachments) ? entry.attachments : []),
      ];
      for (const a of allAtts) {
        if (!a || (!a.path && !a.name)) continue;
        const key = a.name || a.path;
        if (!attachmentsMap.has(key)) {
          attachmentsMap.set(key, a);
        } else {
          attachmentsMap.set(key, { ...attachmentsMap.get(key), ...a });
        }
      }
      const rawAttachments = [...attachmentsMap.values()];

      const previews = entry.previews || post.previews || [];
      const primaryFile =
        post.file && (post.file.path || post.file.name)
          ? post.file
          : (entry.file && (entry.file.path || entry.file.name) ? entry.file : null);

      // Extract all external links from description and comments
      const postContent = post.content || "";
      const contentLinks = extractExternalLinks(postContent);
      const commentLinks = [];

      for (const c of comments) {
        const found = extractExternalLinks(c.content || "");
        if (found.length > 0) {
          commentLinks.push({
            author: c.commenter_name || c.commenter || "Anonymous",
            published: c.published,
            links: found,
          });
        }
      }

      const allExtLinks = [
        ...contentLinks,
        ...commentLinks.flatMap((cl) => cl.links),
      ];
      const allText = postContent + " " + comments.map((c) => c.content).join(" ");
      const gdriveUrls = extractGoogleDriveUrls(allText);
      const megaUrls = extractMegaUrls(allText);

      items.push({
        id: postId,
        service,
        user: userId,
        creatorName,
        title,
        url: `${this.origin}/${service}/user/${userId}/post/${postId}`,
        published: post.published || post.added,
        content: postContent,
        contentText: cleanHtml(postContent),
        primaryFile,
        attachments: rawAttachments,
        previews,
        comments,
        contentLinks,
        commentLinks,
        allExternalLinks: [...new Set(allExtLinks)],
        gdriveUrls,
        megaUrls,
        metadata: {
          postId,
          service,
          userId,
          creatorName,
          title,
          published: post.published,
          attachmentsCount: rawAttachments.length,
          commentsCount: comments.length,
          externalLinksCount: allExtLinks.length,
          gdriveUrls,
          megaUrls,
        },
      });
    }

    return items;
  }

  /**
   * Checks whether the orchestrator should fetch the next page.
   * @param {object} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (this.mode === "post") return false;

    const maxPages = this.option("maxPages");
    if (maxPages && pageData.pageNumber >= maxPages) return false;

    return Boolean(!pageData.isLast && items.length > 0);
  }

  /**
   * Deterministic unique item ID.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    return `kemono_${item.service}_${item.user}_${item.id}`;
  }

  /**
   * Fetches post details from a mirror (primarily pawchive.pw) to obtain active storage servers
   * and live file paths when the primary Kemono nodes are unresponsive.
   * @param {string} service
   * @param {string} userId
   * @param {string} postId
   * @returns {Promise<{ file: object|null, attachments: object[] }|null>}
   */
  async _fetchMirrorPost(service, userId, postId) {
    if (!service || !userId || !postId) return null;

    const candidateMirrors = [
      ...this.mirrors.filter((m) => m !== this.origin),
      "https://pawchive.pw",
      "https://kemono.cr",
      "https://pawchive.st",
    ];
    const mirrorOrigins = [...new Set(candidateMirrors)].filter((m) => m !== this.origin);

    for (const origin of mirrorOrigins) {
      try {
        const url = `${origin}/api/v1/${service}/user/${userId}/post/${postId}`;
        const res = await this.http.get(url, {
          headers: this._apiHeaders(`${origin}/${service}/user/${userId}/post/${postId}`),
          timeout: 8000,
        });
        if (res.data) {
          const mirrorEntry = res.data.post || res.data;
          const mirrorAtts = [
            ...(Array.isArray(res.data.attachments) ? res.data.attachments : []),
            ...(Array.isArray(mirrorEntry.attachments) ? mirrorEntry.attachments : []),
          ];
          return {
            file: mirrorEntry.file || res.data.file || null,
            attachments: mirrorAtts,
          };
        }
      } catch {
        // Try next mirror
      }
    }

    return null;
  }

  /**
   * Downloads an item (primary image, attachments, archives, Google Drive files, post.md, links.txt).
   * Supports multi-mirror failover for unresponsive CDN nodes.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    const groupSegment =
      typeof this.searchConfig.group === "string" && this.searchConfig.group.trim()
        ? [sanitizeName(this.searchConfig.group)]
        : [];
    const downloadDir = this.appConfig.app?.downloadDir ?? "downloads";

    const creatorPart = sanitizeName(item.creatorName || item.user || "creator");
    const titlePart = sanitizeName(item.title || "post").slice(0, 70).trim() || "post";
    const folderName = `[${creatorPart}] ${titlePart}_${item.id}`;

    const itemDir = path.join(
      downloadDir,
      ...groupSegment,
      sanitizeName(this.searchConfig.name),
      folderName,
    );

    await fs.mkdir(itemDir, { recursive: true });

    let primaryFilePath = null;
    const downloadedFiles = [];
    const downloadedGdrive = [];
    const downloadedMega = [];
    const failedFiles = [];
    const failedMega = [];

    // 1. Save post.md with description, comments, and links
    if (this.saveMarkdown) {
      const mdPath = path.join(itemDir, "post.md");
      const mdLines = [
        `# ${item.title}`,
        "",
        `- **Автор**: ${item.creatorName} (${item.service})`,
        `- **Посилання**: [${item.url}](${item.url})`,
        item.published ? `- **Дата публікації**: ${item.published}` : null,
        "",
        "---",
        "",
        "## Опис",
        "",
        item.contentText || "*(Опис відсутній)*",
        "",
      ];

      if (item.comments && item.comments.length > 0) {
        mdLines.push("---", "", "## Коментарі", "");
        for (const c of item.comments) {
          const author = c.commenter_name || c.commenter || "Анонім";
          const date = c.published ? ` (${c.published})` : "";
          mdLines.push(`### ${author}${date}`);
          mdLines.push(cleanHtml(c.content || ""), "");
        }
      }

      if (item.allExternalLinks && item.allExternalLinks.length > 0) {
        mdLines.push("---", "", "## Зовнішні посилання", "");
        for (const link of item.allExternalLinks) {
          mdLines.push(`- [${link}](${link})`);
        }
        mdLines.push("");
      }

      await fs.writeFile(mdPath, mdLines.filter(Boolean).join("\n"), "utf-8");
    }

    // 2. Save links.txt if external links were found
    if (this.saveLinksText && item.allExternalLinks && item.allExternalLinks.length > 0) {
      const linksPath = path.join(itemDir, "links.txt");
      const linkContent = [
        `# External links found for post: ${item.title} (${item.url})`,
        ...item.allExternalLinks,
      ].join("\n");
      await fs.writeFile(linksPath, linkContent, "utf-8");
    }

    // 3. Download Google Drive files if enabled and present
    if (this.downloadGoogleDrive && item.gdriveUrls && item.gdriveUrls.length > 0) {
      for (const gdriveUrl of item.gdriveUrls) {
        print(`[Kemono] Resolving Google Drive link: ${gdriveUrl}`, "info");
        try {
          if (gdriveUrl.includes("/folders/")) {
            const files = await parseGoogleDriveFolderFiles(gdriveUrl, this.http);
            for (const file of files) {
              const safeName = sanitizeName(file.name) || `gdrive_file_${file.id}`;
              const filePath = path.join(itemDir, safeName);
              const dlRes = await downloadGoogleDriveFile(file.id, filePath, this.http);
              downloadedGdrive.push({ name: safeName, bytes: dlRes.bytes });
              print(`[Kemono] Downloaded Google Drive file: ${safeName}`, "success");
              if (!primaryFilePath) primaryFilePath = filePath;
            }
          } else {
            const m = gdriveUrl.match(/\/file\/d\/([a-zA-Z0-9_\-]+)/);
            if (m) {
              const fileId = m[1];
              const safeName = `gdrive_file_${fileId}`;
              const filePath = path.join(itemDir, safeName);
              const dlRes = await downloadGoogleDriveFile(fileId, filePath, this.http);
              downloadedGdrive.push({ name: safeName, bytes: dlRes.bytes });
              print(`[Kemono] Downloaded Google Drive file: ${safeName}`, "success");
              if (!primaryFilePath) primaryFilePath = filePath;
            }
          }
        } catch (gdriveErr) {
          print(`[Kemono] Failed Google Drive download (${gdriveUrl}): ${gdriveErr.message}`, "warning");
        }
      }
    }

    // 3b. Download MEGA files if enabled and present
    if (this.downloadMega && item.megaUrls && item.megaUrls.length > 0) {
      const megaConfig =
        this.option("mega") ||
        this.appConfig?.download?.mega ||
        this.appConfig?.app?.mega ||
        null;
      const storage = await getMegaStorage(megaConfig);

      for (const megaUrl of item.megaUrls) {
        print(`[Kemono] Resolving MEGA link: ${megaUrl}`, "info");
        try {
          const results = await downloadMegaUrl(megaUrl, itemDir, {
            storage,
            overwrite: this.option("overwrite", false),
          });
          downloadedMega.push(...results);
          for (const r of results) {
            if (!primaryFilePath) primaryFilePath = r.filePath;
          }
        } catch (megaErr) {
          failedMega.push({ url: megaUrl, error: megaErr.message });
          print(`[Kemono] Failed MEGA download (${megaUrl}): ${megaErr.message}`, "warning");
        }
      }
    }

    // 4. Download Kemono media (primary file + attachments)
    const mediaToDownload = [];

    if (this.downloadImages && item.primaryFile?.path) {
      mediaToDownload.push({
        name: item.primaryFile.name || path.basename(item.primaryFile.path),
        path: item.primaryFile.path,
        server: item.primaryFile.server,
        type: "primary",
      });
    }

    if (this.downloadAttachments && item.attachments && item.attachments.length > 0) {
      for (const att of item.attachments) {
        if (!att.path && !att.name) continue;
        // Avoid duplicate download if attachment is identical to primary file
        if (
          item.primaryFile &&
          ((att.path && att.path === item.primaryFile.path) ||
            (att.name && att.name === item.primaryFile.name))
        ) {
          continue;
        }
        mediaToDownload.push({
          name: att.name || (att.path ? path.basename(att.path) : "attachment"),
          path: att.path,
          server: att.server,
          type: "attachment",
        });
      }
    }

    // Fetch mirror post data for live storage node resolution
    const mirrorPost = await this._fetchMirrorPost(item.service, item.user, item.id);
    const mirrorFiles = [];
    if (mirrorPost) {
      if (mirrorPost.file) mirrorFiles.push(mirrorPost.file);
      if (Array.isArray(mirrorPost.attachments)) {
        mirrorFiles.push(...mirrorPost.attachments);
      }
    }

    // Helper to find matching file in mirror data
    const findMirrorMatch = (name, p) => {
      if (!mirrorFiles.length) return null;
      const cleanTargetName = (name || "").trim().toLowerCase();
      const baseTarget = path.basename(p || "").replace(/\.[^.]+$/, "").toLowerCase();

      return mirrorFiles.find((mf) => {
        const mfName = (mf.name || "").trim().toLowerCase();
        if (mfName && mfName === cleanTargetName) return true;
        const mfBase = path.basename(mf.path || "").replace(/\.[^.]+$/, "").toLowerCase();
        if (baseTarget && mfBase && baseTarget === mfBase) return true;
        return false;
      });
    };

    for (const media of mediaToDownload) {
      const rawName = media.name || path.basename(media.path || "file");
      const safeName = sanitizeName(decodeURIComponent(rawName));
      const destPath = path.join(itemDir, safeName);

      // Skip redownloading if file already exists on disk
      try {
        const stat = await fs.stat(destPath);
        if (stat.size > 0 && !this.option("overwrite", false)) {
          downloadedFiles.push(safeName);
          if (!primaryFilePath) primaryFilePath = destPath;
          continue;
        }
      } catch {
        // File does not exist, proceed to download
      }

      const candidateUrls = [];
      const isImage =
        /\.(jpe?g|png|webp|avif|gif)$/i.test(safeName) ||
        /\.(jpe?g|png|webp|avif|gif)$/i.test(media.path || "");

      // 1. Direct server node URL from post data (e.g. https://n2.pawchive.pw/data/...)
      if (media.server && media.path) {
        candidateUrls.push(`${media.server}/data${media.path}?f=${encodeURIComponent(rawName)}`);
        candidateUrls.push(`${media.server}${media.path}?f=${encodeURIComponent(rawName)}`);
      }

      // 2. Mirror match from Pawchive / alternate mirror
      const mirrorMatch = findMirrorMatch(media.name, media.path);
      if (mirrorMatch) {
        if (mirrorMatch.temp_url) {
          candidateUrls.push(mirrorMatch.temp_url);
        }
        if (mirrorMatch.server && mirrorMatch.path) {
          candidateUrls.push(
            `${mirrorMatch.server}/data${mirrorMatch.path}?f=${encodeURIComponent(rawName)}`,
          );
          candidateUrls.push(`${mirrorMatch.server}${mirrorMatch.path}?f=${encodeURIComponent(rawName)}`);
        }
      }

      // 3. Pawchive storage nodes across n1-n4
      if (media.path) {
        const pawchivePath = media.path.startsWith("/2")
          ? media.path
          : `/2${media.path.replace(/^\/+/, "")}`;
        for (const node of [
          "https://n1.pawchive.pw",
          "https://n2.pawchive.pw",
          "https://n3.pawchive.pw",
          "https://n4.pawchive.pw",
        ]) {
          candidateUrls.push(`${node}/data${pawchivePath}?f=${encodeURIComponent(rawName)}`);
        }
      }

      // 4. Coomer storage nodes across n1-n4 (if on Coomer)
      if (this.isCoomer && media.path) {
        for (const node of [
          "https://n1.coomer.st",
          "https://n2.coomer.st",
          "https://n3.coomer.st",
          "https://n4.coomer.st",
        ]) {
          candidateUrls.push(`${node}/data${media.path}?f=${encodeURIComponent(rawName)}`);
        }
      }

      // 5. Origin URL (e.g. https://kemono.cr/data/... or https://coomer.st/data/...)
      if (media.path) {
        candidateUrls.push(`${this.origin}/data${media.path}?f=${encodeURIComponent(rawName)}`);
      }

      // 6. Alternate mirror origins
      if (media.path) {
        for (const m of this.mirrors) {
          if (m !== this.origin) {
            candidateUrls.push(`${m}/data${media.path}?f=${encodeURIComponent(rawName)}`);
          }
        }
      }

      // 7. Fallback thumbnail URL for images
      if (isImage && this.preferThumbnailsOnTimeout && media.path) {
        candidateUrls.push(`${this.origin}/thumbnail/data${media.path}`);
        if (this.isCoomer) {
          candidateUrls.push(`https://img.coomer.st/thumbnail/data${media.path}`);
          candidateUrls.push(`https://coomer.st/thumbnail/data${media.path}`);
        } else {
          candidateUrls.push(`https://kemono.cr/thumbnail/data${media.path}`);
        }
        candidateUrls.push(`https://pawchive.pw/thumbnail/data${media.path}`);
      }

      // Deduplicate candidate URLs
      const uniqueCandidates = [...new Set(candidateUrls.filter(Boolean))];

      let downloaded = false;
      const fileTimeout = this.option("fileTimeout", 180000); // 3 minutes for large archives

      for (const dlUrl of uniqueCandidates) {
        try {
          const timeout = dlUrl.includes("/thumbnail/")
            ? 15000
            : (isImage ? 8000 : fileTimeout);
          await this.downloadToFile(dlUrl, destPath, {
            headers: this._fileHeaders(item.url),
            timeout,
          });
          downloaded = true;
          downloadedFiles.push(safeName);
          if (!primaryFilePath) primaryFilePath = destPath;
          break;
        } catch {
          // Try next candidate
        }
      }

      if (!downloaded) {
        failedFiles.push({ name: safeName, candidateUrls: uniqueCandidates });
        print(`[Kemono] Unable to reach storage server for ${safeName} (link saved to metadata)`, "warning");
      }
    }

    // Fallback primary file
    if (!primaryFilePath) {
      primaryFilePath = path.join(itemDir, "post.md");
    }

    item.metadata = {
      ...item.metadata,
      downloadedFiles,
      downloadedGdrive,
      downloadedMega,
      failedFiles,
      failedMega,
      externalLinks: item.allExternalLinks,
    };

    return primaryFilePath;
  }
}

// Register module for Kemono / Coomer / Pawchive across all TLDs (.cr, .su, .party, .pw, .st, etc.)
registerModule(
  (url) => isKemonoUrl(url),
  (searchConfig, appConfig) => new KemonoDownloader(searchConfig, appConfig),
);
