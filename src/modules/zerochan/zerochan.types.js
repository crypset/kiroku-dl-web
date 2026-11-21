export const DEFAULT_PAGE_SIZE = 50;
export const ZEROCHAN_ORIGIN = "https://www.zerochan.net";

/**
 * Validates if a URL belongs to Zerochan.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isZerochanUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return /(?:^|\.)zerochan\.net$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Parses a Zerochan URL into a structured target object.
 *
 * Supported formats:
 * - Single Image:
 *   https://www.zerochan.net/3935619
 *   https://www.zerochan.net/full/3935619
 * - Tag / Character / Series:
 *   https://www.zerochan.net/Keqing
 *   https://www.zerochan.net/Genshin+Impact?p=2&s=fav
 *   https://www.zerochan.net/Keqing,Solo
 * - Search:
 *   https://www.zerochan.net/search?q=keqing
 * - User:
 *   https://www.zerochan.net/user/Meisansan33
 *
 * API Query Parameters (https://www.zerochan.net/api):
 * - p: Page number
 * - l: Limit (1-250)
 * - s: Sort (id|fav)
 * - t: Time (0|1|2)
 * - d: Dimension (large|huge|landscape|portrait|square)
 * - c: Color (red|blue|green|...)
 * - strict: Strict tag matching
 *
 * @param {string} rawUrl
 * @returns {{
 *   origin: string,
 *   mode: 'post' | 'tag' | 'search' | 'user',
 *   id?: string,
 *   tag?: string,
 *   searchQuery?: string,
 *   username?: string,
 *   initialPage: number,
 *   pageSize?: number,
 *   sort?: string,
 *   time?: string,
 *   dimension?: string,
 *   color?: string,
 *   strict?: boolean
 * }}
 */
export function parseZerochanUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const origin = parsed.origin || ZEROCHAN_ORIGIN;
  const pathname = decodeURIComponent(parsed.pathname).replace(/\/+$/, "");
  const searchParams = parsed.searchParams;

  const pageParam = parseInt(searchParams.get("p") || searchParams.get("page") || "1", 10);
  const initialPage = Number.isFinite(pageParam) && pageParam >= 1 ? pageParam : 1;

  const limitParam = parseInt(searchParams.get("l") || searchParams.get("limit") || "", 10);
  const pageSize = Number.isFinite(limitParam) && limitParam >= 1 ? limitParam : undefined;

  const sort = searchParams.get("s") || searchParams.get("sort") || null;
  const time = searchParams.get("t") || searchParams.get("time") || null;
  const dimension = searchParams.get("d") || searchParams.get("dimension") || null;
  const color = searchParams.get("c") || searchParams.get("color") || null;
  const strict = searchParams.has("strict") || searchParams.get("strict") === "1" || searchParams.get("strict") === "true";

  const queryParam = searchParams.get("q") || "";

  // 1. Single Image: /<id> or /full/<id> where <id> is numeric
  const postMatch = pathname.match(/^\/(?:full\/)?(\d+)$/i);
  if (postMatch) {
    return {
      origin,
      mode: "post",
      id: postMatch[1],
      initialPage: 1,
      sort,
    };
  }

  // 2. Search query: /search?q=... or any page with ?q=
  if (pathname.toLowerCase() === "/search" || queryParam) {
    return {
      origin,
      mode: "search",
      searchQuery: queryParam || pathname.replace(/^\/search/i, "").replace(/^\/+/, ""),
      initialPage,
      pageSize,
      sort,
      time,
      dimension,
      color,
      strict,
    };
  }

  // 3. User profile uploads / favorites: /user/<username>
  const userMatch = pathname.match(/^\/user\/([^/?#]+)/i);
  if (userMatch) {
    return {
      origin,
      mode: "user",
      username: userMatch[1],
      initialPage,
      pageSize,
      sort,
      time,
      dimension,
      color,
      strict,
    };
  }

  // 4. Tag / Franchise / Character: /<TagName>
  const cleanTag = pathname.replace(/^\/+/, "").replace(/\+/g, " ");
  return {
    origin,
    mode: "tag",
    tag: cleanTag || "all",
    initialPage,
    pageSize,
    sort,
    time,
    dimension,
    color,
    strict,
  };
}

/**
 * Standard browser/API headers for Zerochan.
 * Per https://www.zerochan.net/api:
 * "To access the API, a user-agent header containing the name of your project
 * and your Zerochan username is required. For example: 'My AI learning app - MyUsername'."
 *
 * @param {string} [referer]
 * @param {string} [cookie]
 * @param {string|null} [username]
 * @param {string} [projectName="Kiroku"]
 * @returns {Record<string, string>}
 */
export function buildZerochanHeaders(
  referer = "https://www.zerochan.net/",
  cookie = null,
  username = null,
  projectName = "Kiroku"
) {
  const userAgent = username
    ? `${projectName} - ${username}`
    : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

  return {
    "User-Agent": userAgent,
    Accept:
      "application/json,text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: referer,
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

/**
 * Standard image fetch headers for Zerochan CDN nodes (static.zerochan.net, s1, s3, etc.).
 * @param {string} [referer]
 * @param {string|null} [username]
 * @param {string} [projectName="Kiroku"]
 * @returns {Record<string, string>}
 */
export function buildZerochanImageHeaders(
  referer = "https://www.zerochan.net/",
  username = null,
  projectName = "Kiroku"
) {
  const userAgent = username
    ? `${projectName} - ${username}`
    : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

  return {
    "User-Agent": userAgent,
    Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    "Sec-Fetch-Dest": "image",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Site": "same-site",
    Referer: referer,
  };
}

/**
 * Safely extracts JSON from Zerochan API responses.
 * Zerochan API endpoints often append HTML template footers or output leading wrappers
 * when returning JSON (especially alongside PHP warnings on status 500).
 *
 * @param {string|object} raw
 * @returns {object|null}
 */
export function extractZerochanJson(raw) {
  if (typeof raw === "object" && raw !== null) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;

  // 1. Direct parse attempt
  try {
    return JSON.parse(raw);
  } catch {}

  // 2. Find balanced JSON object starting with {"items": or { "items":
  const startIdx = raw.search(/\{\s*"items"\s*:/);
  if (startIdx !== -1) {
    let depth = 0;
    for (let i = startIdx; i < raw.length; i++) {
      if (raw[i] === "{") depth++;
      else if (raw[i] === "}") {
        depth--;
        if (depth === 0) {
          const jsonStr = raw.slice(startIdx, i + 1);
          try {
            return JSON.parse(jsonStr);
          } catch {}
          break;
        }
      }
    }
  }

  // 3. Fallback: match outermost balanced JSON object
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
    } catch {}
  }

  return null;
}

/**
 * Parses image details string from Zerochan thumbnail title attribute.
 * Example: "3100&#10005;5555 10244kb jpg\nMeisansan33\nUploaded by Doopliss"
 * @param {string} rawDetails
 * @returns {{
 *   width?: number,
 *   height?: number,
 *   sizeBytes?: number,
 *   extension?: string,
 *   artist?: string,
 *   uploader?: string
 * }}
 */
export function parseImageDetails(rawDetails) {
  if (!rawDetails) return {};

  const decoded = rawDetails
    .replace(/&#10005;/g, "x")
    .replace(/[✕×]/g, "x")
    .replace(/&amp;/g, "&");

  const lines = decoded.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstLine = lines[0] || "";

  // Match dimensions: e.g. 3100x5555
  const dimMatch = firstLine.match(/(\d+)\s*x\s*(\d+)/i);
  const width = dimMatch ? parseInt(dimMatch[1], 10) : undefined;
  const height = dimMatch ? parseInt(dimMatch[2], 10) : undefined;

  // Match file size: e.g. 10244kb or 2.5mb
  const sizeMatch = firstLine.match(/(\d+(?:\.\d+)?)\s*(kb|mb)/i);
  let sizeBytes = undefined;
  if (sizeMatch) {
    const val = parseFloat(sizeMatch[1]);
    const unit = sizeMatch[2].toLowerCase();
    sizeBytes = unit === "mb" ? Math.round(val * 1024 * 1024) : Math.round(val * 1024);
  }

  // Match extension: e.g. jpg, png, webp, gif
  const extMatch = firstLine.match(/\b(jpe?g|png|webp|avif|gif)\b/i);
  const extension = extMatch ? (extMatch[1].toLowerCase() === "jpeg" ? "jpg" : extMatch[1].toLowerCase()) : undefined;

  const artist = lines.length > 1 && !lines[1].toLowerCase().startsWith("uploaded by") ? lines[1] : undefined;
  const uploaderLine = lines.find((l) => l.toLowerCase().startsWith("uploaded by"));
  const uploader = uploaderLine ? uploaderLine.replace(/^uploaded by\s*/i, "").trim() : undefined;

  return {
    width,
    height,
    sizeBytes,
    extension,
    artist,
    uploader,
  };
}
