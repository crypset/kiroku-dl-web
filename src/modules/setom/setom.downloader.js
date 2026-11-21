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
  decodeWindows1251,
  extractSetomDetails,
  isSetomUrl,
  parseSetomUrl,
  SETOM_HOST,
} from "./setom.types.js";

export class SetomDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseSetomUrl(searchConfig.url);
    this.mode = target.mode; // 'game' | 'category'
    this.postId = target.postId;
    this.slug = target.slug;
    this.originalUrl = target.originalUrl;

    this.downloadScreenshots = this.option("downloadScreenshots", true);
    this.saveMarkdown = this.option("saveMarkdown", true);
    this.userAgent =
      this.option("userAgent") ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    this.client = axios.create({
      timeout: this.option("timeout", 60000),
      httpAgent: new http.Agent({ keepAlive: true, timeout: 60000 }),
      httpsAgent: new https.Agent({ keepAlive: true, timeout: 60000, rejectUnauthorized: false }),
    });

    print(
      `[SeTom] Initialized in "${this.mode}" mode for ${searchConfig.url}`,
      "system",
    );
  }

  /**
   * Fetches raw Windows-1251 HTML for a given page index and decodes to UTF-8 string.
   * @param {number} pageNumber - 1-based page index
   * @returns {Promise<string>}
   */
  async fetchPage(pageNumber) {
    if (this.mode === "game") {
      if (pageNumber > 1) return "";
      const res = await this.client.get(this.originalUrl, {
        responseType: "arraybuffer",
        headers: { "User-Agent": this.userAgent },
      });
      return decodeWindows1251(res.data);
    }

    // Category mode: http://se.tom.ru/java-games/ or /page/<n>/
    let catUrl = `http://${SETOM_HOST}/java-games/`;
    if (pageNumber > 1) {
      catUrl += `page/${pageNumber}/`;
    }

    try {
      const res = await this.client.get(catUrl, {
        responseType: "arraybuffer",
        headers: { "User-Agent": this.userAgent },
      });
      return decodeWindows1251(res.data);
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
      const details = extractSetomDetails(pageData, this.originalUrl);
      return [
        {
          id: this.postId || "game",
          title: details.title,
          url: this.originalUrl,
          details,
        },
      ];
    }

    // Category page: extract links matching http://se.tom.ru/java-games/{id}-{slug}.html
    const items = [];
    const seenIds = new Set();
    const linkMatches = [
      ...pageData.matchAll(
        /<a\s+[^>]*href=["'](?:https?:\/\/se\.tom\.ru)?\/java-games\/([0-9]+)-([^\/]+)\.html["'][^>]*>(.*?)<\/a>/gi,
      ),
    ];

    for (const m of linkMatches) {
      const id = m[1];
      const slug = m[2];
      const url = `http://${SETOM_HOST}/java-games/${id}-${slug}.html`;
      const titleRaw = m[3].replace(/<[^>]+>/g, "").trim();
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
    return `setom_${item.id}`;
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
    return /<a\s+[^>]*href=["'][^"']*\/java-games\/page\/[0-9]+\/?["'][^>]*>(?:Далее|&gt;&gt;)<\/a>/i.test(pageData);
  }

  /**
   * Downloads game files and assets for a single item.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    let details = item.details;
    if (!details) {
      const res = await this.client.get(item.url, {
        responseType: "arraybuffer",
        headers: { "User-Agent": this.userAgent },
      });
      const html = decodeWindows1251(res.data);
      details = extractSetomDetails(html, item.url);
    }

    const cleanTitle = sanitizeName(details.title || item.title || `game_${item.id}`);
    const isSingleGame = this.mode === "game" || cleanTitle === sanitizeName(this.searchConfig.name);
    const { dir: itemDir } = this.resolveItemPath(
      { title: cleanTitle, id: item.id },
      "jar",
      isSingleGame ? {} : { subfolder: cleanTitle },
    );
    await fs.mkdir(itemDir, { recursive: true });

    print(`[SeTom] Processing "${details.title}" into ${itemDir}`, "info");

    const downloadedFiles = [];
    let mainFilePath = null;

    // 1. Download screenshots
    if (this.downloadScreenshots && details.screenshots.length > 0) {
      for (let i = 0; i < details.screenshots.length; i++) {
        const imgUrl = details.screenshots[i];
        try {
          const parsed = new URL(imgUrl);
          const ext = path.extname(parsed.pathname) || ".jpg";
          const imgName = i === 0 ? `screenshot${ext}` : `screenshot_${i + 1}${ext}`;
          const imgPath = path.join(itemDir, imgName);

          const imgRes = await this.client.get(imgUrl, {
            responseType: "arraybuffer",
            headers: { "User-Agent": this.userAgent, Referer: item.url },
          });

          if (imgRes.status === 200 && imgRes.data?.length > 0) {
            await fs.writeFile(imgPath, Buffer.from(imgRes.data));
            downloadedFiles.push({ name: imgName, size: imgRes.data.length });
            print(`[SeTom] Saved screenshot: ${imgName}`, "info");
          }
        } catch (imgErr) {
          print(`[SeTom] Screenshot download error: ${imgErr.message}`, "warn");
        }
      }
    }

    // 2. Download all files from downloadLinks: engine/download.php?id={id}
    for (const dl of details.downloadLinks) {
      try {
        print(`[SeTom] Fetching attachment ${dl.id} (${dl.filename})...`, "info");

        const res = await this.client.get(dl.url, {
          responseType: "arraybuffer",
          headers: { "User-Agent": this.userAgent, Referer: item.url },
          timeout: 60000,
          maxRedirects: 5,
        });

        if (res.status === 200 && res.data?.length > 0) {
          let filename = dl.filename;
          const disp = res.headers["content-disposition"];
          if (disp) {
            const match = disp.match(/filename=["']?([^"';]+)["']?/i);
            if (match) filename = match[1].trim();
          }

          const safeFilename = sanitizeName(filename) || `game_${dl.id}.jar`;
          const destPath = path.join(itemDir, safeFilename);

          await fs.writeFile(destPath, Buffer.from(res.data));
          downloadedFiles.push({ name: safeFilename, size: res.data.length });
          if (!mainFilePath) mainFilePath = destPath;

          print(`[SeTom] Downloaded ${safeFilename} (${res.data.length} bytes)`, "success");
        } else {
          print(`[SeTom] Download failed with status ${res.status} for ${dl.filename}`, "warn");
        }
      } catch (dlErr) {
        print(`[SeTom] Error downloading ${dl.filename}: ${dlErr.message}`, "warn");
      }
    }

    // 3. Save Markdown summary
    const mdPath = path.join(itemDir, "game.md");
    if (this.saveMarkdown) {
      const mdContent = [
        `# ${details.title}`,
        "",
        `- **Service:** se.tom.ru`,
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
      print(`[SeTom] Database record warning: ${dbErr.message}`, "warn");
    }

    print(`[SeTom] Completed "${details.title}" with ${downloadedFiles.length} file(s)`, "success");
    return mainFilePath || mdPath;
  }
}

// Auto-register with orchestrator
registerModule(isSetomUrl, (searchConfig, appConfig) => new SetomDownloader(searchConfig, appConfig));
