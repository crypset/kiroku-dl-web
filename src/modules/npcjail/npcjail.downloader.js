import fs from "fs/promises";
import path from "path";
import { BaseDownloader } from "../../core/modules/base.downloader.js";
import { registerModule } from "../../core/orchestrator/module.resolver.js";
import { metaPathFor } from "../../shared/download-path.js";
import { print, sanitizeName, saveToJson } from "../../shared/utils.js";
import {
  DEFAULT_PAGE_SIZE,
  isNpcJailUrl,
  JSDELIVR_BASE,
  JUKEBOX_CDN,
  NIKKE_ILLUSTRATIONS_HOST,
  NPCJAIL_HOST,
  NPCJAIL_ORIGIN,
  padNumber,
  parseNpcJailUrl,
  RAW_GITHUB_BASE,
} from "./npcjail.types.js";

export class NpcJailDownloader extends BaseDownloader {
  /**
   * @param {object} searchConfig - entry from config.searches
   * @param {object} appConfig - full app configuration
   */
  constructor(searchConfig, appConfig) {
    super(searchConfig, appConfig);

    const target = parseNpcJailUrl(searchConfig.url);
    this.origin = target.origin || NPCJAIL_ORIGIN;

    // Mode can be overridden in config options, otherwise derived from URL
    this.mode = (this.option("mode", target.mode) || "all").toLowerCase();

    // Filters and targets
    this.slug = this.option("slug", target.slug);
    this.lang = this.option("lang", target.lang);
    this.folder = this.option("folder", target.folder);
    this.album = this.option("album", target.album);
    this.artist = this.option("artist", target.artist);
    this.character = this.option("character", target.character);
    this.searchQuery = this.option("search", this.option("q", target.searchQuery));

    // Pagination & limits
    this.pageSize = Math.max(1, this.option("pageSize", DEFAULT_PAGE_SIZE));
    this.limit = this.option("limit", null);

    // Download & organization options
    this.saveMetadata = this.option("saveMetadata", true);
    this.subfolder = this.option("subfolder", true);
    this.numbering = this.option("numbering", true);
    this.numberDigits = this.option("numberDigits", 3);

    this.initialized = false;
    this.allItems = [];
    this.totalPages = 0;

    print(
      `[NPC JAIL] Initialized mode "${this.mode}" for ${searchConfig.url} (pageSize: ${this.pageSize})`,
      "system",
    );
  }

  /**
   * Standard headers for NPC JAIL requests, ensuring Referer is set
   * to satisfy Cloudflare Pages hotlink protection.
   * @param {string} [customReferer]
   * @returns {Record<string, string>}
   */
  _getHeaders(customReferer) {
    return {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,audio/*,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: customReferer || `${this.origin}/`,
    };
  }

  /**
   * Loads all target items into memory on demand.
   */
  async _ensureInitialized() {
    if (this.initialized) return;

    const items = [];

    // Helper: load Manga items
    const loadManga = async () => {
      try {
        const mangaUrl = `${this.origin}/data/nikke/manga-comics.json`;
        print(`[NPC JAIL] Loading manga catalogue from ${mangaUrl}...`, "info");
        const res = await this.http.get(mangaUrl, {
          headers: this._getHeaders(),
          timeout: 15000,
        });

        const comics = res.data?.comics || [];
        print(`[NPC JAIL] Loaded ${comics.length} manga comics from catalogue`, "info");

        for (const comic of comics) {
          // Filter by slug / comic name / language
          if (this.slug && comic.slug !== this.slug) continue;
          if (this.lang && this.lang !== "all" && comic.language?.toLowerCase() !== this.lang.toLowerCase()) {
            continue;
          }
          if (this.searchQuery) {
            const q = this.searchQuery.toLowerCase();
            const matches =
              comic.title?.toLowerCase().includes(q) ||
              comic.series?.toLowerCase().includes(q) ||
              comic.writer?.toLowerCase().includes(q) ||
              comic.artist?.toLowerCase().includes(q);
            if (!matches) continue;
          }

          const langSuffix = comic.language ? ` [${comic.language.toUpperCase()}]` : "";
          const comicFolderName = sanitizeName(`${comic.title}${langSuffix}`);
          const pages = comic.pages || [];

          for (let i = 0; i < pages.length; i++) {
            const pagePath = pages[i];
            const rawBase = path.basename(pagePath);
            const ext = path.extname(rawBase) || ".webp";
            const nameWithoutExt = rawBase.slice(0, -ext.length);

            // Sequential numbering prefix (001, 002, 003...)
            const pageNum = i + 1;
            const seqPrefix = padNumber(pageNum, this.numberDigits);
            const filename = this.numbering
              ? `${seqPrefix}_${sanitizeName(nameWithoutExt)}${ext}`
              : `${sanitizeName(nameWithoutExt)}${ext}`;

            const subfolderPath =
              this.mode === "all" ? path.join("manga", comicFolderName) : comicFolderName;

            items.push({
              id: `manga:${comic.slug}:${seqPrefix}`,
              section: "manga",
              name: `${comic.title} - Page ${pageNum}`,
              url: `${this.origin}${encodeURI(pagePath)}`,
              filename,
              subfolder: this.subfolder ? subfolderPath : "",
              metadata: {
                section: "manga",
                comicTitle: comic.title,
                series: comic.series,
                seriesGroup: comic.seriesGroup,
                writer: comic.writer,
                artist: comic.artist,
                genre: comic.genre,
                language: comic.language,
                released: comic.released,
                slug: comic.slug,
                page: pageNum,
                totalPages: pages.length,
                originalPath: pagePath,
              },
            });
          }
        }
      } catch (err) {
        print(`[NPC JAIL] Error loading manga catalogue: ${err.message}`, "error");
      }
    };

    // Helper: load Story Gallery items
    const loadStory = async () => {
      try {
        const manifestUrl = `${this.origin}/data/nikke/gallery-manifest.json`;
        print(`[NPC JAIL] Loading story gallery manifest from ${manifestUrl}...`, "info");
        const res = await this.http.get(manifestUrl, {
          headers: this._getHeaders(),
          timeout: 15000,
        });

        const manifest = res.data || {};
        const folders = Object.keys(manifest);
        print(`[NPC JAIL] Loaded ${folders.length} story gallery folders`, "info");

        for (const folderName of folders) {
          if (this.folder && folderName.toLowerCase() !== this.folder.toLowerCase()) continue;
          if (this.searchQuery && !folderName.toLowerCase().includes(this.searchQuery.toLowerCase())) {
            continue;
          }

          const fileList = manifest[folderName];
          if (!Array.isArray(fileList)) continue;

          for (let i = 0; i < fileList.length; i++) {
            const entry = fileList[i];
            const fullFileName = entry.f || entry.t;
            if (!fullFileName) continue;

            const seqPrefix = padNumber(i + 1, this.numberDigits);
            const ext = path.extname(fullFileName) || ".png";
            const baseName = fullFileName.slice(0, -ext.length);

            const filename = this.numbering
              ? `${seqPrefix}_${sanitizeName(baseName)}${ext}`
              : `${sanitizeName(baseName)}${ext}`;

            const subfolderPath =
              this.mode === "all"
                ? path.join("gallery", "story", sanitizeName(folderName))
                : path.join("story", sanitizeName(folderName));

            items.push({
              id: `story:${folderName}:${fullFileName}`,
              section: "story",
              name: `Story - ${folderName} - ${fullFileName}`,
              url: `${JSDELIVR_BASE}/images/gallery/${folderName}/${fullFileName}`,
              fallbackUrls: [
                `${RAW_GITHUB_BASE}/images/gallery/${folderName}/${fullFileName}`,
              ],
              filename,
              subfolder: this.subfolder ? subfolderPath : "",
              metadata: {
                section: "story",
                folder: folderName,
                fullFile: fullFileName,
                thumbnailFile: entry.t,
                index: i + 1,
                totalInFolder: fileList.length,
              },
            });
          }
        }
      } catch (err) {
        print(`[NPC JAIL] Error loading story gallery: ${err.message}`, "error");
      }
    };

    // Helper: load Jukebox items
    const loadJukebox = async () => {
      try {
        const indexUrl = `${this.origin}/data/nikke/jukebox/index.json`;
        const albumsUrl = `${this.origin}/data/nikke/jukebox/albums.json`;
        print(`[NPC JAIL] Loading jukebox library from ${indexUrl}...`, "info");

        const [indexRes, albumsRes] = await Promise.all([
          this.http.get(indexUrl, { headers: this._getHeaders(), timeout: 15000 }),
          this.http.get(albumsUrl, { headers: this._getHeaders(), timeout: 15000 }).catch(() => ({ data: [] })),
        ]);

        const songs = indexRes.data || [];
        const albums = albumsRes.data || [];
        const albumMap = new Map();
        for (const a of albums) {
          albumMap.set(a.id, a);
        }

        print(`[NPC JAIL] Loaded ${songs.length} jukebox tracks across ${albums.length} albums`, "info");

        for (let i = 0; i < songs.length; i++) {
          const song = songs[i];
          const album = albumMap.get(song.theme);
          const albumTitle = album?.name_localkey || (song.theme ? `Theme_${song.theme}` : "Singles");

          // Filters
          if (this.album) {
            const matchesAlbum =
              String(song.theme) === String(this.album) ||
              albumTitle.toLowerCase().includes(this.album.toLowerCase());
            if (!matchesAlbum) continue;
          }
          if (this.artist && !song.artist?.toLowerCase().includes(this.artist.toLowerCase())) {
            continue;
          }
          if (this.searchQuery) {
            const q = this.searchQuery.toLowerCase();
            const matches =
              song.name?.toLowerCase().includes(q) ||
              song.artist?.toLowerCase().includes(q) ||
              albumTitle.toLowerCase().includes(q);
            if (!matches) continue;
          }

          const trackOrder = song.order || i + 1;
          const seqPrefix = padNumber(trackOrder, 2);
          const trackTitle = song.name || song.bgm || `Track_${seqPrefix}`;
          const filename = `${seqPrefix} - ${sanitizeName(trackTitle)}.mp3`;

          const subfolderPath =
            this.mode === "all"
              ? path.join("jukebox", sanitizeName(albumTitle))
              : sanitizeName(albumTitle);

          items.push({
            id: `jukebox:${song.id || song.bgm}`,
            section: "jukebox",
            name: `${albumTitle} - ${seqPrefix} - ${trackTitle}`,
            url: `${JUKEBOX_CDN}${song.bgm}.mp3`,
            filename,
            subfolder: this.subfolder ? subfolderPath : "",
            metadata: {
              section: "jukebox",
              id: song.id,
              name: song.name,
              artist: song.artist,
              album: albumTitle,
              themeId: song.theme,
              order: trackOrder,
              playTimeSeconds: song.play_time,
              bgmKey: song.bgm,
            },
          });
        }
      } catch (err) {
        print(`[NPC JAIL] Error loading jukebox: ${err.message}`, "error");
      }
    };

    // Helper: load Illustrations Gallery items
    const loadGallery = async () => {
      try {
        const illUrl = `${NIKKE_ILLUSTRATIONS_HOST}/illustrations.json`;
        print(`[NPC JAIL] Loading illustrations gallery from ${illUrl}...`, "info");
        const res = await this.http.get(illUrl, {
          headers: this._getHeaders(),
          timeout: 15000,
        });

        const illData = res.data?.items || [];
        print(`[NPC JAIL] Loaded ${illData.length} illustrations`, "info");

        for (let i = 0; i < illData.length; i++) {
          const item = illData[i];

          // Character filter
          if (this.character) {
            const charTarget = this.character.toLowerCase();
            const matchesChar = (item.characters || []).some((c) =>
              c.toLowerCase().includes(charTarget),
            );
            if (!matchesChar) continue;
          }

          // Artist filter
          if (this.artist) {
            const artistTarget = this.artist.toLowerCase();
            const matchesArtist = (item.artists || []).some((a) =>
              a.toLowerCase().includes(artistTarget),
            );
            if (!matchesArtist) continue;
          }

          // Search query
          if (this.searchQuery) {
            const q = this.searchQuery.toLowerCase();
            const matches =
              item.title?.toLowerCase().includes(q) ||
              (item.characters || []).some((c) => c.toLowerCase().includes(q)) ||
              (item.artists || []).some((a) => a.toLowerCase().includes(q));
            if (!matches) continue;
          }

          const rawTitle = item.title || (item.characters && item.characters[0]) || "illustration";
          const filename = `${item.id}_${sanitizeName(rawTitle)}.webp`;

          const subfolderPath =
            this.mode === "all" ? path.join("gallery", "illustrations") : "illustrations";

          items.push({
            id: `illustration:${item.id}`,
            section: "gallery",
            name: `Illustration #${item.id} - ${rawTitle}`,
            url: `${NIKKE_ILLUSTRATIONS_HOST}/img/${item.id}.webp`,
            filename,
            subfolder: this.subfolder ? subfolderPath : "",
            metadata: {
              section: "gallery",
              id: item.id,
              title: item.title,
              characters: item.characters,
              artists: item.artists,
              types: item.types,
              date: item.date,
              rating: item.rating,
              sourceUrl: item.sourceUrl,
              danbooruUrl: item.danbooruUrl,
              pictureFrom: item.pictureFrom,
              width: item.width,
              height: item.height,
            },
          });
        }
      } catch (err) {
        print(`[NPC JAIL] Error loading illustrations gallery: ${err.message}`, "error");
      }
    };

    // Load appropriate section based on mode
    if (this.mode === "manga") {
      await loadManga();
    } else if (this.mode === "story") {
      await loadStory();
    } else if (this.mode === "jukebox") {
      await loadJukebox();
    } else if (this.mode === "gallery") {
      await loadGallery();
    } else {
      // mode: 'all' -> load all sections
      await loadManga();
      await loadStory();
      await loadJukebox();
      await loadGallery();
    }

    // Apply global limit if specified
    if (Number.isInteger(this.limit) && this.limit > 0) {
      this.allItems = items.slice(0, this.limit);
    } else {
      this.allItems = items;
    }

    this.totalPages = Math.ceil(this.allItems.length / this.pageSize);
    this.initialized = true;

    print(
      `[NPC JAIL] Total items ready for download: ${this.allItems.length} across ${this.totalPages} pages`,
      "success",
    );
  }

  /**
   * Fetches a slice of items for the given page number.
   * @param {number} pageNumber
   * @returns {Promise<{ items: object[], pageNumber: number, totalPages: number }>}
   */
  async fetchPage(pageNumber) {
    await this._ensureInitialized();

    const start = (pageNumber - 1) * this.pageSize;
    const end = start + this.pageSize;
    const items = this.allItems.slice(start, end);

    return {
      items,
      pageNumber,
      totalPages: this.totalPages,
    };
  }

  /**
   * Returns items for orchestrator processing.
   * @param {{ items: object[] }} pageData
   * @returns {Promise<object[]>}
   */
  async parseItems(pageData) {
    return pageData.items || [];
  }

  /**
   * Checks whether more pages are available.
   * @param {{ pageNumber: number }} pageData
   * @returns {boolean}
   */
  hasNextPage(pageData) {
    const maxPages = this.option("maxPages");
    if (maxPages && pageData.pageNumber >= maxPages) return false;
    return pageData.pageNumber < this.totalPages;
  }

  /**
   * Stable unique item ID for the skip-already-downloaded database check.
   * @param {object} item
   * @returns {string}
   */
  getItemId(item) {
    return String(item.id || item.url);
  }

  /**
   * Downloads a single item with proper directory hierarchy, sequential naming,
   * CF hotlink headers, and optional .meta.json sidecar.
   * @param {object} item
   * @returns {Promise<string>} Saved file path
   */
  async downloadItem(item) {
    const downloadDir = this.appConfig.app?.downloadDir ?? "downloads";
    const groupSegment =
      typeof this.searchConfig.group === "string" && this.searchConfig.group.trim()
        ? [sanitizeName(this.searchConfig.group)]
        : [];

    const targetDir = path.join(
      downloadDir,
      ...groupSegment,
      sanitizeName(this.searchConfig.name),
      item.subfolder || "",
    );

    await fs.mkdir(targetDir, { recursive: true });

    const filePath = path.join(targetDir, item.filename);

    // Collect candidate URLs (primary + fallbacks)
    const candidateUrls = [item.url, ...(item.fallbackUrls || [])].filter(Boolean);
    let downloaded = false;
    let lastError = null;

    for (const url of candidateUrls) {
      try {
        await this.downloadToFile(url, filePath, {
          headers: this._getHeaders(`${this.origin}/`),
          timeout: 45000,
        });
        downloaded = true;
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!downloaded) {
      throw new Error(
        `Failed to download item ${item.id} (${item.filename}): ${lastError ? lastError.message : "Unknown error"}`,
      );
    }

    // Save sidecar metadata if enabled
    if (this.saveMetadata && item.metadata) {
      try {
        const metaPath = metaPathFor(filePath);
        await saveToJson(metaPath, {
          ...item.metadata,
          sourcePage: this.searchConfig.url,
          downloadedAt: new Date().toISOString(),
          savedFilePath: filePath,
        });
      } catch (metaErr) {
        print(`[NPC JAIL] Warning: Could not save metadata sidecar: ${metaErr.message}`, "warning");
      }
    }

    return filePath;
  }
}

// Register module for NPC JAIL across npc-jail.pages.dev and nikke-illustrations.pages.dev
registerModule(
  (url) => isNpcJailUrl(url),
  (searchConfig, appConfig) => new NpcJailDownloader(searchConfig, appConfig),
);
