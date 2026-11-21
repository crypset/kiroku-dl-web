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
  extractGamesmobDetails,
  GAMESMOB_HOST,
  isGamesmobUrl,
  parseGamesmobUrl,
} from "./gamesmob.types.js";

export class GamesmobDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseGamesmobUrl(searchConfig.url);
    this.mode = target.mode; // 'game' | 'category'
    this.categorySlug = target.categorySlug;
    this.gameSlug = target.gameSlug;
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
      `[Gamesmob] Initialized in "${this.mode}" mode for ${searchConfig.url}`,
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

    // Category mode: https://gamesmob.ru/category/<slug>/ or /page/<n>/
    let catUrl = `https://${GAMESMOB_HOST}/`;
    if (this.categorySlug) {
      catUrl += `category/${this.categorySlug}/`;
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
      const details = extractGamesmobDetails(pageData, this.originalUrl);
      return [
        {
          id: this.gameSlug || "game",
          title: details.title,
          url: this.originalUrl,
          details,
        },
      ];
    }

    // Extract game posts from category page:
    // <div class="result">...<h3 id="post-{id}"><a href="{href}" rel="bookmark">{title}</a></h3>
    const items = [];
    const seenUrls = new Set();
    const resultMatches = [
      ...pageData.matchAll(
        /<div class=["']result["']>[\s\S]*?<h3[^>]*id=["']post-([0-9]+)["'][^>]*><a\s+href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi,
      ),
    ];

    for (const m of resultMatches) {
      const id = m[1];
      let href = m[2];
      if (href.startsWith("/")) href = `https://${GAMESMOB_HOST}${href}`;
      const titleRaw = m[3].replace(/<[^>]+>/g, "").trim();
      const title = decodeHtmlEntities(titleRaw) || `Game ${id}`;

      if (!seenUrls.has(href)) {
        seenUrls.add(href);
        items.push({
          id,
          title,
          url: href,
        });
      }
    }

    // Fallback if result container not matched
    if (items.length === 0) {
      const fallbackMatches = [
        ...pageData.matchAll(
          /<h[23][^>]*><a\s+href=["'](https?:\/\/gamesmob\.ru\/[^\/]+\/)["'][^>]*rel=["']bookmark["'][^>]*>(.*?)<\/a>/gi,
        ),
      ];
      for (const m of fallbackMatches) {
        const url = m[1];
        const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, "").trim());
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          const slug = new URL(url).pathname.replace(/^\/+|\/+$/g, "");
          items.push({
            id: slug,
            title,
            url,
          });
        }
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
    return `gamesmob_${item.id}`;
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
    // Check if next page link exists in navigation
    return /<div class=["']navleft["']><a\s+href=["'][^"']*\/page\/[0-9]+\/?/i.test(pageData);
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
        headers: { "User-Agent": this.userAgent },
      });
      details = extractGamesmobDetails(typeof res.data === "string" ? res.data : "", item.url);
    }

    const cleanTitle = sanitizeName(details.title || item.title || `game_${item.id}`);
    const isSingleGame = this.mode === "game" || cleanTitle === sanitizeName(this.searchConfig.name);
    const { dir: itemDir } = this.resolveItemPath(
      { title: cleanTitle, id: item.id },
      "jar",
      isSingleGame ? {} : { subfolder: cleanTitle },
    );
    await fs.mkdir(itemDir, { recursive: true });

    print(`[Gamesmob] Processing "${details.title}" into ${itemDir}`, "info");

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
            print(`[Gamesmob] Saved screenshot: ${imgName}`, "info");
          }
        } catch (imgErr) {
          print(`[Gamesmob] Screenshot download error: ${imgErr.message}`, "warn");
        }
      }
    }

    // 2. Download all files from downloadLinks
    for (const dl of details.downloadLinks) {
      try {
        print(`[Gamesmob] Fetching ${dl.label} from ${dl.url}...`, "info");

        // Request with maxRedirects to follow WordPress download redirects
        const res = await this.client.get(dl.url, {
          responseType: "arraybuffer",
          headers: { "User-Agent": this.userAgent, Referer: item.url },
          timeout: 60000,
          maxRedirects: 5,
        });

        if (res.status === 200 && res.data?.length > 0) {
          // Determine filename from content-disposition or label
          let filename = null;
          const disp = res.headers["content-disposition"];
          if (disp) {
            const match = disp.match(/filename=["']?([^"';]+)["']?/i);
            if (match) filename = match[1].trim();
          }

          if (!filename) {
            // Extract from label, e.g. "my_model_train_gold (128x160).jar"
            const labelMatch = dl.label.match(/([a-zA-Z0-9_\-\.\(\)\s]+\.(?:jar|jad|zip))/i);
            if (labelMatch) {
              filename = labelMatch[1].trim();
            } else {
              filename = `${cleanTitle}_${dl.id}.jar`;
            }
          }

          const safeFilename = sanitizeName(filename);
          const destPath = path.join(itemDir, safeFilename);

          await fs.writeFile(destPath, Buffer.from(res.data));
          downloadedFiles.push({ name: safeFilename, size: res.data.length });
          if (!mainFilePath) mainFilePath = destPath;

          print(`[Gamesmob] Downloaded ${safeFilename} (${res.data.length} bytes)`, "success");
        } else {
          print(`[Gamesmob] Download failed with status ${res.status} for ${dl.label}`, "warn");
        }
      } catch (dlErr) {
        print(`[Gamesmob] Error downloading ${dl.label}: ${dlErr.message}`, "warn");
      }
    }

    // 3. Save Markdown summary
    const mdPath = path.join(itemDir, "game.md");
    if (this.saveMarkdown) {
      const mdContent = [
        `# ${details.title}`,
        "",
        `- **Service:** Gamesmob.ru`,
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
      print(`[Gamesmob] Database record warning: ${dbErr.message}`, "warn");
    }

    print(`[Gamesmob] Completed "${details.title}" with ${downloadedFiles.length} file(s)`, "success");
    return mainFilePath || mdPath;
  }
}

// Auto-register with orchestrator
registerModule(isGamesmobUrl, (searchConfig, appConfig) => new GamesmobDownloader(searchConfig, appConfig));
