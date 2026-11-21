export const GAMESMOB_HOST = "gamesmob.ru";

/**
 * Validates if a URL belongs to gamesmob.ru.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isGamesmobUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === GAMESMOB_HOST || parsed.hostname === `www.${GAMESMOB_HOST}`;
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
 * Parses gamesmob.ru URL to identify mode and category/slug.
 * @param {string} rawUrl
 * @returns {{
 *   mode: 'game' | 'category',
 *   categorySlug: string | null,
 *   gameSlug: string | null,
 *   originalUrl: string
 * }}
 */
export function parseGamesmobUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/^\/+|\/+$/g, "");

    if (pathname.startsWith("category/")) {
      const parts = pathname.split("/");
      return {
        mode: "category",
        categorySlug: parts[1] || "",
        gameSlug: null,
        originalUrl: rawUrl,
      };
    }

    if (pathname && !["about", "kontakty", "kak-skachat-igry"].includes(pathname)) {
      return {
        mode: "game",
        categorySlug: null,
        gameSlug: pathname,
        originalUrl: rawUrl,
      };
    }

    return {
      mode: "category",
      categorySlug: "",
      gameSlug: null,
      originalUrl: rawUrl,
    };
  } catch {
    return {
      mode: "category",
      categorySlug: "",
      gameSlug: null,
      originalUrl: rawUrl,
    };
  }
}

/**
 * Extracts game details, download links and screenshots from gamesmob post HTML.
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{
 *   title: string,
 *   description: string,
 *   screenshots: string[],
 *   downloadLinks: { id: string, url: string, label: string }[]
 * }}
 */
export function extractGamesmobDetails(html, pageUrl) {
  // Title: in WordPress single post, the post title is usually the first h2 or in <title> before " - скачать"
  const postTitleMatch =
    html.match(/<h2[^>]*><a[^>]*rel=["']bookmark["'][^>]*>(.*?)<\/a><\/h2>/i) ||
    html.match(/<h2[^>]*class=["']title["'][^>]*>(.*?)<\/h2>/i) ||
    html.match(/<div class=["']content["'][\s\S]*?<h2[^>]*>(.*?)<\/h2>/i) ||
    html.match(/<title>(.*?)<\/title>/i);

  let title = "Unknown Game";
  if (postTitleMatch) {
    title = decodeHtmlEntities(postTitleMatch[1].replace(/<[^>]+>/g, "").trim());
    // Strip common suffixes
    title = title.replace(/\s*-\s*скачать.*$/i, "").replace(/\s*».*$/i, "").trim();
  }

  // Screenshots: <img ... src="..."> inside the post
  const screenshots = [];
  const seenImgs = new Set();
  const imgMatches = [...html.matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)];
  for (const m of imgMatches) {
    const src = m[1];
    if (
      (src.includes("/wp-content/uploads/") || src.includes(".jpg") || src.includes(".png") || src.includes(".gif")) &&
      !src.includes("/themes/") &&
      !src.includes("/plugins/") &&
      !src.includes("gravatar")
    ) {
      const full = src.startsWith("http") ? src : `https://${GAMESMOB_HOST}${src.startsWith("/") ? "" : "/"}${src}`;
      if (!seenImgs.has(full)) {
        seenImgs.add(full);
        screenshots.push(full);
      }
    }
  }

  // Download links: <a href="https://gamesmob.ru/download/{id}/">...</a>
  const downloadLinks = [];
  const seenDl = new Set();

  // Pattern 1: [filename (resolution).jar] => /download/{id}/
  const dlMatches = [
    ...html.matchAll(
      /(?:\[([^\]]+)\]\s*=>\s*)?<a\s+[^>]*href=["'](?:https?:\/\/gamesmob\.ru)?\/download\/([0-9]+)\/?["'][^>]*>(.*?)<\/a>/gi,
    ),
  ];

  for (const m of dlMatches) {
    const labelPrefix = m[1] ? m[1].trim() : "";
    const id = m[2];
    const linkText = m[3].replace(/<[^>]+>/g, "").trim();
    const url = `https://${GAMESMOB_HOST}/download/${id}/`;

    if (!seenDl.has(id)) {
      seenDl.add(id);
      const label = labelPrefix || linkText || `Download ${id}`;
      downloadLinks.push({ id, url, label });
    }
  }

  // Description
  const entryMatch = html.match(/<div class=["']entry["'][^>]*>([\s\S]*?)<\/div>/i);
  let description = "";
  if (entryMatch) {
    description = decodeHtmlEntities(
      entryMatch[1]
        .replace(/<div class=["']wp-downloadmanager["'][\s\S]*?<\/div>/gi, "")
        .replace(/<a\s+[^>]*href=["'][^"']*\/download\/[0-9]+\/?[^"']*["'][\s\S]*?<\/a>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .trim(),
    );
  }

  return {
    title,
    description,
    screenshots,
    downloadLinks,
  };
}
