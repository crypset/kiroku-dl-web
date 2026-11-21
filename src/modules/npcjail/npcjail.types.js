/**
 * Configuration and helper functions for NPC JAIL (npc-jail.pages.dev).
 * Supports:
 * - Manga tool: https://npc-jail.pages.dev/nikke/tools/manga (and /manga/:slug)
 * - Story Gallery: https://npc-jail.pages.dev/gallery/story
 * - Illustrations Gallery: https://npc-jail.pages.dev/gallery
 * - Jukebox: https://npc-jail.pages.dev/jukebox
 */

export const NPCJAIL_HOST = "npc-jail.pages.dev";
export const NPCJAIL_ORIGIN = "https://npc-jail.pages.dev";
export const NIKKE_ILLUSTRATIONS_HOST = "https://nikke-illustrations.pages.dev";
export const JSDELIVR_BASE = "https://cdn.jsdelivr.net/gh/Diew/Nikke-db.github.io@main";
export const RAW_GITHUB_BASE = "https://raw.githubusercontent.com/Diew/Nikke-db.github.io/main";
export const JUKEBOX_CDN = "https://jukebox.nkas.workers.dev/?file=";

export const DEFAULT_PAGE_SIZE = 50;

/**
 * Validates if a URL belongs to npc-jail.pages.dev (or its associated asset domains).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isNpcJailUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      /(?:^|\.)npc-jail\.pages\.dev$/i.test(host) ||
      host === "nikke-illustrations.pages.dev"
    );
  } catch {
    return false;
  }
}

/**
 * Builds standard browser headers for NPC JAIL requests (includes Referer for CF hotlink protection).
 * @param {string} [referer]
 * @param {object} [customHeaders]
 * @returns {Record<string, string>}
 */
export function buildNpcJailHeaders(referer = NPCJAIL_ORIGIN, customHeaders = {}) {
  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: referer,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    ...customHeaders,
  };
}

/**
 * Pads a number with leading zeroes for sequential ordering.
 * @param {number|string} num
 * @param {number} [digits=3]
 * @returns {string}
 */
export function padNumber(num, digits = 3) {
  return String(num).padStart(digits, "0");
}

/**
 * Parses an NPC JAIL URL into a structured target object.
 *
 * Supported formats:
 * - Manga Tool:
 *   https://npc-jail.pages.dev/nikke/tools/manga
 *   https://npc-jail.pages.dev/nikke/tools/manga/the-old-mans-request-en
 *   https://npc-jail.pages.dev/nikke/tools/manga?lang=en
 * - Story Gallery:
 *   https://npc-jail.pages.dev/gallery/story
 *   https://npc-jail.pages.dev/gallery/story?folder=777
 * - Illustrations Gallery:
 *   https://npc-jail.pages.dev/gallery
 *   https://npc-jail.pages.dev/gallery?character=sky
 * - Jukebox:
 *   https://npc-jail.pages.dev/jukebox
 *   https://npc-jail.pages.dev/jukebox/collection/albums/898
 *   https://npc-jail.pages.dev/jukebox?theme=898
 * - Root / General:
 *   https://npc-jail.pages.dev/
 *
 * @param {string} rawUrl
 * @returns {{
 *   origin: string,
 *   mode: 'manga' | 'story' | 'gallery' | 'jukebox' | 'all',
 *   slug?: string,
 *   lang?: string,
 *   folder?: string,
 *   album?: string,
 *   artist?: string,
 *   character?: string,
 *   searchQuery?: string,
 *   initialPage: number,
 *   sort?: string
 * }}
 */
export function parseNpcJailUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const origin = parsed.origin || NPCJAIL_ORIGIN;
  const pathname = decodeURIComponent(parsed.pathname).replace(/\/+$/, "");
  const searchParams = parsed.searchParams;
  const hash = parsed.hash.replace(/^#/, "");

  const pageParam = parseInt(searchParams.get("p") || searchParams.get("page") || "1", 10);
  const initialPage = Number.isFinite(pageParam) && pageParam >= 1 ? pageParam : 1;
  const sort = searchParams.get("sort") || null;
  const searchQuery = searchParams.get("q") || searchParams.get("search") || "";
  const lang = searchParams.get("lang") || null;

  // 1. Manga: /nikke/tools/manga or /tools/manga or /manga
  const mangaMatch = pathname.match(/(?:nikke\/tools\/|tools\/)?manga(?:\/([^/?#]+))?$/i);
  if (mangaMatch) {
    const slug = mangaMatch[1] || searchParams.get("comic") || searchParams.get("slug") || hash || null;
    return {
      origin,
      mode: "manga",
      slug,
      lang,
      searchQuery,
      initialPage,
      sort,
    };
  }

  // 2. Story Gallery: /gallery/story or /story/gallery or /story
  if (pathname.match(/gallery\/story(?:\/([^/?#]+))?$/i) || pathname === "/story") {
    const storyMatch = pathname.match(/gallery\/story(?:\/([^/?#]+))?$/i);
    const folder =
      (storyMatch && storyMatch[1]) ||
      searchParams.get("folder") ||
      searchParams.get("event") ||
      hash ||
      null;
    return {
      origin,
      mode: "story",
      folder,
      searchQuery,
      initialPage,
      sort,
    };
  }

  // 3. Jukebox: /jukebox or /jukebox/...
  if (pathname.startsWith("/jukebox")) {
    const albumMatch = pathname.match(/albums?\/([^/?#]+)/i);
    const artistMatch = pathname.match(/artists?\/([^/?#]+)/i);
    const album =
      (albumMatch && albumMatch[1]) ||
      searchParams.get("album") ||
      searchParams.get("theme") ||
      hash ||
      null;
    const artist = (artistMatch && artistMatch[1]) || searchParams.get("artist") || null;
    return {
      origin,
      mode: "jukebox",
      album,
      artist,
      searchQuery,
      initialPage,
      sort,
    };
  }

  // 4. Illustrations Gallery: /gallery or nikke-illustrations.pages.dev
  if (pathname === "/gallery" || parsed.hostname === "nikke-illustrations.pages.dev") {
    const character = searchParams.get("character") || searchParams.get("char") || null;
    const artist = searchParams.get("artist") || null;
    return {
      origin,
      mode: "gallery",
      character,
      artist,
      searchQuery,
      initialPage,
      sort,
    };
  }

  // 5. Default / Root
  return {
    origin,
    mode: "all",
    searchQuery,
    initialPage,
    sort,
  };
}
