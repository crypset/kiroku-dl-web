export const DEFAULT_PAGE_SIZE = 50;

/**
 * Standard mirror lists for failover and fallback downloads.
 */
export const KEMONO_MIRRORS = [
  "https://kemono.cr",
  "https://pawchive.pw",
  "https://pawchive.st",
];

export const COOMER_MIRRORS = [
  "https://coomer.st",
  "https://pawchive.pw",
  "https://pawchive.st",
];

/**
 * Standard browser headers required to bypass DDoS-Guard / anti-bot on Kemono API endpoints.
 * The 'Accept: text/css' header is explicitly mandated by Kemono API servers.
 */
export const KEMONO_API_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/css",
  "Accept-Language": "en-US,en;q=0.9",
};

/**
 * Standard downloader headers for storage CDN nodes (n1-n4, t1, etc.).
 * Storage nodes block browser User-Agents with HTTP 403, but permit CLI downloaders.
 */
export const KEMONO_FILE_HEADERS = {
  "User-Agent": "curl/8.4.0",
  Accept: "*/*",
  "Accept-Language": "en-US,en;q=0.9",
};

/**
 * Validates if a URL belongs to Kemono, Coomer, Pawchive, or any of their domain extensions (.cr, .su, .party, .pw, .st, etc.).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isKemonoUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return /(?:^|\.)(kemono|coomer|pawchive)\.[a-z0-9\-]+$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Parses a Kemono URL into a structured target object.
 *
 * Supported formats:
 * - Single Post:
 *   https://kemono.cr/<service>/user/<userId>/post/<postId>
 *   https://kemono.cr/discord/server/<serverId>/post/<postId>
 * - Creator / User:
 *   https://kemono.cr/<service>/user/<userId>
 *   https://kemono.cr/discord/server/<serverId>
 * - Search:
 *   https://kemono.cr/posts?o=1000&q=keqing
 * - Global catalog / Recent posts:
 *   https://kemono.cr/posts or https://kemono.cr/
 *
 * @param {string} rawUrl
 * @returns {{
 *   origin: string,
 *   mode: 'post' | 'user' | 'search' | 'recent',
 *   service?: string,
 *   userId?: string,
 *   postId?: string,
 *   searchQuery?: string,
 *   initialOffset: number
 * }}
 */
export function parseKemonoUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const searchParams = parsed.searchParams;

  const oParam = parseInt(searchParams.get("o") || "0", 10);
  const qParam = searchParams.get("q") || "";

  // 1. Single Post: /<service>/user/<userId>/post/<postId> or /discord/server/<serverId>/post/<postId>
  const postMatch = pathname.match(
    /^\/([a-zA-Z0-9_\-]+)\/(?:user|server)\/([a-zA-Z0-9_\-]+)\/post\/([a-zA-Z0-9_\-]+)$/i,
  );
  if (postMatch) {
    return {
      origin,
      mode: "post",
      service: postMatch[1].toLowerCase(),
      userId: postMatch[2],
      postId: postMatch[3],
      initialOffset: 0,
    };
  }

  // 2. Creator / User: /<service>/user/<userId> or /discord/server/<serverId>
  const userMatch = pathname.match(/^\/([a-zA-Z0-9_\-]+)\/(?:user|server)\/([a-zA-Z0-9_\-]+)$/i);
  if (userMatch) {
    return {
      origin,
      mode: "user",
      service: userMatch[1].toLowerCase(),
      userId: userMatch[2],
      initialOffset: Number.isFinite(oParam) && oParam >= 0 ? oParam : 0,
      searchQuery: qParam,
    };
  }

  // 3. Search: /posts?q=... or any URL containing ?q=...
  if (qParam || pathname.startsWith("/posts")) {
    return {
      origin,
      mode: qParam ? "search" : "recent",
      searchQuery: qParam,
      initialOffset: Number.isFinite(oParam) && oParam >= 0 ? oParam : 0,
    };
  }

  // 4. Default: Recent posts
  return {
    origin,
    mode: "recent",
    searchQuery: "",
    initialOffset: Number.isFinite(oParam) && oParam >= 0 ? oParam : 0,
  };
}

/**
 * Converts post HTML content into clean readable text / markdown.
 * @param {string} html
 * @returns {string}
 */
export function cleanHtml(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&#8217;/g, "'")
    .replace(/&#8216;/g, "'")
    .replace(/&#8220;/g, '"')
    .replace(/&#8221;/g, '"')
    .replace(/&#8212;/g, "—")
    .replace(/&#8211;/g, "–")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#039;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/**
 * Extracts all external URLs from text or HTML (Mega, Google Drive, Catbox, Dropbox, Mediafire, etc.).
 * @param {string} text
 * @returns {string[]}
 */
export function extractExternalLinks(text) {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s<"'>]+/gi) || [];
  const cleaned = matches.map((u) => u.replace(/[.,;!)\],]+$/, ""));
  return [...new Set(cleaned)];
}
