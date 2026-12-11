/**
 * Direct HTML fetching — the cheap first tier of link scraping.
 *
 * Most sites render Open Graph tags and JSON-LD server side, so a plain request
 * with browser-like headers is enough to get metadata. Pages that need
 * JavaScript, or that block non-browser clients, fall through to the headless
 * browser in `browser-render.ts`.
 */

import { SCRAPE_USER_AGENT } from "./scrape-user-agent.js";

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Metadata lives in <head>, so a truncated response is still useful. The cap
 * exists to stop a single oversized page from eating the worker's memory.
 */
const MAX_HTML_BYTES = 5 * 1024 * 1024;

export interface FetchHtmlOptions {
  timeout?: number;
  maxBytes?: number;
}

/**
 * Fetches a URL as HTML, returning null rather than throwing on any failure.
 * Follows redirects, caps response size, and skips non-HTML content types so
 * that PDFs and media files are not downloaded only to be discarded.
 */
export async function fetchHtml(
  url: string,
  options: FetchHtmlOptions = {}
): Promise<string | null> {
  const { timeout = DEFAULT_TIMEOUT_MS, maxBytes = MAX_HTML_BYTES } = options;

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
      headers: {
        "User-Agent": SCRAPE_USER_AGENT,
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Upgrade-Insecure-Requests": "1",
      },
    });

    if (!response.ok) {
      console.warn(`[SCRAPE] fetch of ${url} returned ${response.status}`);
      return null;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!isHtmlContentType(contentType)) {
      console.warn(`[SCRAPE] fetch of ${url} returned non-HTML ${contentType}`);
      return null;
    }

    return await readCappedText(response, contentType, maxBytes);
  } catch (error) {
    console.warn(`[SCRAPE] fetch of ${url} failed:`, error);
    return null;
  }
}

function isHtmlContentType(contentType: string): boolean {
  const type = contentType.split(";")[0].trim().toLowerCase();
  // An absent Content-Type is common enough on small sites to be worth trying.
  return (
    type === "" || type === "text/html" || type === "application/xhtml+xml"
  );
}

function charsetFromContentType(contentType: string): string {
  const match = /charset=([^;]+)/i.exec(contentType);
  if (!match) return "utf-8";
  return match[1].trim().replace(/^["']|["']$/g, "");
}

async function readCappedText(
  response: Response,
  contentType: string,
  maxBytes: number
): Promise<string | null> {
  if (!response.body) {
    return null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return decodeHtml(buffer, charsetFromContentType(contentType));
}

function decodeHtml(buffer: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    // Unknown or malformed charset label; UTF-8 is the safer guess.
    return new TextDecoder("utf-8").decode(buffer);
  }
}
