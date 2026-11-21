import fs from "fs/promises";
import path from "path";
import { Op } from "sequelize";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { DownloadedItem } from "../../core/teapot/models/index.js";
import { print, sanitizeName } from "../../shared/utils.js";
import {
  decodeHtmlEntities,
  extractGameDetails,
  extractResolutionFiles,
  isSefanUrl,
  parseSefanUrl,
  SEFAN_HOST,
  SefanSession,
} from "./sefan.types.js";

export class SefanDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig
   * @param {object} appConfig
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseSefanUrl(searchConfig.url);
    this.mode = target.mode; // 'game' | 'search' | 'category'
    this.gameId = target.gameId;
    this.searchQuery = this.option("search", target.searchQuery);
    this.catPath = target.catPath;
    this.originalUrl = target.originalUrl;

    this.downloadAllResolutions = this.option("downloadAllResolutions", true);
    this.downloadJad = this.option("downloadJad", true);
    this.downloadScreenshot = this.option("downloadScreenshot", true);
    this.saveMarkdown = this.option("saveMarkdown", true);
    this.fileTimeout = this.option("fileTimeout", 120000);

    this.session = new SefanSession({
      userAgent: this.option("userAgent"),
      timeout: this.option("timeout", 60000),
    });

    print(
      `[Sefan] Initialized in "${this.mode}" mode for ${searchConfig.url}`,
      "system",
    );
  }

  /**
   * Fetches raw HTML for a given page.
   * @param {number} pageNumber - 1-based page index
   * @returns {Promise<string>}
   */
  async fetchPage(pageNumber) {
    if (this.mode === "game") {
      if (pageNumber > 1) return "";
      let gameUrl = this.originalUrl;
      if (this.gameId && !gameUrl.includes("my.php")) {
        gameUrl = `https://${SEFAN_HOST}/loads/my.php?id=${encodeURIComponent(this.gameId)}&style=2&lan=en`;
      }
      const res = await this.session.get(gameUrl);
      return typeof res.data === "string" ? res.data : "";
    }

    if (this.mode === "search") {
      const sefanPage = pageNumber;
      const searchUrl = `https://${SEFAN_HOST}/loads/search.php?search=${encodeURIComponent(this.searchQuery || "")}&style=2&lan=en&page=${sefanPage}`;
      const res = await this.session.get(searchUrl);
      return typeof res.data === "string" ? res.data : "";
    }

    // Category mode
    const sefanPage = pageNumber;
    const catUrl = `https://${SEFAN_HOST}/loads/?l=${encodeURIComponent(this.catPath || "games")}&style=2&lan=en&page=${sefanPage}`;
    const res = await this.session.get(catUrl);
    return typeof res.data === "string" ? res.data : "";
  }

  /**
   * Parses raw HTML into an array of game items.
   * @param {string} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    if (!pageData) return [];

    if (this.mode === "game") {
      const details = extractGameDetails(pageData);
      return [
        {
          id: this.gameId || "game",
          title: details.title,
          url: this.originalUrl,
          details,
        },
      ];
    }

    // Parse search results or category listing
    const items = [];
    const seenIds = new Set();

    // Sefan game links pattern: <a href="my.php?id=19904...">Title</a> or href="/loads/my.php?id=..."
    const linkMatches = [
      ...pageData.matchAll(
        /<a\s+[^>]*href=["'](?:(?:\/loads\/)?my\.php\?id=([0-9]+)[^"']*)["'][^>]*>(.*?)<\/a>/gi,
      ),
    ];

    for (const m of linkMatches) {
      const id = m[1];
      const titleRaw = m[2].replace(/<[^>]+>/g, "").trim();
      const title = decodeHtmlEntities(titleRaw);

      if (!seenIds.has(id) && title && !title.toLowerCase().includes("all versions")) {
        seenIds.add(id);
        items.push({
          id,
          title,
          url: `https://${SEFAN_HOST}/loads/my.php?id=${id}&style=2&lan=en`,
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
    return `sefan_${item.id}`;
  }

  /**
   * Whether next page should be fetched.
   * @param {string} pageData
   * @param {object[]} items
   * @returns {boolean}
   */
  hasNextPage(pageData, items) {
    if (this.mode === "game") return false;
    if (!items || items.length === 0) return false;

    // Check if pagination links to next page exist
    const hasNext = /<a\s+[^>]*href=["'][^"']*page=[0-9]+[^"']*["'][^>]*>(?:&gt;&gt;|Next|Далее)<\/a>/i.test(pageData);
    return hasNext || items.length >= 10;
  }

  /**
   * Downloads all game assets, resolutions, files, and metadata.
   * @param {object} item
   * @returns {Promise<string>}
   */
  async downloadItem(item) {
    let details = item.details;
    if (!details) {
      const res = await this.session.get(item.url);
      details = extractGameDetails(typeof res.data === "string" ? res.data : "");
    }

    const cleanTitle = sanitizeName(details.title || item.title || `game_${item.id}`);
    const isSingleGame = this.mode === "game" || cleanTitle === sanitizeName(this.searchConfig.name);
    const { dir: itemDir } = this.resolveItemPath(
      { title: cleanTitle, id: item.id },
      "jar",
      isSingleGame ? {} : { subfolder: cleanTitle },
    );
    await fs.mkdir(itemDir, { recursive: true });

    print(`[Sefan] Processing "${details.title}" into ${itemDir}`, "info");

    const downloadedFiles = [];
    let mainFilePath = null;

    // 1. Download screenshot
    if (this.downloadScreenshot && details.screenshotUrl) {
      try {
        const ext = path.extname(new URL(details.screenshotUrl).pathname) || ".jpg";
        const screenshotPath = path.join(itemDir, `cover${ext}`);
        const imgRes = await this.session.get(details.screenshotUrl, {
          responseType: "arraybuffer",
        });
        if (imgRes.status === 200 && imgRes.data?.length > 0) {
          await fs.writeFile(screenshotPath, Buffer.from(imgRes.data));
          downloadedFiles.push({ name: `cover${ext}`, size: imgRes.data.length });
          print(`[Sefan] Saved screenshot for "${details.title}"`, "info");
        }
      } catch (err) {
        print(`[Sefan] Failed to save screenshot: ${err.message}`, "warn");
      }
    }

    // 2. Identify target resolution pages
    const targetPages = [];
    if (details.resolutionLinks.length > 0) {
      if (this.downloadAllResolutions) {
        targetPages.push(...details.resolutionLinks);
      } else {
        // Just the first / main resolution
        targetPages.push(details.resolutionLinks[0]);
      }
    } else {
      // If the URL itself was already a resolution page
      targetPages.push({ resolution: "default", url: item.url });
    }

    // 3. For each resolution page, fetch live file links and stream them to disk
    for (const resPage of targetPages) {
      try {
        const pageRes = await this.session.get(resPage.url);
        const resHtml = typeof pageRes.data === "string" ? pageRes.data : "";
        const filesToDownload = extractResolutionFiles(resHtml, resPage.url);

        for (const file of filesToDownload) {
          if (!this.downloadJad && file.extension === "jad") continue;

          // Build clean filename
          const fileParsed = new URL(file.url);
          const rawBasename = path.basename(fileParsed.pathname);
          const safeBasename = sanitizeName(rawBasename) || `${cleanTitle}_${resPage.resolution}.${file.extension}`;
          const destPath = path.join(itemDir, safeBasename);

          // Check if already downloaded on disk
          try {
            const stat = await fs.stat(destPath);
            if (stat.size > 0) {
              print(`[Sefan] File already exists: ${safeBasename}`, "info");
              if (!mainFilePath && file.extension === "jar") mainFilePath = destPath;
              downloadedFiles.push({ name: safeBasename, size: stat.size, cached: true });
              continue;
            }
          } catch {
            // Does not exist, download
          }

          print(
            `[Sefan] Downloading ${safeBasename} (${file.label} ${file.size})...`,
            "info",
          );

          try {
            const dlRes = await this.session.get(file.url, {
              responseType: "arraybuffer",
              timeout: this.fileTimeout,
              headers: {
                Referer: resPage.url,
              },
            });

            if (dlRes.status === 200 && dlRes.data?.length > 0) {
              await fs.writeFile(destPath, Buffer.from(dlRes.data));
              downloadedFiles.push({ name: safeBasename, size: dlRes.data.length });
              if (!mainFilePath && file.extension === "jar") {
                mainFilePath = destPath;
              }
            } else {
              print(`[Sefan] Unexpected status ${dlRes.status} for ${safeBasename}`, "warn");
            }
          } catch (dlErr) {
            print(`[Sefan] Failed downloading ${safeBasename}: ${dlErr.message}`, "warn");
          }
        }
      } catch (pageErr) {
        print(`[Sefan] Failed to parse resolution page ${resPage.resolution}: ${pageErr.message}`, "warn");
      }
    }

    // 4. Save metadata markdown file
    const mdPath = path.join(itemDir, "game.md");
    if (this.saveMarkdown) {
      const mdContent = [
        `# ${details.title}`,
        "",
        `- **Service:** Sefan.ru`,
        `- **ID:** ${item.id}`,
        `- **Source URL:** ${item.url}`,
        details.vendor ? `- **Vendor:** ${details.vendor}` : null,
        details.genre ? `- **Genre:** ${details.genre}` : null,
        details.added ? `- **Added:** ${details.added}` : null,
        details.rating ? `- **Rating:** ${details.rating}` : null,
        "",
        "## Description",
        "",
        details.description || "No description provided.",
        "",
        "## Downloaded Files",
        "",
        ...downloadedFiles.map((f) => `- \`${f.name}\` (${f.size} bytes${f.cached ? ", cached" : ""})`),
        "",
      ]
        .filter((l) => l !== null)
        .join("\n");

      await fs.writeFile(mdPath, mdContent, "utf-8");
      if (!mainFilePath) mainFilePath = mdPath;
    }

    // 5. Save sidecar .meta.json
    const metaPath = path.join(itemDir, ".meta.json");
    const metaPayload = {
      id: item.id,
      title: details.title,
      vendor: details.vendor,
      genre: details.genre,
      added: details.added,
      rating: details.rating,
      description: details.description,
      sourceUrl: item.url,
      files: downloadedFiles,
      downloadedAt: new Date().toISOString(),
    };
    await fs.writeFile(metaPath, JSON.stringify(metaPayload, null, 2), "utf-8");

    // 6. Record in SQLite database for deduplication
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
      print(`[Sefan] Database record warning: ${dbErr.message}`, "warn");
    }

    print(`[Sefan] Completed "${details.title}" with ${downloadedFiles.length} file(s)`, "success");
    return mainFilePath || mdPath;
  }
}

// Auto-register with orchestrator
registerModule(isSefanUrl, (searchConfig, appConfig) => new SefanDownloader(searchConfig, appConfig));
