import http from "http";
import https from "https";
import axios from "axios";

export const SEFAN_HOST = "sefan.ru";

/**
 * Validates if a URL belongs to sefan.ru.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSefanUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === SEFAN_HOST || parsed.hostname === `www.${SEFAN_HOST}`;
  } catch {
    return false;
  }
}

/**
 * Decodes standard HTML entities.
 * @param {string} str
 * @returns {string}
 */
export function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&#171;/g, "«")
    .replace(/&#187;/g, "»")
    .replace(/&#8217;/g, "'")
    .replace(/&#8216;/g, "'")
    .replace(/&#8220;/g, '"')
    .replace(/&#8221;/g, '"')
    .replace(/&#8212;/g, "—")
    .replace(/&#8211;/g, "–")
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

/**
 * Parses a sefan.ru URL and determines target mode and parameters.
 * @param {string} rawUrl
 * @returns {{
 *   mode: 'game' | 'search' | 'category',
 *   gameId: string | null,
 *   searchQuery: string | null,
 *   catPath: string | null,
 *   originalUrl: string
 * }}
 */
export function parseSefanUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const searchParams = parsed.searchParams;

    const gameId = searchParams.get("id");
    const searchQuery = searchParams.get("search");
    const lPath = searchParams.get("l");

    if (parsed.pathname.includes("search.php") || searchQuery) {
      return {
        mode: "search",
        gameId: null,
        searchQuery: searchQuery || "",
        catPath: null,
        originalUrl: rawUrl,
      };
    }

    if (gameId && (parsed.pathname.includes("my.php") || !lPath)) {
      return {
        mode: "game",
        gameId,
        searchQuery: null,
        catPath: null,
        originalUrl: rawUrl,
      };
    }

    if (lPath && lPath.endsWith(".jar")) {
      // Direct game resolution page, still treat as game mode
      return {
        mode: "game",
        gameId: gameId || lPath,
        searchQuery: null,
        catPath: lPath,
        originalUrl: rawUrl,
      };
    }

    return {
      mode: "category",
      gameId: null,
      searchQuery: null,
      catPath: lPath || "games",
      originalUrl: rawUrl,
    };
  } catch {
    return {
      mode: "category",
      gameId: null,
      searchQuery: null,
      catPath: "games",
      originalUrl: rawUrl,
    };
  }
}

/**
 * Manages HTTP session for sefan.ru with cookie persistence and automatic
 * /immortal/ anti-bot challenge bypass.
 */
export class SefanSession {
  /**
   * @param {{ userAgent?: string, timeout?: number }} [options]
   */
  constructor({ userAgent, timeout = 60000 } = {}) {
    this.userAgent =
      userAgent ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    this.timeout = Math.max(timeout, 60000);
    this.cookies = new Map();
    // Default language cookie
    this.cookies.set("lan", "en");
    this.cookies.set("style", "2");

    // Dedicated HTTP/HTTPS agents with generous socket timeout so Node.js v22 doesn't abort connections
    this.httpAgent = new http.Agent({ keepAlive: true, timeout: this.timeout });
    this.httpsAgent = new https.Agent({ keepAlive: true, timeout: this.timeout, rejectUnauthorized: false });
  }

  /**
   * Updates cookie jar from response headers.
   * @param {object} headers
   */
  updateCookies(headers) {
    const setCookie = headers["set-cookie"];
    if (!setCookie) return;
    const cookieHeaders = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const h of cookieHeaders) {
      if (!h) continue;
      const [nameVal] = h.split(";");
      const eqIdx = nameVal.indexOf("=");
      if (eqIdx !== -1) {
        const key = nameVal.slice(0, eqIdx).trim();
        const val = nameVal.slice(eqIdx + 1).trim();
        if (key) this.cookies.set(key, val);
      }
    }
  }

  /**
   * Builds the Cookie header string.
   * @returns {string}
   */
  getCookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  /**
   * Solves /immortal/ anti-bot challenge if encountered.
   * @param {string} initialUrl
   * @param {string} locationHeader
   */
  async solveChallenge(initialUrl, locationHeader) {
    let immUrl = locationHeader;
    if (immUrl.startsWith("/")) {
      immUrl = `https://${SEFAN_HOST}${immUrl}`;
    }

    // 1. Fetch challenge landing page
    const immRes = await axios.get(immUrl, {
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
      headers: {
        "User-Agent": this.userAgent,
        Cookie: this.getCookieHeader(),
        Referer: initialUrl,
      },
      timeout: this.timeout,
      validateStatus: () => true,
    });
    this.updateCookies(immRes.headers);

    // 2. Extract captcha start link
    const html = typeof immRes.data === "string" ? immRes.data : "";
    const capMatch = html.match(/href=["'](\/immortal\/[^"']+cap=start)["']/i);
    if (capMatch) {
      let capUrl = capMatch[1].replace(/&amp;/g, "&");
      if (capUrl.startsWith("/")) {
        capUrl = `https://${SEFAN_HOST}${capUrl}`;
      }

      const capRes = await axios.get(capUrl, {
        httpAgent: this.httpAgent,
        httpsAgent: this.httpsAgent,
        headers: {
          "User-Agent": this.userAgent,
          Cookie: this.getCookieHeader(),
          Referer: immUrl,
        },
        timeout: this.timeout,
        validateStatus: () => true,
      });
      this.updateCookies(capRes.headers);
    }
  }

  /**
   * Performs an HTTP GET request, automatically resolving anti-bot redirects.
   * @param {string} url
   * @param {object} [options]
   * @returns {Promise<import("axios").AxiosResponse>}
   */
  async get(url, options = {}) {
    const headers = {
      "User-Agent": this.userAgent,
      Cookie: this.getCookieHeader(),
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      ...options.headers,
    };

    let res = await axios.get(url, {
      httpAgent: this.httpAgent,
      httpsAgent: this.httpsAgent,
      ...options,
      headers,
      timeout: options.timeout ?? this.timeout,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    this.updateCookies(res.headers);

    // Check for 307 redirect to /immortal/
    if (res.status === 307 && res.headers.location?.includes("/immortal/")) {
      await this.solveChallenge(url, res.headers.location);
      // Retry original request with verified cookies
      headers.Cookie = this.getCookieHeader();
      res = await axios.get(url, {
        httpAgent: this.httpAgent,
        httpsAgent: this.httpsAgent,
        ...options,
        headers,
        timeout: options.timeout ?? this.timeout,
        maxRedirects: 5,
        validateStatus: () => true,
      });
      this.updateCookies(res.headers);
    } else if (res.status >= 300 && res.status < 400 && res.headers.location) {
      let nextUrl = res.headers.location;
      if (nextUrl.startsWith("/")) nextUrl = `https://${SEFAN_HOST}${nextUrl}`;
      headers.Cookie = this.getCookieHeader();
      res = await axios.get(nextUrl, {
        httpAgent: this.httpAgent,
        httpsAgent: this.httpsAgent,
        ...options,
        headers,
        timeout: options.timeout ?? this.timeout,
        maxRedirects: 5,
        validateStatus: () => true,
      });
      this.updateCookies(res.headers);
    }

    return res;
  }
}

/**
 * Extracts game details and resolution links from the main game page HTML.
 * @param {string} html
 * @returns {{
 *   title: string,
 *   vendor: string,
 *   genre: string,
 *   added: string,
 *   rating: string,
 *   description: string,
 *   screenshotUrl: string | null,
 *   resolutionLinks: { resolution: string, url: string }[]
 * }}
 */
export function extractGameDetails(html) {
  const titleMatch =
    html.match(/<div class="h"><h1>(.*?)<\/h1><\/div>/i) ||
    html.match(/<h1>(.*?)<\/h1>/i) ||
    html.match(/<title>(.*?)<\/title>/i);
  const title = decodeHtmlEntities(titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "").trim() : "Unknown");

  const vendorMatch = html.match(/<span class="o">Vendor:<\/span>\s*<a[^>]*>(.*?)<\/a>/i);
  const vendor = decodeHtmlEntities(vendorMatch ? vendorMatch[1].trim() : "");

  const genreMatch = html.match(/<b class="o">Genre:<\/b>\s*([\s\S]*?)<\/div>/i);
  const genre = decodeHtmlEntities(
    genreMatch ? genreMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "",
  );

  const addedMatch = html.match(/<span class="o">Added:<\/span>\s*([^<]+)/i);
  const added = addedMatch ? addedMatch[1].replace(/&nbsp;/g, " ").trim() : "";

  const ratingMatch = html.match(/<span class="o">Rating:<\/span>\s*([^<]+)/i);
  const rating = ratingMatch ? ratingMatch[1].replace(/&nbsp;/g, " ").trim() : "";

  // Screenshot
  const imgMatch = html.match(/<img class="v"\s+src=["']([^"']+)["']/i) || html.match(/src=["'](\/data\/gcache\/[^"']+)["']/i);
  let screenshotUrl = null;
  if (imgMatch) {
    screenshotUrl = imgMatch[1].startsWith("http") ? imgMatch[1] : `https://${SEFAN_HOST}${imgMatch[1]}`;
  }

  // Description: usually inside <div class="f">...</div>
  const fBlocks = [...html.matchAll(/<div class="f">([\s\S]*?)<\/div>/gi)].map((m) => m[1]);
  let description = "";
  for (const block of fBlocks) {
    if (!block.includes("Vendor:") && !block.includes("Added:") && !block.includes("Download") && !block.includes("loads/")) {
      const clean = decodeHtmlEntities(block.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim());
      if (clean.length > description.length) {
        description = clean;
      }
    }
  }

  // Resolution links: e.g. <a href="/loads/?l=games/240x320/Java/...">240x320</a>
  const resolutionLinks = [];
  const resMatches = [...html.matchAll(/<a\s+href=["']([^"']*\/loads\/\?l=games\/([0-9]+x[0-9]+)\/Java\/[^"']*)["'][^>]*>(.*?)<\/a>/gi)];
  const seenRes = new Set();
  for (const m of resMatches) {
    const url = m[1].replace(/&amp;/g, "&");
    const fullUrl = url.startsWith("http") ? url : `https://${SEFAN_HOST}${url}`;
    const resolution = m[2];
    if (!seenRes.has(fullUrl)) {
      seenRes.add(fullUrl);
      resolutionLinks.push({ resolution, url: fullUrl });
    }
  }

  return {
    title,
    vendor,
    genre,
    added,
    rating,
    description,
    screenshotUrl,
    resolutionLinks,
  };
}

/**
 * Extracts downloadable file links (.jar, .jad) from a resolution page HTML.
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{
 *   url: string,
 *   extension: string,
 *   label: string,
 *   size: string
 * }[]}
 */
export function extractResolutionFiles(html, pageUrl) {
  const files = [];
  const seenUrls = new Set();

  // Pattern: download links on sefan contain token /[0-9]+-.../loads/games...jar or .jad
  const linkMatches = [
    ...html.matchAll(
      /<div class="ts">([\s\S]*?)<\/div>/gi,
    ),
  ];

  for (const block of linkMatches) {
    const text = block[1];
    const aTags = [...text.matchAll(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi)];
    if (aTags.length === 0) continue;

    // Device / vendor label is often in the first link or plain text
    const labelMatch = text.match(/<a[^>]*>(?:For\s+)?([^<]+)<\/a>/i);
    const label = labelMatch ? decodeHtmlEntities(labelMatch[1].trim()) : "General";

    // Size
    const sizeMatch = text.match(/<b class="o">([0-9\s]+(?:кБ|Кб|KB|kB|MB|МБ))<\/b>/i) || text.match(/\(([0-9\s]+(?:кБ|Кб|KB|kB))\)/i);
    const size = sizeMatch ? decodeHtmlEntities(sizeMatch[1].trim()) : "";

    for (const a of aTags) {
      let fileUrl = a[1].replace(/&amp;/g, "&");
      if (fileUrl.startsWith("/")) {
        fileUrl = `https://${SEFAN_HOST}${fileUrl}`;
      }

      try {
        const parsed = new URL(fileUrl);
        const lowerPath = parsed.pathname.toLowerCase();
        if (!lowerPath.endsWith(".jar") && !lowerPath.endsWith(".jad")) {
          continue;
        }
        const extension = lowerPath.endsWith(".jad") ? "jad" : "jar";
        const tagText = a[2].replace(/<[^>]+>/g, "").trim();

        if (!seenUrls.has(fileUrl)) {
          seenUrls.add(fileUrl);
          files.push({
            url: fileUrl,
            extension,
            label: `${label} (${tagText})`.replace(/\s+/g, " "),
            size,
          });
        }
      } catch {
        continue;
      }
    }
  }

  // Fallback: any direct .jar / .jad links on page with token
  if (files.length === 0) {
    const fallbackMatches = [
      ...html.matchAll(/href=["'](https:\/\/[^"']+\/(?:loads\/games[^"']+\.(?:jar|jad)[^"']*))["']/gi),
    ];
    for (const m of fallbackMatches) {
      let fileUrl = m[1].replace(/&amp;/g, "&");
      try {
        const parsed = new URL(fileUrl);
        const lowerPath = parsed.pathname.toLowerCase();
        if (!lowerPath.endsWith(".jar") && !lowerPath.endsWith(".jad")) {
          continue;
        }
        const extension = lowerPath.endsWith(".jad") ? "jad" : "jar";
        if (!seenUrls.has(fileUrl)) {
          seenUrls.add(fileUrl);
          files.push({
            url: fileUrl,
            extension,
            label: "Download",
            size: "",
          });
        }
      } catch {
        continue;
      }
    }
  }

  return files;
}
