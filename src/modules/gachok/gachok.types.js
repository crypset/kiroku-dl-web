export const GACHOK_HOST = "gachok.work";
export const GACHOK_API_BASE = "https://gachok.work/wp-json/wp/v2";
export const DEFAULT_PAGE_SIZE = 20;

/**
 * Validates if a URL belongs to gachok.work.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isGachokUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === GACHOK_HOST || parsed.hostname === `www.${GACHOK_HOST}`;
  } catch {
    return false;
  }
}

/**
 * Decodes standard and Ukrainian/Cyrillic HTML entities.
 * @param {string} str
 * @returns {string}
 */
export function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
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
    .replace(/&#x2764;&#xfe0f;/g, "❤️")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
}

/**
 * Converts post content HTML into clean, readable Markdown instructions.
 * Strips out related post teasers, widgets, and external wrappers.
 *
 * @param {string} html
 * @param {string} [title]
 * @returns {string}
 */
export function cleanPostContentToMarkdown(html, title) {
  if (!html) return "";

  // 1. Remove related post carousels and query templates
  let cleaned = html
    .replace(/<div class="su-posts[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, "")
    .replace(/<div class="wp-block-query[^>]*>[\s\S]*?<\/ul>\s*<\/div>\s*<\/div>/gi, "")
    .replace(/<div class="wp-block-query[^>]*>[\s\S]*?<\/div>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  // 2. Remove script and style tags
  cleaned = cleaned.replace(/<(?:script|style)[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "");

  // 3. Convert headings (h1 - h6)
  cleaned = cleaned.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, text) => {
    const headingText = text.replace(/<[^>]+>/g, "").trim();
    return `\n\n${"#".repeat(Number(level))} ${headingText}\n\n`;
  });

  // 4. Convert lists
  cleaned = cleaned.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, text) => {
    return `\n- ${text.trim()}`;
  });
  cleaned = cleaned.replace(/<\/?ul[^>]*>/gi, "\n");
  cleaned = cleaned.replace(/<\/?ol[^>]*>/gi, "\n");

  // 5. Convert strong/b and em/i
  cleaned = cleaned.replace(/<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, "**$1**");
  cleaned = cleaned.replace(/<(?:em|i)[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, "*$1*");

  // 6. Convert links
  cleaned = cleaned.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (match, href, text) => {
    const cleanText = text.replace(/<[^>]+>/g, "").trim();
    if (!cleanText) return "";
    return `[${cleanText}](${href})`;
  });

  // 7. Strip inline images/figures (they will be saved as separate assets)
  cleaned = cleaned.replace(/<figure[^>]*>[\s\S]*?<\/figure>/gi, "");
  cleaned = cleaned.replace(/<img[^>]*>/gi, "");

  // 8. Convert structural spacing
  cleaned = cleaned.replace(/<\/?p[^>]*>/gi, "\n\n");
  cleaned = cleaned.replace(/<\/?div[^>]*>/gi, "\n");
  cleaned = cleaned.replace(/<hr[^>]*>/gi, "\n\n---\n\n");
  cleaned = cleaned.replace(/<br\s*\/?>/gi, "\n");

  // 9. Strip any leftover HTML tags
  cleaned = cleaned.replace(/<[^>]+>/g, "");

  // 10. Decode entities
  cleaned = decodeHtmlEntities(cleaned);

  // 11. Normalize excessive whitespace
  cleaned = cleaned
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();

  return cleaned;
}

/**
 * Deduplicates media files to avoid downloading smaller WordPress thumbnail variants
 * (e.g. image-300x300.webp) when the full-size or scaled original is available.
 *
 * @param {Array<{ url: string, type: string, [key: string]: any }>} mediaList
 * @returns {Array<{ url: string, type: string, [key: string]: any }>}
 */
export function deduplicateMediaVariants(mediaList) {
  const urls = new Set(mediaList.map((m) => m.url));
  const result = [];

  for (const item of mediaList) {
    const url = item.url;
    // Check if URL ends with -<width>x<height>.<ext>
    const thumbMatch = url.match(/^(.+)-(\d+)x(\d+)\.([a-zA-Z0-9]+)$/i);
    if (thumbMatch) {
      const [, base, , , ext] = thumbMatch;
      const originalUrl = `${base}.${ext}`;
      const scaledUrl = `${base}-scaled.${ext}`;
      if (urls.has(originalUrl) || urls.has(scaledUrl)) {
        // Discard thumbnail variant in favor of larger original/scaled
        continue;
      }
    }
    result.push(item);
  }

  return result;
}

/**
 * Extracts all downloadable media (PDFs, scheme files, full-res images) from a WordPress post.
 *
 * @param {object} post
 * @param {object[]} [attachedMedia]
 * @returns {Array<{ url: string, type: 'pdf'|'image'|'file', isFeatured?: boolean, title?: string }>}
 */
export function extractPostMedia(post, attachedMedia = []) {
  const filesMap = new Map();

  // 1. Process attached media from WordPress REST API (/media?parent=id)
  for (const m of attachedMedia) {
    const url = m.source_url;
    if (!url) continue;

    const isPdf = m.mime_type === "application/pdf" || url.toLowerCase().endsWith(".pdf");
    const isImage = m.media_type === "image" || /\.(jpe?g|png|webp|avif|gif)$/i.test(url);

    filesMap.set(url, {
      url,
      type: isPdf ? "pdf" : isImage ? "image" : "file",
      title: decodeHtmlEntities(m.title?.rendered || ""),
      width: m.media_details?.width,
      height: m.media_details?.height,
    });
  }

  // 2. Process featured media from embedded payload
  const featMedia = post._embedded?.["wp:featuredmedia"]?.[0];
  if (featMedia?.source_url) {
    const featUrl = featMedia.source_url;
    filesMap.set(featUrl, {
      url: featUrl,
      type: "image",
      title: decodeHtmlEntities(featMedia.title?.rendered || ""),
      isFeatured: true,
      width: featMedia.media_details?.width,
      height: featMedia.media_details?.height,
    });
  }

  // 3. Process content HTML (excluding related posts/widgets)
  const cleanHtml = (post.content?.rendered || "")
    .replace(/<div class="su-posts[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, "")
    .replace(/<div class="wp-block-query[^>]*>[\s\S]*?<\/ul>\s*<\/div>\s*<\/div>/gi, "")
    .replace(/<div class="wp-block-query[^>]*>[\s\S]*?<\/div>/gi, "");

  // Extract PDF links from content buttons/anchors
  const pdfHrefs = [...cleanHtml.matchAll(/href=["']([^"']+\.pdf)["']/gi)].map((m) => m[1]);
  for (const pdfUrl of pdfHrefs) {
    if (!filesMap.has(pdfUrl)) {
      filesMap.set(pdfUrl, {
        url: pdfUrl,
        type: "pdf",
      });
    }
  }

  // Extract images from <img> tags, selecting largest candidate from srcset when available
  const imgTags = [...cleanHtml.matchAll(/<img[^>]+>/gi)].map((m) => m[0]);
  for (const tag of imgTags) {
    let bestSrc = null;
    let maxW = 0;

    const srcsetMatch = tag.match(/srcset=["']([^"']+)["']/i);
    if (srcsetMatch) {
      const candidates = srcsetMatch[1].split(",").map((s) => s.trim());
      for (const cand of candidates) {
        const parts = cand.split(/\s+/);
        const candUrl = parts[0];
        const widthVal = parts[1] && parts[1].endsWith("w") ? parseInt(parts[1], 10) : 0;
        if (widthVal > maxW) {
          maxW = widthVal;
          bestSrc = candUrl;
        }
      }
    }

    if (!bestSrc) {
      const srcMatch = tag.match(/src=["']([^"']+)["']/i);
      if (srcMatch) bestSrc = srcMatch[1];
    }

    if (bestSrc && !filesMap.has(bestSrc)) {
      // Exclude logos and system icons
      if (!bestSrc.includes("logo_gachok") && !bestSrc.includes("s.w.org")) {
        filesMap.set(bestSrc, {
          url: bestSrc,
          type: "image",
        });
      }
    }
  }

  return deduplicateMediaVariants(Array.from(filesMap.values()));
}
