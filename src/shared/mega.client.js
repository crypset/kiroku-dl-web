import { createWriteStream } from "fs";
import fs from "fs/promises";
import http from "http";
import https from "https";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import axios from "axios";
import { API, File, Storage } from "megajs";
import { print, sanitizeName } from "./utils.js";

/**
 * Regex matching modern and legacy Mega.nz file and folder URLs.
 * Modern:
 * - https://mega.nz/file/<id>#<key>
 * - https://mega.nz/folder/<id>#<key>
 * Legacy:
 * - https://mega.nz/#!<id>!<key>
 * - https://mega.nz/#F!<id>!<key>
 */
export const MEGA_URL_REGEX =
  /https?:\/\/(?:www\.)?mega\.(?:nz|co\.nz)\/(?:file\/[a-zA-Z0-9_\-]+#[a-zA-Z0-9_\-]+|folder\/[a-zA-Z0-9_\-]+#[a-zA-Z0-9_\-]+(?:\/(?:file|folder)\/[a-zA-Z0-9_\-]+)?|#![a-zA-Z0-9_\-]+![a-zA-Z0-9_\-]+|#F![a-zA-Z0-9_\-]+![a-zA-Z0-9_\-]+)/gi;

/**
 * Checks if a given URL is a Mega.nz / Mega.co.nz URL.
 * @param {string} url
 * @returns {boolean}
 */
export function isMegaUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return /(?:^|\.)mega\.(?:nz|co\.nz)$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Extracts all Mega file/folder URLs from raw text or HTML.
 * @param {string} text
 * @returns {string[]}
 */
export function extractMegaUrls(text) {
  if (!text) return [];
  const matches = text.match(MEGA_URL_REGEX) || [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!)\],]+$/, "")))];
}

/**
 * Formats bytes to human-readable size string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

let sharedMegaFetch = null;

/**
 * Builds a Fetch-compatible wrapper backed by Axios and single-stack IPv4 agents.
 * Node's built-in undici fetch uses parallel Happy Eyeballs (`internalConnectMultiple`),
 * which can fail with EACCES under strict Windows firewalls or socket limits.
 */
function getMegaFetch() {
  if (sharedMegaFetch) return sharedMegaFetch;

  const agentOpts = {
    keepAlive: true,
    maxSockets: 6,
    autoSelectFamily: false,
    family: 4,
  };
  const client = axios.create({
    httpAgent: new http.Agent(agentOpts),
    httpsAgent: new https.Agent({ ...agentOpts, rejectUnauthorized: false }),
    timeout: 60000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: "arraybuffer",
  });

  sharedMegaFetch = async function megaFetch(url, opts = {}) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await client.request({
          url: String(url),
          method: opts.method || "GET",
          headers: opts.headers || {},
          data: opts.body,
          signal: opts.signal,
        });

        const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data || "");

        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          statusText: res.statusText || "",
          headers: {
            get(name) {
              if (!name) return null;
              const val = res.headers?.[name.toLowerCase()];
              if (Array.isArray(val)) return val.join(", ");
              return val ?? null;
            },
          },
          get body() {
            return Readable.toWeb(Readable.from(buf));
          },
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          },
          async text() {
            return buf.toString("utf-8");
          },
          async json() {
            return JSON.parse(buf.toString("utf-8"));
          },
        };
      } catch (err) {
        lastError = err;
        if (opts.signal?.aborted || err.name === "CanceledError" || err.name === "AbortError") {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }

    throw lastError;
  };

  return sharedMegaFetch;
}

let activeStorage = null;
let activeStoragePromise = null;
let anonymousApi = null;
let globalApiGuarded = false;

/**
 * Ensures any background EventEmitter 'error' events on megajs API instances are caught
 * rather than crashing the Node.js process as unhandled exceptions.
 * @param {API|Storage} emitter
 * @param {string} label
 */
function attachSafeErrorHandler(emitter, label) {
  if (!emitter || typeof emitter.on !== "function") return;
  if (emitter.listenerCount("error") > 0) return;
  emitter.on("error", (err) => {
    print(`[MEGA] ${label} warning: ${err?.message || err}`, "warning");
  });
}

function getAnonymousApi() {
  if (!globalApiGuarded) {
    globalApiGuarded = true;
    attachSafeErrorHandler(API.getGlobalApi(), "Global API");
  }

  if (!anonymousApi) {
    anonymousApi = new API(false, { fetch: getMegaFetch() });
    attachSafeErrorHandler(anonymousApi, "Anonymous API");
  }

  return anonymousApi;
}

/**
 * Returns an authenticated Mega Storage instance if credentials are provided in configuration.
 * Disables keepalive polling (`sc`) and full cloud-drive autoload so no idle background loop runs.
 * Caches the logged-in session for reuse.
 * @param {{ email?: string, password?: string }} [megaConfig]
 * @returns {Promise<Storage|null>}
 */
export async function getMegaStorage(megaConfig = {}) {
  if (activeStorage && activeStorage.status === "ready") return activeStorage;
  if (!megaConfig?.email || !megaConfig?.password) return null;

  if (activeStoragePromise) return activeStoragePromise;

  activeStoragePromise = (async () => {
    try {
      print(`[MEGA] Authenticating with account: ${megaConfig.email}...`, "info");
      const storage = new Storage({
        email: megaConfig.email,
        password: megaConfig.password,
        autologin: true,
        autoload: false,
        keepalive: false,
        fetch: getMegaFetch(),
      });

      // Attach error listeners immediately before async login completes
      attachSafeErrorHandler(storage, "Storage");
      attachSafeErrorHandler(storage.api, "Storage API");

      await storage.ready;
      activeStorage = storage;
      print(`[MEGA] Successfully logged in as ${megaConfig.email}`, "success");
      return storage;
    } catch (err) {
      print(
        `[MEGA] Authentication failed (${err.message}). Falling back to anonymous downloads.`,
        "warning",
      );
      activeStorage = null;
      return null;
    } finally {
      activeStoragePromise = null;
    }
  })();

  return activeStoragePromise;
}

/**
 * Recursively downloads a Mega File/Folder node to the target directory.
 * @param {import("megajs").File} node
 * @param {string} currentDir
 * @param {{ overwrite?: boolean }} [options]
 * @returns {Promise<Array<{ name: string, filePath: string, bytes: number }>>}
 */
async function downloadMegaNode(node, currentDir, options = {}) {
  await fs.mkdir(currentDir, { recursive: true });
  const downloaded = [];

  // Single file node
  if (!node.directory) {
    const rawName = node.name || `mega_file_${node.downloadId || Date.now()}`;
    const safeName = sanitizeName(rawName);
    const destPath = path.join(currentDir, safeName);

    // Skip if file already exists and is non-empty
    try {
      const stat = await fs.stat(destPath);
      if (stat.size > 0 && !options.overwrite) {
        print(`[MEGA] Skipping already downloaded file: ${safeName}`, "info");
        return [{ name: safeName, filePath: destPath, bytes: stat.size }];
      }
    } catch {
      // Proceed to download
    }

    print(`[MEGA] Downloading file: ${safeName} (${formatBytes(node.size || 0)})`, "info");
    const partPath = `${destPath}.part`;

    try {
      const stream = node.download();
      await pipeline(stream, createWriteStream(partPath));
      await fs.rename(partPath, destPath);
      const stat = await fs.stat(destPath);
      downloaded.push({ name: safeName, filePath: destPath, bytes: stat.size });
      print(`[MEGA] Downloaded file: ${safeName} (${formatBytes(stat.size)})`, "success");
    } catch (err) {
      try {
        await fs.unlink(partPath);
      } catch {
        // Ignore unlink error
      }
      throw err;
    }

    return downloaded;
  }

  // Folder node: process children recursively, propagating parent's API instance
  const children = node.children || [];
  print(
    `[MEGA] Processing folder "${node.name || "root"}" (${children.length} items)...`,
    "info",
  );

  for (const child of children) {
    if (node.api) child.api = node.api;
    if (child.directory) {
      const subDir = path.join(currentDir, sanitizeName(child.name || "subfolder"));
      const subResults = await downloadMegaNode(child, subDir, options);
      downloaded.push(...subResults);
    } else {
      const fileResults = await downloadMegaNode(child, currentDir, options);
      downloaded.push(...fileResults);
    }
  }

  return downloaded;
}

/**
 * Downloads a Mega.nz file or folder URL to a destination directory.
 * @param {string} megaUrl
 * @param {string} targetDir
 * @param {{ storage?: Storage|null, overwrite?: boolean }} [options]
 * @returns {Promise<Array<{ name: string, filePath: string, bytes: number }>>}
 */
export async function downloadMegaUrl(megaUrl, targetDir, options = {}) {
  const api = options.storage?.api || getAnonymousApi();

  print(`[MEGA] Resolving URL: ${megaUrl}`, "info");
  try {
    const file = File.fromURL(megaUrl, { api });
    await file.loadAttributes();
    return await downloadMegaNode(file, targetDir, options);
  } catch (err) {
    // If authenticated session expired (ESID -15), reset cache and retry anonymously once
    if (options.storage && /ESID|-15|expired user session/i.test(err?.message || "")) {
      print(`[MEGA] Session expired, retrying ${megaUrl} anonymously...`, "warning");
      activeStorage = null;
      const file = File.fromURL(megaUrl, { api: getAnonymousApi() });
      await file.loadAttributes();
      return await downloadMegaNode(file, targetDir, options);
    }
    throw err;
  }
}
