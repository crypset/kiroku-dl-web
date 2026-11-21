import fs from "fs/promises";
import path from "path";
import { Op } from "sequelize";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  buildZerochanHeaders,
  buildZerochanImageHeaders,
  DEFAULT_PAGE_SIZE,
  extractZerochanJson,
  isZerochanUrl,
  parseImageDetails,
  parseZerochanUrl,
  ZEROCHAN_ORIGIN,
} from "./zerochan.types.js";

export class ZerochanDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseZerochanUrl(searchConfig.url);
    this.origin = target.origin || ZEROCHAN_ORIGIN;
    this.mode = target.mode;
    this.id = target.id;
    this.tag = target.tag;
    this.searchQuery = this.option("search", target.searchQuery);
    this.targetUser = target.username;
    this.initialPage = target.initialPage || 1;

    // Zerochan API User-Agent username (kept local in config.json or env, not committed to git)
    this.apiUser =
      this.option("username") ||
      this.appConfig?.zerochan?.username ||
      this.appConfig?.app?.zerochanUsername ||
      process.env.ZEROCHAN_USERNAME ||
      null;

    // Query parameters supported by https://www.zerochan.net/api
    this.pageSize = Math.min(
      this.option("pageSize", this.option("l", target.pageSize || DEFAULT_PAGE_SIZE)),
      250,
    );
    this.sort = this.option("sort", this.option("s", target.sort));
    this.time = this.option("time", this.option("t", target.time));
    this.dimension = this.option("dimension", this.option("d", target.dimension));
    this.color = this.option("color", this.option("c", target.color));
    this.strict = this.option("strict", target.strict);
    this.useApi = this.option("useApi", true);

    this.strictFull = this.option("strictFull", false);
    this.saveMetadata = this.option("saveMetadata", true);
    this.subfolder = this.option("subfolder", false);

    this.cookie = null;
    this.botcheckPromise = null;

    const displayTarget = this.tag || this.searchQuery || this.targetUser || this.id || "all";
    const userLabel = this.apiUser ? `apiUser: "${this.apiUser}"` : "anonymous";
    print(
      `[Zerochan] Initialized mode "${this.mode}" for ${displayTarget} (${userLabel}, pageSize: ${this.pageSize})`,
      "system",
    );
  }

  /**
   * Resolves Zerochan's anti-bot image challenge and captures the 'xbotcheck' cookie.
   * @param {string} requestUrl
   * @param {string} html
   * @returns {Promise<string|null>}
   */
  async _resolveBotcheck(requestUrl, html) {
    const imgMatch = html.match(/src="([^"]+totally-innocent-logo-image[^"]+)"/);
    if (!imgMatch) return this.cookie;

    if (this.botcheckPromise) return this.botcheckPromise;

    this.botcheckPromise = (async () => {
      try {
        const challengeUrl = `${this.origin}${imgMatch[1]}`;
        const challengeRes = await this.http.get(challengeUrl, {
          headers: buildZerochanHeaders(requestUrl, this.cookie, this.apiUser),
          validateStatus: () => true,
          timeout: 10000,
        });

        const setCookies = challengeRes.headers["set-cookie"] || [];
        const newCookie = setCookies
          .map((c) => c.split(";")[0])
          .filter((c) => c.startsWith("xbotcheck="))
          .join("; ");

        if (newCookie) {
          this.cookie = newCookie;
        }
        return this.cookie;
      } catch (err) {
        print(`[Zerochan] Failed to solve anti-bot challenge: ${err.message}`, "warning");
        return this.cookie;
      } finally {
        this.botcheckPromise = null;
      }
    })();

    return this.botcheckPromise;
  }

  /**
   * Fetches an API JSON response with automatic anti-bot challenge handling
   * and safe JSON extraction even on HTTP 500 PHP warning quirks.
   * @param {string} url
   * @returns {Promise<object|null>}
   */
  async _fetchApi(url) {
    try {
      let res = await this.http.get(url, {
        headers: buildZerochanHeaders(url, this.cookie, this.apiUser),
        validateStatus: () => true,
        timeout: 15000,
      });

      if (
        (res.status === 503 || res.status === 403) &&
        typeof res.data === "string" &&
        res.data.includes("totally-innocent-logo-image")
      ) {
        await this._resolveBotcheck(url, res.data);
        res = await this.http.get(url, {
          headers: buildZerochanHeaders(url, this.cookie, this.apiUser),
          validateStatus: () => true,
          timeout: 15000,
        });
      }

      const extracted = extractZerochanJson(res.data);
      if (extracted) {
        return extracted;
      }

      if (res.status >= 400 && res.status !== 404 && res.status !== 500) {
        print(`[Zerochan] API endpoint returned HTTP ${res.status} for ${url}`, "warning");
      }
    } catch (err) {
      print(`[Zerochan] API fetch failed for ${url}: ${err.message}`, "warning");
    }
    return null;
  }

  /**
   * Fetches a web page with automatic anti-bot challenge handling.
   * @param {string} url
   * @returns {Promise<string>}
   */
  async _fetchHtml(url) {
    let res = await this.http.get(url, {
      headers: buildZerochanHeaders(url, this.cookie, this.apiUser),
      validateStatus: () => true,
      timeout: 15000,
    });

    if (
      (res.status === 503 || res.status === 403) &&
      typeof res.data === "string" &&
      res.data.includes("totally-innocent-logo-image")
    ) {
      await this._resolveBotcheck(url, res.data);
      res = await this.http.get(url, {
        headers: buildZerochanHeaders(url, this.cookie, this.apiUser),
        validateStatus: () => true,
        timeout: 15000,
      });
    }

    if (res.status >= 400 && res.status !== 404) {
      throw new Error(`Zerochan returned HTTP ${res.status} for ${url}`);
    }

    return typeof res.data === "string" ? res.data : String(res.data || "");
  }

  /**
   * Fetches single post metadata JSON if available.
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async _fetchPostJson(id) {
    try {
      const jsonUrl = `${this.origin}/${id}?json`;
      const data = await this._fetchApi(jsonUrl);
      if (data && typeof data === "object") {
        return data;
      }
    } catch {
      // Non-critical metadata enrichment failure
    }
    return null;
  }

  /**
   * Parses thumbnail items from the #thumbs2 container in HTML (fallback parser).
   * @param {string} html
   * @returns {object[]}
   */
  _parseThumbs(html) {
    const thumbsMatch = html.match(/<ul id="thumbs2"[^>]*>([\s\S]*?)<\/ul>/);
    if (!thumbsMatch) return [];

    const items = [];
    const lis = [...thumbsMatch[1].matchAll(/<li[^>]*data-id="(\d+)"[^>]*>([\s\S]*?)<\/li>/g)];

    for (const match of lis) {
      const id = match[1];
      const block = match[2];

      const downloadMatch = block.match(/href="([^"]+static\.zerochan\.net\/(?!favicon)[^"]+)"/i);
      const imgMatch = block.match(/<img[^>]+data-src="([^"]+)"[^>]*alt="([^"]*)"/i);
      const titleMatch = block.match(/title="([^"]*)"/i);

      const rawDetails = titleMatch ? titleMatch[1] : "";
      const details = parseImageDetails(rawDetails);
      const name = imgMatch ? imgMatch[2].trim() : "";
      const fullUrl = downloadMatch ? downloadMatch[1] : null;
      const thumbnailUrl = imgMatch ? imgMatch[1] : null;

      items.push({
        id,
        name,
        fullUrl,
        thumbnailUrl,
        details,
        rawDetails,
      });
    }

    return items;
  }

  /**
   * Parses single image page into an item object.
   * @param {string} id
   * @param {string} html
   * @param {object|null} json
   * @returns {object}
   */
  _parseSinglePage(id, html, json = null) {
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    const rawTitle = titleMatch
      ? titleMatch[1].replace(/\s*-\s*Zerochan.*$/i, "").trim()
      : (json?.primary || `Zerochan_${id}`);

    const fullMatch = html.match(/href="([^"]+static\.zerochan\.net\/(?!favicon)[^"]+)"/i);
    const fullUrl = json?.full || (fullMatch ? fullMatch[1] : null);

    return {
      id: String(id),
      name: rawTitle,
      fullUrl,
      largeUrl: json?.large || null,
      thumbnailUrl: json?.medium || json?.small || null,
      tags: json?.tags || [],
      source: json?.source || null,
      primary: json?.primary || null,
      width: json?.width || null,
      height: json?.height || null,
      size: json?.size || null,
      hash: json?.hash || null,
    };
  }

  /**
   * Fetches a page of Zerochan posts or a single image.
   * Uses the official Zerochan JSON API (/?json, /<tag>?json) as documented
   * at https://www.zerochan.net/api, with graceful HTML scraping fallback.
   * @param {number} pageNumber
   * @returns {Promise<object>}
   */
  async fetchPage(pageNumber) {
    const page = this.initialPage + (pageNumber - 1);

    // 1. Single Post mode
    if (this.mode === "post") {
      if (pageNumber > 1) {
        return { isSinglePost: true, items: [], isLast: true, pageNumber };
      }

      const postJson = await this._fetchPostJson(this.id);
      let html = "";
      if (!postJson || !postJson.full) {
        try {
          html = await this._fetchHtml(`${this.origin}/${this.id}`);
        } catch {}
      }
      const singleItem = this._parseSinglePage(this.id, html, postJson);

      return {
        isSinglePost: true,
        items: singleItem ? [singleItem] : [],
        isLast: true,
        pageNumber: 1,
      };
    }

    // 2. Tag / Search / User mode via official JSON API
    const queryParts = ["json", `p=${page}`, `l=${this.pageSize}`];
    if (this.sort) queryParts.push(`s=${encodeURIComponent(this.sort)}`);
    if (this.time) queryParts.push(`t=${encodeURIComponent(this.time)}`);
    if (this.dimension) queryParts.push(`d=${encodeURIComponent(this.dimension)}`);
    if (this.color) queryParts.push(`c=${encodeURIComponent(this.color)}`);
    if (this.strict) queryParts.push("strict");

    const queryString = queryParts.join("&");
    const encodedTag = encodeURIComponent(this.tag || "").replace(/%20/g, "+");
    const encodedSearch = encodeURIComponent(this.searchQuery || "").replace(/%20/g, "+");
    const encodedUser = encodeURIComponent(this.targetUser || "").replace(/%20/g, "+");

    let apiUrl;
    if (this.mode === "search") {
      apiUrl = `${this.origin}/search?q=${encodedSearch}&${queryString}`;
    } else if (this.mode === "user") {
      apiUrl = `${this.origin}/user/${encodedUser}?${queryString}`;
    } else {
      apiUrl = `${this.origin}/${encodedTag}?${queryString}`;
    }

    let items = [];
    let hasNext = false;

    if (this.useApi) {
      const apiData = await this._fetchApi(apiUrl);
      if (apiData && Array.isArray(apiData.items)) {
        for (const entry of apiData.items) {
          const id = String(entry.id);
          const cleanTag = entry.tag || this.tag || "Zerochan";
          items.push({
            id,
            name: entry.tag || `Zerochan_${id}`,
            tag: entry.tag,
            tags: Array.isArray(entry.tags) ? entry.tags : [],
            width: parseInt(entry.width, 10) || null,
            height: parseInt(entry.height, 10) || null,
            md5: entry.md5 || null,
            source: entry.source || null,
            thumbnailUrl: entry.thumbnail || null,
            fullUrl: `https://static.zerochan.net/${encodeURIComponent(cleanTag)}.full.${id}.jpg`,
            largeUrl: `https://s1.zerochan.net/${encodeURIComponent(cleanTag)}.600.${id}.jpg`,
            details: {
              width: parseInt(entry.width, 10) || undefined,
              height: parseInt(entry.height, 10) || undefined,
            },
          });
        }
        hasNext = items.length >= this.pageSize;
      }
    }

    // Fallback to HTML scraping if API returned no items
    if (items.length === 0) {
      let pageUrl;
      if (this.mode === "search") {
        pageUrl = `${this.origin}/search?q=${encodedSearch}&p=${page}&l=${this.pageSize}${this.sort ? "&s=" + this.sort : ""}`;
      } else if (this.mode === "user") {
        pageUrl = `${this.origin}/user/${encodedUser}?p=${page}&l=${this.pageSize}`;
      } else {
        pageUrl = `${this.origin}/${encodedTag}?p=${page}&l=${this.pageSize}${this.sort ? "&s=" + this.sort : ""}`;
      }

      const html = await this._fetchHtml(pageUrl);
      items = this._parseThumbs(html);
      const hasNextLink =
        html.includes(`p=${page + 1}`) ||
        /<a[^>]+href="[^"]*[?&]p=\d+[^"]*"[^>]*>\s*Next/i.test(html);
      hasNext = Boolean(hasNextLink && items.length > 0);
    }

    return {
      isSinglePost: false,
      items,
      hasNext,
      pageNumber,
    };
  }

  /**
   * Pre-checks database to skip already downloaded items and prepares final item list.
   * @param {object} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    const rawItems = pageData.items || [];
    if (rawItems.length === 0) return [];

    const skipDownloaded =
      this.appConfig?.download?.skipDownloaded && this.searchConfig?.skipDownloaded !== false;
    let alreadySavedIds = new Set();

    if (skipDownloaded && this.appConfig?.database?.enabled && this.appConfig?.download?.useDatabase) {
      try {
        const candidateIds = rawItems.map((entry) => `zerochan_${entry.id}`).filter(Boolean);
        if (candidateIds.length > 0) {
          const records = await DownloadedItem.findAll({
            where: {
              searchName: this.searchConfig.name,
              itemId: { [Op.in]: candidateIds },
            },
            attributes: ["itemId"],
          });
          alreadySavedIds = new Set(records.map((r) => r.itemId));
        }
      } catch (err) {
        print(`[Zerochan] Database pre-check error: ${err.message}`, "warning");
      }
    }

    const parsedItems = [];
    for (const item of rawItems) {
      const recordId = `zerochan_${item.id}`;
      if (alreadySavedIds.has(recordId)) {
        continue;
      }

      parsedItems.push({
        id: item.id,
        recordId,
        name: item.name,
        fullUrl: item.fullUrl,
        largeUrl: item.largeUrl,
        thumbnailUrl: item.thumbnailUrl,
        pageUrl: `${this.origin}/${item.id}`,
        tag: item.tag,
        tags: item.tags,
        source: item.source,
        width: item.width,
        height: item.height,
        md5: item.md5,
        details: item.details,
        rawDetails: item.rawDetails,
        metadata: {
          id: item.id,
          name: item.name,
          tag: item.tag,
          tags: item.tags,
          source: item.source,
          width: item.width || item.details?.width,
          height: item.height || item.details?.height,
          md5: item.md5,
          pageUrl: `${this.origin}/${item.id}`,
        },
      });
    }

    return parsedItems;
  }

  /**
   * Checks if there are more pages to fetch.
   * @param {object} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (pageData.isSinglePost) return false;
    const maxPages = this.option("maxPages");
    if (maxPages && pageData.pageNumber >= maxPages) return false;
    return Boolean(pageData.hasNext);
  }

  /**
   * Unique ID for skipDownloaded tracking.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    return item.recordId || `zerochan_${item.id}`;
  }

  /**
   * Downloads an image and its metadata sidecar.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    // If not already enriched with tags / details, fetch JSON endpoint
    let postJson = null;
    if (!item.tags || item.tags.length === 0) {
      postJson = await this._fetchPostJson(item.id);
      if (postJson) {
        item.fullUrl = postJson.full || item.fullUrl;
        item.largeUrl = postJson.large || item.largeUrl;
        item.tags = postJson.tags || [];
        item.source = postJson.source || item.source;
        item.metadata = {
          ...item.metadata,
          tags: postJson.tags || [],
          source: postJson.source || null,
          width: postJson.width,
          height: postJson.height,
          size: postJson.size,
          hash: postJson.hash,
        };
      }
    }

    const ext =
      item.details?.extension ||
      (item.fullUrl ? path.extname(item.fullUrl).replace(/^\./, "").split("?")[0] : null) ||
      "jpg";

    const cleanTitle = sanitizeName(item.name || item.id || "image");
    const fileName = `${cleanTitle}_${item.id}`;

    const subfolder = this.subfolder
      ? sanitizeName(this.tag || this.searchQuery || this.targetUser || "images")
      : undefined;

    const { filePath } = this.resolveItemPath({ ...item, title: fileName }, ext, { subfolder });

    // Skip downloading if file already exists on disk
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > 0 && !this.option("overwrite", false)) {
        return filePath;
      }
    } catch {
      // Proceed to download
    }

    const candidateUrls = [
      postJson?.full,
      item.fullUrl,
      `https://static.zerochan.net/${cleanTitle}.full.${item.id}.${ext}`,
      `https://static.zerochan.net/${cleanTitle}.full.${item.id}.jpg`,
      `https://static.zerochan.net/${cleanTitle}.full.${item.id}.png`,
      `https://static.zerochan.net/${cleanTitle}.full.${item.id}.webp`,
    ];

    if (!this.strictFull) {
      if (postJson?.large) candidateUrls.push(postJson.large);
      if (item.largeUrl) candidateUrls.push(item.largeUrl);
      candidateUrls.push(`https://s1.zerochan.net/${cleanTitle}.600.${item.id}.jpg`);
      if (item.thumbnailUrl) candidateUrls.push(item.thumbnailUrl);
    }

    const uniqueCandidates = [...new Set(candidateUrls.filter(Boolean))];
    let downloaded = false;

    for (const dlUrl of uniqueCandidates) {
      try {
        await this.downloadToFile(dlUrl, filePath, {
          headers: buildZerochanImageHeaders(
            item.pageUrl || `${this.origin}/`,
            this.apiUser,
          ),
          timeout: 45000,
        });
        downloaded = true;
        break;
      } catch {
        // Try next candidate URL
      }
    }

    if (!downloaded) {
      throw new Error(`Failed to download image for Zerochan post #${item.id} across all candidates`);
    }

    return filePath;
  }
}

// Register module for Zerochan across all *.zerochan.net URLs
registerModule(
  (url) => isZerochanUrl(url),
  (searchConfig, appConfig) => new ZerochanDownloader(searchConfig, appConfig),
);
