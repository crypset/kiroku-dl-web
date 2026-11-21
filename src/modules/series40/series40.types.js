export const SERIES40_HOST = "series40.kiev.ua";

/**
 * Validates if a URL belongs to series40.kiev.ua.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSeries40Url(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === SERIES40_HOST || parsed.hostname === `www.${SERIES40_HOST}`;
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
 * Parses a series40.kiev.ua URL to determine mode and path.
 * @param {string} rawUrl
 * @returns {{
 *   mode: 'game' | 'category',
 *   postId: string | null,
 *   slug: string | null,
 *   categoryPath: string | null,
 *   originalUrl: string
 * }}
 */
export function parseSeries40Url(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "");

    // Check for single game URL: /java_games/<cat>/<id>-<slug>.html
    const gameMatch = pathname.match(/\/java_games\/(?:[^\/]+\/)?([0-9]+)-([^\/]+)\.html$/i);
    if (gameMatch) {
      return {
        mode: "game",
        postId: gameMatch[1],
        slug: gameMatch[2],
        categoryPath: null,
        originalUrl: rawUrl,
      };
    }

    // Category URL: /java_games/<category>/ or /java_games/
    const catMatch = pathname.match(/\/java_games(?:\/([^\/]+))?/i);
    const cat = catMatch && catMatch[1] && !catMatch[1].startsWith("page") ? catMatch[1] : "";

    return {
      mode: "category",
      postId: null,
      slug: null,
      categoryPath: cat,
      originalUrl: rawUrl,
    };
  } catch {
    return {
      mode: "category",
      postId: null,
      slug: null,
      categoryPath: "",
      originalUrl: rawUrl,
    };
  }
}

/**
 * Extracts game details, attachments, and preview images from game page HTML.
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{
 *   title: string,
 *   description: string,
 *   previewImages: string[],
 *   attachments: { id: string, url: string }[]
 * }}
 */
export function extractSeries40Details(html, pageUrl) {
  // Title
  const titleMatch =
    html.match(/<h[12][^>]*class=["'](?:title|ntitle)["'][^>]*>(.*?)<\/h[12]>/i) ||
    html.match(/<h1[^>]*>(.*?)<\/h1>/i) ||
    html.match(/<title>(.*?)<\/title>/i);
  let title = "Unknown Game";
  if (titleMatch) {
    title = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "").trim());
    // Strip " » Java игры..." suffix if present
    const sepIdx = title.indexOf("»");
    if (sepIdx !== -1) title = title.slice(0, sepIdx).trim();
  }

  // Previews / screenshots in post
  const previewImages = [];
  const seenImgs = new Set();
  const imgMatches = [...html.matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)];
  for (const m of imgMatches) {
    const src = m[1];
    if (src.includes("/uploads/posts/") || src.includes(".gif") || src.includes(".jpg")) {
      const full = src.startsWith("http") ? src : `https://${SERIES40_HOST}${src.startsWith("/") ? "" : "/"}${src}`;
      if (!seenImgs.has(full)) {
        seenImgs.add(full);
        previewImages.push(full);
      }
    }
  }

  // Antileech attachment links: <a href="https://series40.kiev.ua/antileech/{id}/">
  const attachments = [];
  const seenAtt = new Set();
  const attMatches = [
    ...html.matchAll(/href=["'](https?:\/\/series40\.kiev\.ua\/antileech\/([0-9]+)\/?)["']/gi),
  ];
  for (const m of attMatches) {
    const url = m[1];
    const id = m[2];
    if (!seenAtt.has(id)) {
      seenAtt.add(id);
      attachments.push({ id, url });
    }
  }

  // Description
  const newsMatch = html.match(/<div id=["']news-id-[0-9]+["'][^>]*>([\s\S]*?)<\/div>/i);
  let description = "";
  if (newsMatch) {
    description = decodeHtmlEntities(
      newsMatch[1]
        .replace(/<span id=["']attachment["'][\s\S]*?<\/span>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .trim(),
    );
  }

  return {
    title,
    description,
    previewImages,
    attachments,
  };
}
