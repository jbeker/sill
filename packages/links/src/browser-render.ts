/**
 * Headless browser rendering via a self-hosted browserless instance — the
 * second tier of link scraping, for pages whose metadata is not present in the
 * raw HTML served to a plain fetch.
 *
 * Configured with BROWSER_RENDER_URL (e.g. http://browserless:3000) and an
 * optional BROWSER_RENDER_TOKEN. When BROWSER_RENDER_URL is unset, scraping
 * falls back to the fetch tier alone.
 */

import { SCRAPE_USER_AGENT } from "./scrape-user-agent.js";

export interface BrowserRenderOptions {
  url: string;
  timeout?: number;
}

export interface BrowserRenderResult {
  html: string;
  success: boolean;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function isBrowserRenderConfigured(): boolean {
  return Boolean(process.env.BROWSER_RENDER_URL);
}

function contentEndpoint(): string | null {
  const base = process.env.BROWSER_RENDER_URL;
  if (!base) return null;

  try {
    const endpoint = new URL("/content", base);
    const token = process.env.BROWSER_RENDER_TOKEN;
    if (token) {
      endpoint.searchParams.set("token", token);
    }
    return endpoint.toString();
  } catch (error) {
    console.error(
      `[SCRAPE] BROWSER_RENDER_URL is not a valid URL: ${base}`,
      error
    );
    return null;
  }
}

/**
 * Loads a page in the headless browser and returns its rendered HTML.
 * Stylesheets, images, fonts and media are rejected: none of them carry
 * metadata, and skipping them cuts page load time substantially.
 */
export async function renderPageContent(
  options: BrowserRenderOptions
): Promise<BrowserRenderResult> {
  const endpoint = contentEndpoint();
  if (!endpoint) {
    return {
      html: "",
      success: false,
      error: "BROWSER_RENDER_URL is not configured",
    };
  }

  const { url, timeout = DEFAULT_TIMEOUT_MS } = options;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Allow more time than the page load itself, so a slow page surfaces as
      // a browserless error with detail rather than an opaque abort here.
      signal: AbortSignal.timeout(timeout + 5_000),
      body: JSON.stringify({
        url,
        viewport: { width: 1280, height: 720 },
        // browserless maps this onto Network.setUserAgentOverride, and its
        // schema allows no other keys in this object.
        userAgent: { userAgent: SCRAPE_USER_AGENT },
        // Metadata is in <head>, so there is nothing to gain by waiting for
        // the network to settle. On heavy news sites networkidle2 routinely
        // burns the full timeout for identical output.
        gotoOptions: { waitUntil: "domcontentloaded", timeout },
        rejectResourceTypes: ["stylesheet", "image", "font", "media"],
        // Return whatever rendered before a navigation timeout; a partially
        // loaded page usually still has its <head>.
        bestAttempt: true,
      }),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return {
        html: "",
        success: false,
        error: `browser render returned ${response.status}: ${detail.slice(0, 200)}`,
      };
    }

    return {
      html: await response.text(),
      success: true,
    };
  } catch (error) {
    console.error("[SCRAPE] browser render error:", error);
    return {
      html: "",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}
