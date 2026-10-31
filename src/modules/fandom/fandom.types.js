export const DEFAULT_PAGE_SIZE = 30;

/**
 * Validates whether a URL belongs to a Fandom / Wikia site.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isFandomUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname.endsWith(".fandom.com") ||
      parsed.hostname === "fandom.com" ||
      parsed.hostname.endsWith(".wikia.com") ||
      parsed.hostname.endsWith(".wikia.org")
    );
  } catch {
    return false;
  }
}

/**
 * Parses a Fandom Wiki URL to extract the wiki base URL, wiki identifier, and target title.
 * Examples:
 * - https://honkai-star-rail.fandom.com/wiki/Category:Official_Media
 * - https://genshin-impact.fandom.com/wiki/Category:Wallpapers
 * - https://honkai-star-rail.fandom.com/wiki/File:1_Million_Weibo_Followers_Artwork.png
 *
 * @param {string} rawUrl
 * @returns {{ wikiBaseUrl: string, wikiName: string, title: string, mode: "category"|"file" }}
 */
export function parseFandomUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const wikiBaseUrl = `${parsed.protocol}//${parsed.host}`;
  const wikiName = parsed.hostname.split(".")[0];

  let title = "";
  if (parsed.pathname.includes("/wiki/")) {
    const rawTitle = parsed.pathname.split("/wiki/")[1] || "";
    title = decodeURIComponent(rawTitle.replace(/_/g, " ")).trim();
  } else if (parsed.searchParams.has("title")) {
    title = decodeURIComponent(parsed.searchParams.get("title").replace(/_/g, " ")).trim();
  }

  let mode = "category";
  if (/^file:/i.test(title)) {
    mode = "file";
  } else if (!/^category:/i.test(title)) {
    // If user provided plain name without "Category:", default to category
    title = `Category:${title}`;
  }

  return { wikiBaseUrl, wikiName, title, mode };
}

/**
 * Ensures a Wikia CDN image URL bypasses on-the-fly lossy WebP compression
 * and returns the true original full-resolution image.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function buildOriginalCdnUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.includes("nocookie.net") || parsed.hostname.includes("wikia")) {
      parsed.searchParams.set("format", "original");
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl.includes("?") ? `${rawUrl}&format=original` : `${rawUrl}?format=original`;
  }
}

/**
 * Batch queries MediaWiki imageinfo for up to 50 file titles in a single HTTP request.
 *
 * @param {string} wikiBaseUrl
 * @param {string[]} fileTitles - e.g. ["File:A.png", "File:B.jpg"]
 * @param {import("axios").AxiosInstance} httpClient
 * @returns {Promise<Map<string, object>>}
 */
export async function batchFetchImageInfo(wikiBaseUrl, fileTitles, httpClient) {
  if (!fileTitles || fileTitles.length === 0) return new Map();

  const apiUrl = `${wikiBaseUrl}/api.php`;
  const infoMap = new Map();

  // MediaWiki allows up to 50 titles per query
  const BATCH_LIMIT = 50;
  for (let i = 0; i < fileTitles.length; i += BATCH_LIMIT) {
    const batch = fileTitles.slice(i, i + BATCH_LIMIT);
    const res = await httpClient.get(apiUrl, {
      params: {
        action: "query",
        format: "json",
        titles: batch.join("|"),
        prop: "imageinfo",
        iiprop: "url|size|mime|sha1|timestamp|dimensions",
      },
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Referer: `${wikiBaseUrl}/`,
      },
    });

    const pages = res.data?.query?.pages || {};
    for (const page of Object.values(pages)) {
      if (page && page.title && page.imageinfo && page.imageinfo[0]) {
        const info = page.imageinfo[0];
        infoMap.set(page.title, {
          pageId: page.pageid,
          title: page.title,
          url: buildOriginalCdnUrl(info.url),
          originalUrl: info.url,
          size: info.size,
          width: info.width,
          height: info.height,
          mime: info.mime,
          sha1: info.sha1,
          timestamp: info.timestamp,
          descriptionUrl: info.descriptionurl,
        });
      }
    }
  }

  return infoMap;
}
