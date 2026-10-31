import fs from "fs/promises";
import path from "path";
import { Op } from "sequelize";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { buildBrowserHeaders } from "../../shared/http.client.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  DEFAULT_PAGE_SIZE,
  batchFetchImageInfo,
  buildOriginalCdnUrl,
  isFandomUrl,
  parseFandomUrl,
} from "./fandom.types.js";

export class FandomDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const { wikiBaseUrl, wikiName, title, mode } = parseFandomUrl(searchConfig.url);
    this.wikiBaseUrl = wikiBaseUrl;
    this.wikiName = wikiName;
    this.targetTitle = title;
    this.mode = mode;
    this.isSingleFile = mode === "file";

    this.pageSize = this.option("pageSize", DEFAULT_PAGE_SIZE);
    this.includeSubcategories = Boolean(this.option("subcategories", false));

    // Map of pageNumber -> cmcontinue pagination token
    this.cmcontinueMap = new Map();

    print(
      `[Fandom] Initialized wiki "${this.wikiName}" for ${this.mode}: "${this.targetTitle}"`,
      "system",
    );
  }

  /**
   * Returns default headers for Fandom/Wikia requests.
   * @returns {Record<string, string>}
   */
  _headers() {
    return {
      ...buildBrowserHeaders({ referer: `${this.wikiBaseUrl}/` }),
      Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    };
  }

  /**
   * Fetches a 1-based page of items.
   * @param {number} pageNumber
   * @returns {Promise<object>}
   */
  async fetchPage(pageNumber) {
    if (this.isSingleFile) {
      if (pageNumber > 1) {
        return { isSingleFile: true, titles: [], pageNumber };
      }
      return {
        isSingleFile: true,
        titles: [this.targetTitle],
        pageNumber: 1,
      };
    }

    const apiUrl = `${this.wikiBaseUrl}/api.php`;
    const params = {
      action: "query",
      format: "json",
      list: "categorymembers",
      cmtitle: this.targetTitle,
      cmtype: this.includeSubcategories ? "file|subcat" : "file",
      cmlimit: this.pageSize,
    };

    const token = this.cmcontinueMap.get(pageNumber);
    if (token) {
      params.cmcontinue = token;
    }

    const res = await this.http.get(apiUrl, {
      params,
      headers: this._headers(),
    });

    const query = res.data?.query || {};
    const members = query.categorymembers || [];
    const files = members.filter((m) => m.ns === 6);
    const subcats = members.filter((m) => m.ns === 14);

    const nextCmcontinue = res.data?.continue?.cmcontinue || null;
    if (nextCmcontinue) {
      this.cmcontinueMap.set(pageNumber + 1, nextCmcontinue);
    }

    return {
      isSingleFile: false,
      files,
      subcats,
      cmcontinue: nextCmcontinue,
      pageNumber,
    };
  }

  /**
   * Parses fetched items, retrieving full image info in batches.
   * @param {object} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    const titles = pageData.isSingleFile
      ? pageData.titles
      : (pageData.files || []).map((f) => f.title);

    if (!titles || titles.length === 0) return [];

    // Pre-check if any files are already downloaded to avoid redundant imageinfo API calls
    const skipDownloaded =
      this.appConfig?.download?.skipDownloaded && this.searchConfig?.skipDownloaded !== false;
    let alreadySavedIds = new Set();

    if (skipDownloaded && this.appConfig?.database?.enabled && this.appConfig?.download?.useDatabase) {
      try {
        const candidateIds = titles.map((t) => this.getItemId({ title: t }));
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
        // Fall back to standard query if DB check fails
      }
    }

    const items = [];
    const titlesToQuery = [];

    for (const rawTitle of titles) {
      const cleanTitle = rawTitle.replace(/^File:/i, "").trim();
      const itemId = this.getItemId({ title: cleanTitle });

      if (alreadySavedIds.has(itemId)) {
        // Lightweight stub for fast skip
        items.push({
          id: itemId,
          title: cleanTitle,
          fullTitle: rawTitle,
          url: `${this.wikiBaseUrl}/wiki/${encodeURIComponent(rawTitle)}`,
          alreadyDownloaded: true,
        });
      } else {
        titlesToQuery.push(rawTitle);
      }
    }

    // Batch query imageinfo for new titles
    if (titlesToQuery.length > 0) {
      const infoMap = await batchFetchImageInfo(this.wikiBaseUrl, titlesToQuery, this.http);

      for (const fullTitle of titlesToQuery) {
        const info = infoMap.get(fullTitle);
        if (!info) continue;

        const cleanTitle = fullTitle.replace(/^File:/i, "").trim();
        const ext = path.extname(cleanTitle).replace(/^\./, "").toLowerCase() || "png";

        items.push({
          id: info.pageId ? String(info.pageId) : sanitizeName(cleanTitle),
          title: cleanTitle,
          fullTitle,
          url: info.url,
          originalUrl: info.originalUrl,
          extension: ext,
          size: info.size,
          width: info.width,
          height: info.height,
          sha1: info.sha1,
          timestamp: info.timestamp,
          wikiUrl: info.descriptionUrl || `${this.wikiBaseUrl}/wiki/${encodeURIComponent(fullTitle)}`,
          metadata: {
            wikiName: this.wikiName,
            wikiBaseUrl: this.wikiBaseUrl,
            category: this.targetTitle,
            title: cleanTitle,
            fullTitle,
            dimensions: info.width && info.height ? `${info.width}x${info.height}` : null,
            mime: info.mime,
            sha1: info.sha1,
            size: info.size,
            uploadedAt: info.timestamp,
            wikiUrl: info.descriptionUrl,
          },
        });
      }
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
    if (this.isSingleFile) return false;

    const maxPages = this.option("maxPages");
    if (maxPages && pageData.pageNumber >= maxPages) return false;

    return Boolean(pageData.cmcontinue && items.length > 0);
  }

  /**
   * Stable unique id for an item.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    const raw = item.title || item.fullTitle || "file";
    const clean = raw.replace(/^File:/i, "").trim();
    return `fandom_${this.wikiName}_${sanitizeName(clean)}`;
  }

  /**
   * Downloads one Fandom file to disk.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    const groupSegment =
      typeof this.searchConfig.group === "string" && this.searchConfig.group.trim()
        ? [sanitizeName(this.searchConfig.group)]
        : [];
    const downloadDir = this.appConfig.app?.downloadDir ?? "downloads";

    const targetDir = path.join(
      downloadDir,
      ...groupSegment,
      sanitizeName(this.searchConfig.name),
    );

    await fs.mkdir(targetDir, { recursive: true });

    // Build clean filename: e.g. "1 Million Weibo Followers Artwork.png"
    const parsed = path.parse(item.title);
    const safeBase = sanitizeName(parsed.name);
    const ext = item.extension.startsWith(".") ? item.extension : `.${item.extension}`;
    const filePath = path.join(targetDir, `${safeBase}${ext}`);

    await this.downloadToFile(item.url, filePath, {
      headers: this._headers(),
    });

    return filePath;
  }
}

// Register module for *.fandom.com
registerModule(
  (url) => isFandomUrl(url),
  (searchConfig, appConfig) => new FandomDownloader(searchConfig, appConfig),
);
