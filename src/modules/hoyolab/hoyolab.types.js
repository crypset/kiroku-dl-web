import fs from "fs/promises";
import { createWriteStream } from "fs";
import path from "path";
import { pipeline } from "stream/promises";

export const HOST = "www.hoyolab.com";
export const BBS_API_BASE = "https://bbs-api-os.hoyolab.com/community";
export const DEFAULT_PAGE_SIZE = 20;

/**
 * Validates if a URL belongs to HoYoLAB.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isHoyolabUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === "www.hoyolab.com" ||
      parsed.hostname === "hoyolab.com" ||
      parsed.hostname === "m.hoyolab.com"
    );
  } catch {
    return false;
  }
}

/**
 * Checks if a URL points to Google Drive.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isGoogleDriveUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === "drive.google.com" ||
      parsed.hostname.endsWith(".drive.google.com")
    );
  } catch {
    return false;
  }
}

/**
 * Extracts Google Drive folder or file URLs from HTML content or text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractGoogleDriveUrls(text) {
  if (!text) return [];
  const matches =
    text.match(
      /https?:\/\/drive\.google\.com\/(?:drive\/folders\/|file\/d\/|open\?id=)[^\s<"'>]+/gi,
    ) || [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!)]+$/, "")))];
}

/**
 * Extracts Google Drive folder ID from a URL.
 * e.g. https://drive.google.com/drive/folders/1cW3JgmT-UvUu3nzol_UIyqNc4BdzXeFV?usp=drive_link
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function extractGoogleDriveFolderId(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const m = parsed.pathname.match(/\/folders\/([a-zA-Z0-9_\-]+)/);
    if (m) return m[1];
    return parsed.searchParams.get("id");
  } catch {
    return null;
  }
}

/**
 * Extracts Google Drive file ID from a URL.
 * e.g. https://drive.google.com/file/d/1HTb2i80whMJGxhz0DEffziyDesBBySrW/view
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function extractGoogleDriveFileId(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const m = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_\-]+)/);
    if (m) return m[1];
    return parsed.searchParams.get("id");
  } catch {
    return null;
  }
}

/**
 * Parses all files available inside a public Google Drive folder without requiring API keys.
 * Google Drive embeds the file inventory in window['_DRIVE_ivd'].
 *
 * @param {string} folderUrl
 * @param {import("axios").AxiosInstance} httpClient
 * @returns {Promise<Array<{ id: string, name: string, mimeType: string, size?: number, downloadUrl: string }>>}
 */
export async function parseGoogleDriveFolderFiles(folderUrl, httpClient) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
  };

  const res = await httpClient.get(folderUrl, { headers });
  const html = String(res.data);

  const match = html.match(/window\['_DRIVE_ivd'\]\s*=\s*'([^']+)'/);
  if (!match) return [];

  // Decode hex escape sequences: \x5b, \x22, etc.
  const decodedJson = match[1].replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );

  const parsed = JSON.parse(decodedJson);
  const rawItems = parsed[0] || [];
  const files = [];

  for (const item of rawItems) {
    if (!Array.isArray(item)) continue;
    const fileId = item[0];
    const filename = item[2];
    const mimeType = item[3];
    const size = typeof item[10] === "number" ? item[10] : undefined;

    if (fileId && filename) {
      files.push({
        id: fileId,
        name: filename,
        mimeType: mimeType || "application/octet-stream",
        size,
        downloadUrl: `https://drive.usercontent.google.com/download?id=${fileId}&export=download`,
      });
    }
  }

  return files;
}

/**
 * Downloads a file from Google Drive, handling direct downloads as well as
 * large file virus-scan confirmation intermediate pages.
 *
 * @param {string} fileId
 * @param {string} destPath
 * @param {import("axios").AxiosInstance} httpClient
 * @returns {Promise<{ filePath: string, bytes: number }>}
 */
export async function downloadGoogleDriveFile(fileId, destPath, httpClient) {
  let downloadUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download`;
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Referer: "https://drive.google.com/",
  };

  let res = await httpClient.get(downloadUrl, {
    headers,
    maxRedirects: 5,
    responseType: "stream",
    validateStatus: () => true,
  });

  const contentType = res.headers["content-type"] || "";

  // If Google Drive returns HTML, it could be a virus scan warning for large files (>100MB)
  if (contentType.includes("text/html")) {
    const chunks = [];
    for await (const chunk of res.data) {
      chunks.push(chunk);
    }
    const html = Buffer.concat(chunks).toString("utf-8");

    // Look for confirmation button/link
    const confirmMatch =
      html.match(
        /href=['"](https?:\/\/drive\.usercontent\.google\.com\/download\?[^'"]+)['"]/i,
      ) ||
      html.match(/id=['"]uc-download-link['"][^>]*href=['"]([^'"]+)['"]/i) ||
      html.match(/action=['"](https?:\/\/drive\.google\.com\/uc\?[^'"]+)['"]/i);

    if (confirmMatch) {
      downloadUrl = confirmMatch[1].replace(/&amp;/g, "&");
      res = await httpClient.get(downloadUrl, {
        headers,
        maxRedirects: 5,
        responseType: "stream",
        validateStatus: () => true,
      });
    } else {
      throw new Error(`Google Drive returned HTML error: ${html.slice(0, 200)}`);
    }
  }

  const partPath = `${destPath}.part`;
  await pipeline(res.data, createWriteStream(partPath));
  await fs.rename(partPath, destPath);

  const stats = await fs.stat(destPath);
  return { filePath: destPath, bytes: stats.size };
}

/**
 * Extracts general URLs from text or HTML.
 * @param {string} text
 * @returns {string[]}
 */
export function extractUrls(text) {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!)]+$/, "")))];
}

/**
 * Cleans HTML content into plain text for metadata sidecars.
 * @param {string} html
 * @returns {string}
 */
export function stripHtml(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}
