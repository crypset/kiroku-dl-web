export const SETOM_HOST = "se.tom.ru";

/**
 * Validates if a URL belongs to se.tom.ru.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSetomUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === SETOM_HOST || parsed.hostname === `www.${SETOM_HOST}`;
  } catch {
    return false;
  }
}

/**
 * Decodes a Windows-1251 buffer into a UTF-8 string.
 * @param {ArrayBuffer|Buffer} buffer
 * @returns {string}
 */
export function decodeWindows1251(buffer) {
  if (!buffer) return "";
  try {
    const decoder = new TextDecoder("windows-1251");
    return decoder.decode(buffer);
  } catch {
    return buffer.toString("utf-8");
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
    .replace(/&raquo;/g, "»")
    .replace(/&laquo;/g, "«")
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
 * Parses a se.tom.ru URL to identify mode and ID/slug.
 * @param {string} rawUrl
 * @returns {{
 *   mode: 'game' | 'category',
 *   postId: string | null,
 *   slug: string | null,
 *   originalUrl: string
 * }}
 */
export function parseSetomUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname;

    const gameMatch = pathname.match(/\/java-games\/([0-9]+)-([^\/]+)\.html$/i);
    if (gameMatch) {
      return {
        mode: "game",
        postId: gameMatch[1],
        slug: gameMatch[2],
        originalUrl: rawUrl,
      };
    }

    return {
      mode: "category",
      postId: null,
      slug: null,
      originalUrl: rawUrl,
    };
  } catch {
    return {
      mode: "category",
      postId: null,
      slug: null,
      originalUrl: rawUrl,
    };
  }
}

/**
 * Extracts game details, download links and screenshots from se.tom.ru post HTML.
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{
 *   title: string,
 *   description: string,
 *   screenshots: string[],
 *   downloadLinks: { id: string, url: string, filename: string }[]
 * }}
 */
export function extractSetomDetails(html, pageUrl) {
  // Title
  const titleMatch =
    html.match(/<h[12][^>]*class=["']ntitle["'][^>]*>(.*?)<\/h[12]>/i) ||
    html.match(/<title>(.*?)<\/title>/i);
  let title = "Unknown Game";
  if (titleMatch) {
    title = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "").trim());
    const sepIdx = title.indexOf("»");
    if (sepIdx !== -1) title = title.slice(0, sepIdx).trim();
  }

  // Screenshots in uploads/posts/
  const screenshots = [];
  const seenImgs = new Set();
  const imgMatches = [...html.matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)];
  for (const m of imgMatches) {
    const src = m[1];
    if (src.includes("/uploads/posts/") && !src.includes("templates/")) {
      const full = src.startsWith("http") ? src : `http://${SETOM_HOST}${src.startsWith("/") ? "" : "/"}${src}`;
      if (!seenImgs.has(full)) {
        seenImgs.add(full);
        screenshots.push(full);
      }
    }
  }

  // Download links: engine/download.php?id={id}
  const downloadLinks = [];
  const seenDl = new Set();
  const dlMatches = [
    ...html.matchAll(
      /<a\s+[^>]*href=["'](?:https?:\/\/se\.tom\.ru)?\/engine\/download\.php\?id=([0-9]+)["'][^>]*>(.*?)<\/a>/gi,
    ),
  ];

  for (const m of dlMatches) {
    const id = m[1];
    const linkText = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, "").trim());
    const url = `http://${SETOM_HOST}/engine/download.php?id=${id}`;

    if (!seenDl.has(id)) {
      seenDl.add(id);
      downloadLinks.push({
        id,
        url,
        filename: linkText || `game_${id}.jar`,
      });
    }
  }

  // Description
  const newsMatch = html.match(/<td class=["']news["'][^>]*>([\s\S]*?)<\/td>/i) || html.match(/<div class=["']base news["'][^>]*>([\s\S]*?)<\/div>/i);
  let description = "";
  if (newsMatch) {
    description = decodeHtmlEntities(
      newsMatch[1]
        .replace(/<a\s+[^>]*href=["'][^"']*download\.php[^"']*["'][\s\S]*?<\/a>/gi, "")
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
