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
  BBS_API_BASE,
  DEFAULT_PAGE_SIZE,
  downloadGoogleDriveFile,
  extractGoogleDriveUrls,
  extractUrls,
  isGoogleDriveUrl,
  isHoyolabUrl,
  parseGoogleDriveFolderFiles,
  stripHtml,
} from "./hoyolab.types.js";

export class HoyolabDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const { pathname } = parseSourceUrl(searchConfig.url);

    // Detect Single Post (/article/:id) vs Creator Collection (/creatorCollection/:id)
    const articleMatch = pathname.match(/\/article\/(\d+)/i);
    const collectionMatch = pathname.match(/\/creatorCollection\/(\d+)/i);

    if (articleMatch) {
      this.mode = "article";
      this.targetId = articleMatch[1];
      this.isSinglePost = true;
    } else if (collectionMatch) {
      this.mode = "collection";
      this.targetId = collectionMatch[1];
      this.isSinglePost = false;
    } else {
      // Fallback: check query parameter ?id=... or options
      this.targetId = this.option("id") || this.option("collectionId") || this.option("articleId");
      this.mode = this.option("mode", "collection");
      this.isSinglePost = this.mode === "article";
    }

    if (!this.targetId) {
      throw new Error(
        `[HoYoLAB] Could not determine article ID or creatorCollection ID from URL: ${searchConfig.url}`,
      );
    }

    this.pageSize = this.option("pageSize", DEFAULT_PAGE_SIZE);
    this.downloadNativeImages = this.option("downloadNativeImages", true);
    this.downloadGoogleDrive = this.option("downloadGoogleDrive", true);

    print(
      `[HoYoLAB] Initialized mode "${this.mode}" for ID ${this.targetId}`,
      "system",
    );
  }

  /**
   * Returns default headers for HoYoLAB BBS API calls.
   * @returns {Record<string, string>}
   */
  _apiHeaders() {
    return {
      ...buildBrowserHeaders({ referer: "https://www.hoyolab.com/" }),
      Origin: "https://www.hoyolab.com",
      "x-rpc-language": "en-us",
    };
  }

  /**
   * Fetches a 1-based page of items.
   * @param {number} pageNumber
   * @returns {Promise<object>}
   */
  async fetchPage(pageNumber) {
    const headers = this._apiHeaders();

    if (this.isSinglePost) {
      if (pageNumber > 1) {
        return { isSinglePost: true, post: null, pageNumber };
      }

      const apiUrl = `${BBS_API_BASE}/post/wapi/getPostFull?post_id=${this.targetId}`;
      const res = await this.http.get(apiUrl, { headers });

      if (res.data?.retcode !== 0) {
        throw new Error(
          `HoYoLAB API error (${res.data?.retcode}): ${res.data?.message || "Unknown error"}`,
        );
      }

      return {
        isSinglePost: true,
        post: res.data?.data?.post,
        pageNumber: 1,
      };
    }

    // Collection mode pagination: offset = (pageNumber - 1) * pageSize
    const offset = (pageNumber - 1) * this.pageSize;
    const apiUrl = `${BBS_API_BASE}/painter/wapi/collection/post/list?id=${this.targetId}&size=${this.pageSize}&offset=${offset}`;
    const res = await this.http.get(apiUrl, { headers });

    if (res.data?.retcode !== 0) {
      throw new Error(
        `HoYoLAB collection API error (${res.data?.retcode}): ${res.data?.message || "Unknown error"}`,
      );
    }

    const data = res.data?.data || {};
    return {
      isSinglePost: false,
      list: data.list || [],
      isLast: Boolean(data.is_last),
      pageNumber,
    };
  }

  /**
   * Parses fetched page items, pre-checking database to skip already downloaded posts.
   * @param {object} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    if (pageData.isSinglePost) {
      if (!pageData.post) return [];
      const item = this._formatPostData(pageData.post);
      return [item];
    }

    const list = pageData.list || [];
    if (list.length === 0) return [];

    // Pre-check if any posts are already saved to skip redundant getPostFull API requests
    const skipDownloaded =
      this.appConfig?.download?.skipDownloaded && this.searchConfig?.skipDownloaded !== false;
    let alreadySavedIds = new Set();

    if (skipDownloaded && this.appConfig?.database?.enabled && this.appConfig?.download?.useDatabase) {
      try {
        const candidateIds = list.map((entry) => `hoyolab_${entry.post?.post_id}`).filter(Boolean);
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
        // Fall back to standard fetching if DB query fails
      }
    }

    const headers = this._apiHeaders();
    const items = [];
    const postsToFetch = [];

    for (const entry of list) {
      const postId = entry.post?.post_id;
      if (!postId) continue;

      if (alreadySavedIds.has(`hoyolab_${postId}`)) {
        // Lightweight stub for fast skip
        items.push({
          id: postId,
          url: `https://www.hoyolab.com/article/${postId}`,
          title: entry.post?.subject || `post_${postId}`,
          images: [],
          gdriveUrls: [],
          alreadyDownloaded: true,
        });
      } else {
        postsToFetch.push(postId);
      }
    }

    // Fetch full post details only for undownloaded posts (in batches of 3)
    const BATCH_SIZE = 3;
    for (let i = 0; i < postsToFetch.length; i += BATCH_SIZE) {
      const batch = postsToFetch.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (postId) => {
          try {
            const apiUrl = `${BBS_API_BASE}/post/wapi/getPostFull?post_id=${postId}`;
            const res = await this.http.get(apiUrl, { headers });
            if (res.data?.retcode === 0 && res.data?.data?.post) {
              return this._formatPostData(res.data.data.post);
            }
            return null;
          } catch (err) {
            print(
              `[HoYoLAB] Failed to fetch full details for post #${postId}: ${err.message}`,
              "warning",
            );
            return null;
          }
        }),
      );

      for (const res of batchResults) {
        if (res) items.push(res);
      }
    }

    return items;
  }

  /**
   * Formats raw post data into a normalized item object.
   * @param {object} fullPostData
   * @returns {object}
   */
  _formatPostData(fullPostData) {
    const post = fullPostData.post || {};
    const user = fullPostData.user || {};
    const postId = String(post.post_id);
    const contentHtml = post.content || "";
    const gdriveUrls = extractGoogleDriveUrls(contentHtml);
    const candidateUrls = extractUrls(contentHtml);

    const images = (fullPostData.image_list || []).map((img) => ({
      url: img.url,
      width: img.width,
      height: img.height,
      format: img.format,
      size: img.size,
    }));

    return {
      id: postId,
      title: post.subject || `post_${postId}`,
      url: `https://www.hoyolab.com/article/${postId}`,
      author: user.nickname || "Unknown",
      createdAt: post.created_at,
      contentHtml,
      contentText: stripHtml(contentHtml),
      images,
      gdriveUrls,
      candidateUrls,
      metadata: {
        postId,
        subject: post.subject,
        author: user.nickname,
        authorUid: user.uid,
        viewCount: post.view_status,
        likeCount: post.like_num,
        gdriveUrls,
        candidateUrls,
        imagesCount: images.length,
        createdAt: post.created_at,
      },
    };
  }

  /**
   * Checks whether the orchestrator should fetch the next page.
   * @param {object} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (this.isSinglePost) return false;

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
    return `hoyolab_${item.id}`;
  }

  /**
   * Downloads an item (all native images + all linked Google Drive files).
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    const groupSegment =
      typeof this.searchConfig.group === "string" && this.searchConfig.group.trim()
        ? [sanitizeName(this.searchConfig.group)]
        : [];
    const downloadDir = this.appConfig.app?.downloadDir ?? "downloads";

    const titlePart = sanitizeName(item.title || "post").slice(0, 80).trim() || "post";
    const folderName = `${titlePart}_${item.id}`;
    const itemDir = path.join(
      downloadDir,
      ...groupSegment,
      sanitizeName(this.searchConfig.name),
      folderName,
    );

    await fs.mkdir(itemDir, { recursive: true });

    let primaryFilePath = null;
    const downloadedNative = [];
    const downloadedGdrive = [];

    // 1. Download HoYoLAB native images
    if (this.downloadNativeImages && item.images && item.images.length > 0) {
      for (let i = 0; i < item.images.length; i++) {
        const img = item.images[i];
        const ext = img.format ? `.${img.format}` : path.extname(new URL(img.url).pathname) || ".jpg";
        const filename = `image_${String(i + 1).padStart(2, "0")}${ext}`;
        const filePath = path.join(itemDir, filename);

        await this.downloadToFile(img.url, filePath, {
          headers: this._apiHeaders(),
        });
        downloadedNative.push(filename);

        if (!primaryFilePath) {
          primaryFilePath = filePath;
        }
      }
    }

    // 2. Download linked Google Drive files (if any folder or file links are found)
    if (this.downloadGoogleDrive && item.gdriveUrls && item.gdriveUrls.length > 0) {
      for (const gdriveUrl of item.gdriveUrls) {
        print(`[HoYoLAB] Resolving Google Drive link: ${gdriveUrl}`, "info");

        try {
          if (gdriveUrl.includes("/folders/")) {
            const files = await parseGoogleDriveFolderFiles(gdriveUrl, this.http);
            print(
              `[HoYoLAB] Found ${files.length} files in Google Drive folder (${gdriveUrl})`,
              "info",
            );

            for (const file of files) {
              const safeName = sanitizeName(file.name) || `gdrive_file_${file.id}`;
              const filePath = path.join(itemDir, safeName);

              const dlRes = await downloadGoogleDriveFile(file.id, filePath, this.http);
              downloadedGdrive.push({
                name: safeName,
                bytes: dlRes.bytes,
                fileId: file.id,
              });
              print(
                `[HoYoLAB] Downloaded Google Drive file: ${safeName} (${dlRes.bytes} bytes)`,
                "success",
              );

              if (!primaryFilePath) {
                primaryFilePath = filePath;
              }
            }
          } else {
            // Single Google Drive file link (/file/d/...)
            const m = gdriveUrl.match(/\/file\/d\/([a-zA-Z0-9_\-]+)/);
            if (m) {
              const fileId = m[1];
              const safeName = `gdrive_file_${fileId}`;
              const filePath = path.join(itemDir, safeName);
              const dlRes = await downloadGoogleDriveFile(fileId, filePath, this.http);
              downloadedGdrive.push({
                name: safeName,
                bytes: dlRes.bytes,
                fileId,
              });
              if (!primaryFilePath) {
                primaryFilePath = filePath;
              }
            }
          }
        } catch (gdriveErr) {
          print(
            `[HoYoLAB] Error downloading from Google Drive (${gdriveUrl}): ${gdriveErr.message}`,
            "warning",
          );
        }
      }
    }

    // 3. Fallback: if post had neither images nor Google Drive files, write a text summary
    if (!primaryFilePath) {
      primaryFilePath = path.join(itemDir, "post.txt");
      await fs.writeFile(
        primaryFilePath,
        `${item.title}\nAuthor: ${item.author}\nDate: ${item.createdAt}\n\n${item.contentText}\n`,
        "utf-8",
      );
    }

    // Attach rich download summary to metadata
    item.metadata = {
      ...item.metadata,
      downloadedNative,
      downloadedGdrive,
    };

    return primaryFilePath;
  }
}

// Register module for hoyolab.com
registerModule(
  (url) => isHoyolabUrl(url),
  (searchConfig, appConfig) => new HoyolabDownloader(searchConfig, appConfig),
);
