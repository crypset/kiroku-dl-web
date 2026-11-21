import fs from "fs/promises";
import path from "path";
import http from "http";
import https from "https";
import axios from "axios";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  decodeHtmlEntities,
  extractSeries40Details,
  isSeries40Url,
  parseSeries40Url,
  SERIES40_HOST,
} from "./series40.types.js";

export class Series40Downloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseSeries40Url(searchConfig.url);
    this.mode = target.mode; // 'game' | 'category'
    this.postId = target.postId;
    this.slug = target.slug;
    this.categoryPath = target.categoryPath;
    this.originalUrl = target.originalUrl;

    this.downloadImages = this.option("downloadImages", true);
    this.saveMarkdown = this.option("saveMarkdown", true);
    this.antileechDelayMs = this.option("antileechDelayMs", 2600);
    this.userAgent =
      this.option("userAgent") ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    this.client = axios.create({
      timeout: this.option("timeout", 60000),
      httpAgent: new http.Agent({ keepAlive: true, timeout: 60000 }),
      httpsAgent: new https.Agent({ keepAlive: true, timeout: 60000, rejectUnauthorized: false }),
    });

    print(
      `[Series40] Initialized in "${this.mode}" mode for ${searchConfig.url}`,
      "system",
    );
  }

  /**
   * Fetches raw HTML for a given page index.
   * @param {number} pageNumber - 1-based page index
   * @returns {Promise<string>}
   */
  async fetchPage(pageNumber) {
    if (this.mode === "game") {
      if (pageNumber > 1) return "";
      const res = await this.client.get(this.originalUrl, {
        headers: { "User-Agent": this.userAgent },
      });
      return typeof res.data === "string" ? res.data : "";
    }

    // Category mode
    let catUrl = `https://${SERIES40_HOST}/java_games/`;
    if (this.categoryPath) {
      catUrl += `${this.categoryPath}/`;
    }
    if (pageNumber > 1) {
      catUrl += `page/${pageNumber}/`;
    }

    try {
      const res = await this.client.get(catUrl, {
        headers: { "User-Agent": this.userAgent },
      });
      return typeof res.data === "string" ? res.data : "";
    } catch (err) {
      if (err.response?.status === 404) return "";
      throw err;
    }
  }

  /**
   * Parses raw HTML into an array of game items.
   * @param {string} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    if (!pageData) return [];

    if (this.mode === "game") {
      const details = extractSeries40Details(pageData, this.originalUrl);
      return [
        {
          id: this.postId || "game",
          title: details.title,
          url: this.originalUrl,
          details,
        },
      ];
    }

    // Extract game links from category page
    const items = [];
    const seenIds = new Set();
    const linkMatches = [
      ...pageData.matchAll(
        /<a\s+[^>]*href=["'](https?:\/\/series40\.kiev\.ua\/java_games\/(?:[^\/]+\/)?([0-9]+)-([^\/]+)\.html)["'][^>]*>(.*?)<\/a>/gi,
      ),
    ];

    for (const m of linkMatches) {
      const url = m[1];
      const id = m[2];
      const titleRaw = m[4].replace(/<[^>]+>/g, "").trim();
      const title = decodeHtmlEntities(titleRaw) || `Game ${id}`;

      if (!seenIds.has(id)) {
        seenIds.add(id);
        items.push({
          id,
          title,
          url,
        });
      }
    }

    return items;
  }

  /**
   * Stable unique id for an item.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    return `series40_${item.id}`;
  }

  /**
   * Checks if next page should be fetched.
   * @param {string} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (this.mode === "game") return false;
    if (!items || items.length === 0) return false;
    return items.length >= 5;
  }

  /**
   * Downloads game files via the 3-step antileech sequence and saves metadata.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    let details = item.details;
    if (!details) {
      const res = await this.client.get(item.url, {
        headers: { "User-Agent": this.userAgent },
      });
      details = extractSeries40Details(typeof res.data === "string" ? res.data : "", item.url);
    }

    const cleanTitle = sanitizeName(details.title || item.title || `game_${item.id}`);
    const isSingleGame = this.mode === "game" || cleanTitle === sanitizeName(this.searchConfig.name);
    const { dir: itemDir } = this.resolveItemPath(
      { title: cleanTitle, id: item.id },
      "jar",
      isSingleGame ? {} : { subfolder: cleanTitle },
    );
    await fs.mkdir(itemDir, { recursive: true });

    print(`[Series40] Processing "${details.title}" into ${itemDir}`, "info");

    const downloadedFiles = [];
    let mainFilePath = null;

    // 1. Download preview images / animated GIFs
    if (this.downloadImages && details.previewImages.length > 0) {
      for (let i = 0; i < details.previewImages.length; i++) {
        const imgUrl = details.previewImages[i];
        try {
          const parsed = new URL(imgUrl);
          const ext = path.extname(parsed.pathname) || ".gif";
          const imgName = i === 0 ? `preview${ext}` : `screenshot_${i + 1}${ext}`;
          const imgPath = path.join(itemDir, imgName);

          const imgRes = await this.client.get(imgUrl, {
            responseType: "arraybuffer",
            headers: { "User-Agent": this.userAgent, Referer: item.url },
          });

          if (imgRes.status === 200 && imgRes.data?.length > 0) {
            await fs.writeFile(imgPath, Buffer.from(imgRes.data));
            downloadedFiles.push({ name: imgName, size: imgRes.data.length });
            print(`[Series40] Saved preview: ${imgName}`, "info");
          }
        } catch (imgErr) {
          print(`[Series40] Failed downloading preview ${imgUrl}: ${imgErr.message}`, "warn");
        }
      }
    }

    // 2. Download each attachment via antileech sequence
    for (const att of details.attachments) {
      try {
        print(`[Series40] Resolving antileech attachment ${att.id}...`, "info");

        // Step 1: visit antileech landing page
        const attRes = await this.client.get(att.url, {
          headers: { "User-Agent": this.userAgent, Referer: item.url },
        });
        const attHtml = typeof attRes.data === "string" ? attRes.data : "";

        // Extract filename from <font color="#DAA520">
        const nameMatch = attHtml.match(/<font\s+color=["']#DAA520["']>([^<]+)<\/font>/i);
        const rawFileName = nameMatch ? nameMatch[1].trim() : `game_${att.id}.jar`;
        const fileName = sanitizeName(rawFileName) || `game_${att.id}.jar`;
        const destPath = path.join(itemDir, fileName);

        // Check if already on disk
        try {
          const stat = await fs.stat(destPath);
          if (stat.size > 0) {
            print(`[Series40] File already exists: ${fileName}`, "info");
            if (!mainFilePath) mainFilePath = destPath;
            downloadedFiles.push({ name: fileName, size: stat.size, cached: true });
            continue;
          }
        } catch {
          // Proceed with download
        }

        // Step 2: request getfile_test
        const testUrl = `https://${SERIES40_HOST}/antileech/getfile_test/${att.id}`;
        await this.client.get(testUrl, {
          headers: { "User-Agent": this.userAgent, Referer: att.url },
        });

        // Step 3: delay 2600ms
        await new Promise((resolve) => setTimeout(resolve, this.antileechDelayMs));

        // Step 4: stream download from getfile
        const getFileUrl = `https://${SERIES40_HOST}/antileech/getfile/${att.id}`;
        print(`[Series40] Streaming ${fileName}...`, "info");

        const dlRes = await this.client.get(getFileUrl, {
          responseType: "arraybuffer",
          headers: { "User-Agent": this.userAgent, Referer: testUrl },
          timeout: 60000,
        });

        if (dlRes.status === 200 && dlRes.data?.length > 0) {
          await fs.writeFile(destPath, Buffer.from(dlRes.data));
          downloadedFiles.push({ name: fileName, size: dlRes.data.length });
          if (!mainFilePath) mainFilePath = destPath;
          print(`[Series40] Downloaded ${fileName} (${dlRes.data.length} bytes)`, "success");
        } else {
          print(`[Series40] Failed download status ${dlRes.status} for ${fileName}`, "warn");
        }
      } catch (attErr) {
        print(`[Series40] Attachment ${att.id} error: ${attErr.message}`, "warn");
      }
    }

    // 3. Save Markdown summary
    const mdPath = path.join(itemDir, "game.md");
    if (this.saveMarkdown) {
      const mdContent = [
        `# ${details.title}`,
        "",
        `- **Service:** Series40.kiev.ua`,
        `- **ID:** ${item.id}`,
        `- **Source URL:** ${item.url}`,
        "",
        "## Description",
        "",
        details.description || "No description provided.",
        "",
        "## Downloaded Files",
        "",
        ...downloadedFiles.map((f) => `- \`${f.name}\` (${f.size} bytes${f.cached ? ", cached" : ""})`),
        "",
      ].join("\n");

      await fs.writeFile(mdPath, mdContent, "utf-8");
      if (!mainFilePath) mainFilePath = mdPath;
    }

    // 4. Save sidecar .meta.json
    const metaPath = path.join(itemDir, ".meta.json");
    const metaPayload = {
      id: item.id,
      title: details.title,
      description: details.description,
      sourceUrl: item.url,
      files: downloadedFiles,
      downloadedAt: new Date().toISOString(),
    };
    await fs.writeFile(metaPath, JSON.stringify(metaPayload, null, 2), "utf-8");

    // 5. Database tracking
    try {
      await DownloadedItem.findOrCreate({
        where: {
          searchName: this.searchConfig.name,
          itemId: this.getItemId(item),
        },
        defaults: {
          filePath: mainFilePath || mdPath,
          downloadedAt: new Date(),
        },
      });
    } catch (dbErr) {
      print(`[Series40] Database record warning: ${dbErr.message}`, "warn");
    }

    print(`[Series40] Completed "${details.title}" with ${downloadedFiles.length} file(s)`, "success");
    return mainFilePath || mdPath;
  }
}

// Auto-register with orchestrator
registerModule(isSeries40Url, (searchConfig, appConfig) => new Series40Downloader(searchConfig, appConfig));
