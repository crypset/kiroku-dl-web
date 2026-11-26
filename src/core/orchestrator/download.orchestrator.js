import { Op } from "sequelize";
import { resolveModule } from "./module.resolver.js";
import { print, sleep, ensureDir, saveToJson, retry } from "../../shared/utils.js";
import { metaPathFor } from "../../shared/download-path.js";
import { DownloadedItem } from "../teapot/models/index.js";

export class DownloadOrchestrator {
  /**
   * @param {object} config
   * @param {{ signal?: AbortSignal }} [options] - pass an AbortSignal to
   *   allow stopping the run early (e.g. on SIGINT). Already-started items
   *   are allowed to finish; only the next page/item/search is skipped.
   */
  constructor(config, { signal } = {}) {
    this.config = config;
    this.searches = config.searches ?? [];
    this.downloadConfig = config.download ?? {};
    this.databaseEnabled = Boolean(
      config.database?.enabled && this.downloadConfig.useDatabase,
    );
    this.signal = signal ?? new AbortController().signal;
  }

  /**
   * Resolves a normalized service identifier for a search (e.g. "kemono", "coomer", "zerochan").
   * Used by the orchestrator to balance concurrency across different external services.
   * @param {object} searchConfig
   * @returns {string}
   */
  getServiceKey(searchConfig) {
    if (!searchConfig) return "unknown";
    if (searchConfig.service && typeof searchConfig.service === "string") {
      return searchConfig.service.toLowerCase();
    }
    if (!searchConfig.url) return searchConfig.name || "unknown";

    try {
      const parsed = new URL(searchConfig.url);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");

      if (/(?:^|\.)(kemono|coomer|pawchive)\.[a-z0-9\-]+$/i.test(host)) {
        if (/coomer/i.test(host)) return "coomer";
        if (/pawchive/i.test(host)) return "pawchive";
        return "kemono";
      }
      if (host.includes("zerochan.net")) return "zerochan";
      if (host.includes("npc-jail.pages.dev")) return "npcjail";
      if (host.includes("nikke-db.pages.dev")) return "nikkedb";
      if (host.includes("nikke-en.com")) return "nikke";
      if (host.includes("bepis.moe")) return "bepisdb";
      if (host.includes("mmda.booru.org")) return "mmdarchive";
      if (host.includes("hoyolab.com")) return "hoyolab";
      if (host.includes("sefan.ru")) return "sefan";
      if (host.includes("series40.kiev.ua")) return "series40";
      if (host.includes("gamesmob.ru")) return "gamesmob";
      if (host.includes("se.tom.ru")) return "setom";
      if (host.includes("gachok.com.ua")) return "gachok";
      if (host.includes("fandom.com")) return "fandom";

      return host;
    } catch {
      return searchConfig.name || "unknown";
    }
  }

  async run() {
    await ensureDir(this.config.app?.downloadDir ?? "downloads");

    const maxConcurrentServices = Math.max(
      1,
      this.downloadConfig.maxConcurrentServices ??
        this.downloadConfig.maxConcurrentSearches ??
        1,
    );
    const maxConcurrentPerService = Math.max(
      1,
      this.downloadConfig.maxConcurrentPerService ?? 1,
    );

    // Sequential run if concurrency is 1
    if (maxConcurrentServices === 1) {
      for (const searchConfig of this.searches) {
        if (this.signal.aborted) break;

        try {
          await this._runSearch(searchConfig);
        } catch (err) {
          // Last line of defence. Everything below reports its own failures and
          // keeps going, so reaching this means a module threw somewhere the
          // loop didn't anticipate - one broken source still must not stop the
          // others.
          print(`Search "${searchConfig.name}" failed: ${err.message}`, "error");
          if (!this.downloadConfig.skipErrors) throw err;
        }

        if (!this.signal.aborted && this.downloadConfig.searchDelay) {
          await sleep(this.downloadConfig.searchDelay);
        }
      }
      return;
    }

    // Parallel multi-service queue
    print(
      `Starting orchestrator with max ${maxConcurrentServices} concurrent services (max ${maxConcurrentPerService} per service)`,
      "system",
    );

    const pending = [...this.searches];
    const activeServices = new Map();
    const inFlightPromises = new Set();

    const getNextEligibleIndex = () => {
      for (let i = 0; i < pending.length; i++) {
        const s = pending[i];
        const key = this.getServiceKey(s);
        const running = activeServices.get(key) || 0;
        if (running < maxConcurrentPerService) {
          return i;
        }
      }
      return -1;
    };

    while ((pending.length > 0 || inFlightPromises.size > 0) && !this.signal.aborted) {
      // Spawn new tasks while we have capacity and eligible searches
      while (
        inFlightPromises.size < maxConcurrentServices &&
        pending.length > 0 &&
        !this.signal.aborted
      ) {
        const nextIdx = getNextEligibleIndex();
        if (nextIdx === -1) {
          // All pending searches belong to services currently at max capacity
          break;
        }

        const [searchConfig] = pending.splice(nextIdx, 1);
        const serviceKey = this.getServiceKey(searchConfig);
        activeServices.set(serviceKey, (activeServices.get(serviceKey) || 0) + 1);

        const promise = (async () => {
          try {
            await this._runSearch(searchConfig);
          } catch (err) {
            print(`Search "${searchConfig.name}" failed: ${err.message}`, "error");
            if (!this.downloadConfig.skipErrors) throw err;
          } finally {
            if (!this.signal.aborted && this.downloadConfig.searchDelay) {
              await sleep(this.downloadConfig.searchDelay);
            }
            const count = (activeServices.get(serviceKey) || 1) - 1;
            if (count <= 0) {
              activeServices.delete(serviceKey);
            } else {
              activeServices.set(serviceKey, count);
            }
          }
        })();

        inFlightPromises.add(promise);
        promise.finally(() => inFlightPromises.delete(promise));
      }

      if (inFlightPromises.size === 0) {
        break;
      }

      // Wait for at least one in-flight search to finish before re-evaluating
      await Promise.race(inFlightPromises);
    }

    if (inFlightPromises.size > 0) {
      await Promise.all(inFlightPromises);
    }
  }

  async _runSearch(searchConfig) {
    let downloader;
    try {
      downloader = resolveModule(searchConfig.url, searchConfig, this.config);
    } catch (err) {
      // A module rejecting the URL outright (unknown section, malformed id) is a
      // config mistake rather than a transient failure - report it and move on to
      // the next search instead of taking the whole run down with it.
      print(`Cannot set up search "${searchConfig.name}": ${err.message}`, "error");
      if (!this.downloadConfig.skipErrors) throw err;
      return;
    }

    if (!downloader) {
      print(`No module matches search "${searchConfig.name}" (${searchConfig.url})`, "warning");
      return;
    }

    print(`Starting search "${searchConfig.name}"`, "system");

    let page = 1;
    while (!this.signal.aborted) {
      let pageData;
      try {
        pageData = await this._fetchPageWithRetry(downloader, searchConfig, page);
      } catch (err) {
        print(`Failed to fetch page ${page} for "${searchConfig.name}": ${err.message}`, "error");
        if (this.downloadConfig.skipErrors) break;
        throw err;
      }

      let items;
      try {
        items = await downloader.parseItems(pageData);
      } catch (err) {
        print(
          `Failed to parse page ${page} for "${searchConfig.name}": ${err.message}`,
          "error",
        );
        if (this.downloadConfig.skipErrors) break;
        throw err;
      }

      if (!items || items.length === 0) break;

      await this._downloadItems(downloader, searchConfig, items);

      if (this.signal.aborted) break;

      let morePages;
      try {
        morePages = downloader.hasNextPage(pageData, items);
      } catch (err) {
        print(
          `Could not work out the next page for "${searchConfig.name}": ${err.message}`,
          "error",
        );
        if (!this.downloadConfig.skipErrors) throw err;
        break;
      }

      if (!morePages) break;

      page += 1;
      if (this.downloadConfig.pageDelay) {
        await sleep(this.downloadConfig.pageDelay);
      }
    }

    print(`Finished search "${searchConfig.name}"`, "success");
  }

  async _fetchPageWithRetry(downloader, searchConfig, page) {
    return retry(() => downloader.fetchPage(page), {
      retries: this.downloadConfig.retries ?? 0,
      delay: this.downloadConfig.retryDelay ?? 0,
      onRetry: (err, attempt) =>
        print(
          `Retry ${attempt} fetching page ${page} for "${searchConfig.name}": ${err.message}`,
          "warning",
        ),
    });
  }

  async _downloadItems(downloader, searchConfig, items) {
    const concurrency = Math.max(1, this.downloadConfig.maxConcurrent ?? 1);
    const queue = [...items];

    // Batch pre-check already downloaded IDs to avoid per-item database roundtrips
    const skipDownloaded =
      this.downloadConfig.skipDownloaded && searchConfig.skipDownloaded !== false;
    let alreadyDownloadedSet = new Set();

    if (this.databaseEnabled && skipDownloaded) {
      const itemIds = [];
      for (const item of items) {
        try {
          const id = downloader.getItemId(item);
          if (id) itemIds.push(id);
        } catch {
          // Ignore items whose ID cannot be derived yet
        }
      }
      if (itemIds.length > 0) {
        alreadyDownloadedSet = await this._findAlreadyDownloadedSet(
          searchConfig.name,
          itemIds,
        );
      }
    }

    const workers = Array.from({ length: concurrency }, () =>
      this._worker(downloader, searchConfig, queue, alreadyDownloadedSet),
    );

    await Promise.all(workers);
  }

  async _worker(downloader, searchConfig, queue, alreadyDownloadedSet) {
    while (queue.length > 0 && !this.signal.aborted) {
      const item = queue.shift();
      const downloaded = await this._downloadOne(
        downloader,
        searchConfig,
        item,
        alreadyDownloadedSet,
      );

      // Only sleep delay when an actual download was executed
      if (downloaded && this.downloadConfig.delay) {
        await sleep(this.downloadConfig.delay);
      }
    }
  }

  async _downloadOne(downloader, searchConfig, item, alreadyDownloadedSet) {
    let itemId;
    try {
      itemId = downloader.getItemId(item);
    } catch (err) {
      print(
        `Skipping an item of "${searchConfig.name}" - could not derive its id: ${err.message}`,
        "error",
      );
      if (!this.downloadConfig.skipErrors) throw err;
      return false;
    }

    // From here on everything - the database lookup included - reports under
    // this item's id and leaves the rest of the queue alone.
    try {
      const skipDownloaded =
        this.downloadConfig.skipDownloaded && searchConfig.skipDownloaded !== false;

      const isAlreadySaved =
        skipDownloaded &&
        (alreadyDownloadedSet?.has(itemId) ||
          (await this._alreadyDownloaded(searchConfig.name, itemId)));

      if (isAlreadySaved) {
        print(`Skipping already downloaded: ${itemId}`, "info");
        return false;
      }

      const filePath = await retry(() => downloader.downloadItem(item), {
        retries: this.downloadConfig.retries ?? 0,
        delay: this.downloadConfig.retryDelay ?? 0,
        onRetry: (err, attempt) =>
          print(`Retry ${attempt} downloading ${itemId}: ${err.message}`, "warning"),
      });
      await this._writeMetadata(searchConfig, item, itemId, filePath);
      await this._recordDownload(searchConfig.name, itemId, item, filePath);
      print(`Downloaded: ${itemId}`, "success");
      return true;
    } catch (err) {
      print(`Failed to download ${itemId}: ${err.message}`, "error");
      if (!this.downloadConfig.skipErrors) throw err;
      return false;
    }
  }

  async _writeMetadata(searchConfig, item, itemId, filePath) {
    if (!filePath) return;

    await saveToJson(metaPathFor(filePath), {
      searchName: searchConfig.name,
      group: searchConfig.group ?? null,
      itemId,
      title: item.title ?? null,
      url: item.url ?? null,
      filePath,
      downloadedAt: new Date().toISOString(),
      // Modules can attach richer, source-specific details as item.metadata;
      // they land in this same sidecar instead of a second file next to it.
      metadata: item.metadata ?? null,
    });
  }

  async _findAlreadyDownloadedSet(searchName, itemIds) {
    if (!this.databaseEnabled || !itemIds || itemIds.length === 0) return new Set();
    try {
      const rows = await DownloadedItem.findAll({
        where: {
          searchName,
          itemId: { [Op.in]: itemIds },
        },
        attributes: ["itemId"],
        raw: true,
      });
      return new Set(rows.map((r) => r.itemId));
    } catch {
      return new Set();
    }
  }

  async _alreadyDownloaded(searchName, itemId) {
    if (!this.databaseEnabled) return false;
    try {
      const existing = await retry(
        () =>
          DownloadedItem.findOne({
            where: { searchName, itemId },
            attributes: ["id"],
            raw: true,
          }),
        { retries: 5, delay: 50 },
      );
      return Boolean(existing);
    } catch {
      return false;
    }
  }

  async _recordDownload(searchName, itemId, item, filePath) {
    if (!this.databaseEnabled) return;
    await retry(
      () =>
        DownloadedItem.upsert({
          searchName,
          itemId,
          title: item.title ?? null,
          url: item.url ?? null,
          filePath: filePath ?? null,
        }),
      { retries: 5, delay: 50 },
    );
  }
}
