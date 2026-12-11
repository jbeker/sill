import ogs, { type SuccessResult } from "open-graph-scraper-lite";
import { z } from "zod";
import { db, link, linkPostDenormalized } from "@sill/schema";
import { and, count, eq, gte, ilike, not, sql } from "drizzle-orm";
import {
  isBrowserRenderConfigured,
  renderPageContent,
} from "./browser-render.js";
import { fetchHtml } from "./fetch-html.js";

const NewsArticleSchema = z.object({
  "@type": z.union([z.literal("NewsArticle"), z.literal("Article")]),
  author: z
    .union([
      z.object({ name: z.string() }),
      z.array(z.object({ name: z.string() })),
      z.array(z.object({ mainEntity: z.object({ name: z.string() }) })),
      // Graph-style @id references
      z.array(z.object({ "@id": z.string() })),
    ])
    .optional(),
  datePublished: z.string().optional(),
  headline: z.string().optional(),
  articleBody: z.string().optional(),
  articleSection: z.union([z.array(z.string()), z.string().optional()]),
  backstory: z.string().optional(),
  wordCount: z.number().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  url: z.string().optional(),
  image: z
    .union([
      z.string(),
      z.object({ url: z.string() }),
      z.array(z.union([z.string(), z.object({ url: z.string() })])),
    ])
    .optional(),
  keywords: z.union([z.string(), z.array(z.string()).optional()]),
  publisher: z
    .union([
      z.object({ name: z.string() }),
      // Graph-style @id reference
      z.object({ "@id": z.string() }),
    ])
    .optional(),
});

// Type for entities in @graph that may be referenced by @id
type GraphEntity = { "@id"?: string; "@type"?: string; name?: string };

const VideoObjectSchema = z.object({
  "@type": z.literal("VideoObject"),
  description: z.string().optional(),
  duration: z.string().optional(),
  embedUrl: z.string().url().optional(),
  name: z.string().optional(),
  uploadDate: z.string().optional(),
  genre: z.string().optional(),
  author: z.string().optional(),
});

type ParsedNewsArticle = z.SafeParseReturnType<
  unknown,
  z.infer<typeof NewsArticleSchema>
>;
type ParsedVideoObject = z.SafeParseReturnType<
  unknown,
  z.infer<typeof VideoObjectSchema>
>;

function parseNewsArticleAuthors(
  parsedNewsArticle: ParsedNewsArticle | null,
  graphEntities: Map<string, GraphEntity>
): string[] | null {
  if (!parsedNewsArticle?.success) return null;

  if (Array.isArray(parsedNewsArticle.data.author)) {
    const authors = parsedNewsArticle.data.author
      .map((author) => {
        if ("name" in author) {
          return author.name;
        }
        if ("mainEntity" in author) {
          return author.mainEntity.name;
        }
        // Handle @id reference - resolve from graph
        if ("@id" in author) {
          const resolved = graphEntities.get(author["@id"]);
          if (resolved?.name) {
            return resolved.name;
          }
        }
        return null;
      })
      .filter((name): name is string => name !== null);
    return authors.length > 0 ? authors : null;
  }

  return parsedNewsArticle.data.author?.name
    ? [parsedNewsArticle.data.author.name]
    : null;
}

function parseVideoObjectAuthors(
  parsedVideoObject: ParsedVideoObject | null
): string[] | null {
  return parsedVideoObject?.success && parsedVideoObject.data.author
    ? [parsedVideoObject.data.author]
    : null;
}

function getAuthors(
  isYouTubeUrl: boolean,
  parsedNewsArticle: ParsedNewsArticle | null,
  parsedVideoObject: ParsedVideoObject | null,
  graphEntities: Map<string, GraphEntity>
): string[] | null {
  if (isYouTubeUrl) {
    const videoAuthors = parseVideoObjectAuthors(parsedVideoObject);
    if (videoAuthors) return videoAuthors;
  }
  return parseNewsArticleAuthors(parsedNewsArticle, graphEntities);
}

function getPublishedDate(
  isYouTubeUrl: boolean,
  parsedNewsArticle: ParsedNewsArticle | null,
  parsedVideoObject: ParsedVideoObject | null,
  result: SuccessResult["result"]
): string | null {
  if (
    isYouTubeUrl &&
    parsedVideoObject?.success &&
    parsedVideoObject.data.uploadDate
  ) {
    return parsedVideoObject.data.uploadDate;
  }

  return (
    parsedNewsArticle?.data?.datePublished ||
    result.articlePublishedTime ||
    result.articlePublishedDate ||
    null
  );
}

function getTopics(
  isYouTubeUrl: boolean,
  parsedNewsArticle: ParsedNewsArticle | null,
  parsedVideoObject: ParsedVideoObject | null,
  result: SuccessResult["result"]
): string[] {
  // For YouTube videos, prioritize VideoObject genre
  if (
    isYouTubeUrl &&
    parsedVideoObject?.success &&
    parsedVideoObject.data.genre
  ) {
    return [parsedVideoObject.data.genre];
  }

  const keywords = parsedNewsArticle?.data?.keywords;
  if (Array.isArray(keywords)) {
    return keywords;
  }
  if (typeof keywords === "string") {
    return keywords.split(",").map((k) => k.trim());
  }
  return result.articleSection ? [result.articleSection] : [];
}

export async function extractHtmlMetadata(
  html: string
): Promise<null | Omit<typeof link.$inferSelect, "id" | "url" | "giftUrl">> {
  let metadata: Awaited<ReturnType<typeof ogs>>;
  try {
    metadata = await ogs({
      html,
    });
  } catch (error) {
    console.error("[METADATA] Failed to parse HTML metadata:", error);
    return null;
  }

  if (metadata.error) {
    console.error("ERROR", metadata.result);
    return null;
  }

  if (!metadata.result.ogUrl) {
    return null;
  }

  const result = metadata.result;

  // Recursively search for NewsArticle in potentially nested JSON-LD structure
  const findNewsArticle = (items: unknown[]): unknown => {
    for (const item of items) {
      if (Array.isArray(item)) {
        const found = findNewsArticle(item);
        if (found) return found;
      } else if (typeof item === "object" && item !== null) {
        // Check if this item has a @graph property
        if ("@graph" in item && Array.isArray(item["@graph"])) {
          const found = findNewsArticle(item["@graph"]);
          if (found) return found;
        }
        // Check if this item is a NewsArticle or Article
        if (
          "@type" in item &&
          (item["@type"] === "NewsArticle" || item["@type"] === "Article")
        ) {
          return item;
        }
      }
    }
    return null;
  };

  // Recursively search for VideoObject in potentially nested JSON-LD structure
  const findVideoObject = (items: unknown[]): unknown => {
    for (const item of items) {
      if (Array.isArray(item)) {
        const found = findVideoObject(item);
        if (found) return found;
      } else if (typeof item === "object" && item !== null) {
        // Check if this item has a @graph property
        if ("@graph" in item && Array.isArray(item["@graph"])) {
          const found = findVideoObject(item["@graph"]);
          if (found) return found;
        }
        // Check if this item is a VideoObject
        if ("@type" in item && item["@type"] === "VideoObject") {
          return item;
        }
      }
    }
    return null;
  };

  // Build a map of @id -> entity for resolving graph references
  const buildGraphEntities = (items: unknown[]): Map<string, GraphEntity> => {
    const entities = new Map<string, GraphEntity>();
    for (const item of items) {
      if (Array.isArray(item)) {
        for (const [key, value] of buildGraphEntities(item)) {
          entities.set(key, value);
        }
      } else if (typeof item === "object" && item !== null) {
        if ("@graph" in item && Array.isArray(item["@graph"])) {
          for (const [key, value] of buildGraphEntities(item["@graph"])) {
            entities.set(key, value);
          }
        }
        // Add any entity with an @id to the map
        if ("@id" in item && typeof item["@id"] === "string") {
          entities.set(item["@id"], item as GraphEntity);
        }
      }
    }
    return entities;
  };

  const graphEntities = result.jsonLD
    ? buildGraphEntities(result.jsonLD)
    : new Map<string, GraphEntity>();

  const newsArticleJsonLd = result.jsonLD
    ? findNewsArticle(result.jsonLD)
    : null;

  const parsedNewsArticle = newsArticleJsonLd
    ? NewsArticleSchema.safeParse(newsArticleJsonLd)
    : null;

  // Check if this is a YouTube URL and parse VideoObject JSON-LD
  const isYouTubeUrl = Boolean(result.ogUrl?.includes("youtube.com"));
  const videoObjectJsonLd =
    isYouTubeUrl && result.jsonLD ? findVideoObject(result.jsonLD) : null;

  const parsedVideoObject = videoObjectJsonLd
    ? VideoObjectSchema.safeParse(videoObjectJsonLd)
    : null;

  if (isYouTubeUrl && parsedVideoObject?.error) {
    console.log("video parsing failed", parsedVideoObject?.error);
  }

  const finalAuthors = getAuthors(
    isYouTubeUrl,
    parsedNewsArticle,
    parsedVideoObject,
    graphEntities
  );
  const foundDate = getPublishedDate(
    isYouTubeUrl,
    parsedNewsArticle,
    parsedVideoObject,
    result
  );
  const articleTags = getTopics(
    isYouTubeUrl,
    parsedNewsArticle,
    parsedVideoObject,
    result
  );

  // Resolve publisher name - either inline or via @id reference
  let siteName: string | null = null;
  const publisher = parsedNewsArticle?.data?.publisher;
  if (publisher) {
    if ("name" in publisher) {
      siteName = publisher.name;
    } else if ("@id" in publisher) {
      const resolved = graphEntities.get(publisher["@id"]);
      if (resolved?.name) {
        siteName = resolved.name;
      }
    }
  }
  if (!siteName) {
    siteName = result.ogSiteName || null;
  }

  return {
    title: result.ogTitle || result.twitterTitle || "",
    description: result.ogDescription || result.twitterDescription || null,
    imageUrl: (Array.isArray(result.ogImage) && result.ogImage[0].url) || null,
    metadata: result,
    scraped: true,
    authors: finalAuthors,
    publishedDate: foundDate || null,
    topics: articleTags,
    siteName,
  };
}

/**
 * Updates link metadata in the database, preserving existing non-null values
 * when the new value is null or empty.
 */
async function updateLinkMetadata(
  url: string,
  metadata: Omit<typeof link.$inferSelect, "id" | "url" | "giftUrl">
): Promise<void> {
  // Build update object conditionally to preserve existing non-null values
  const updateData: Record<string, unknown> = {
    scraped: true,
    metadata: metadata.metadata,
  };

  if (metadata.title && metadata.title !== "") {
    updateData.title = metadata.title;
  }
  if (metadata.description !== null) {
    updateData.description = metadata.description;
  }
  if (metadata.imageUrl !== null) {
    updateData.imageUrl = metadata.imageUrl;
  }
  if (metadata.authors && metadata.authors.length > 0) {
    updateData.authors = metadata.authors;
  }
  if (metadata.publishedDate !== null) {
    updateData.publishedDate = metadata.publishedDate;
  }
  if (metadata.topics && metadata.topics.length > 0) {
    updateData.topics = metadata.topics;
  }
  if (metadata.siteName !== null) {
    updateData.siteName = metadata.siteName;
  }

  await db.update(link).set(updateData).where(eq(link.url, url));
}

/**
 * Which scraping tier produced a link's metadata, or "none" when none did.
 */
export type ScrapeTier = "fetch" | "browser" | "none";

export type LinkMetadata = Omit<
  typeof link.$inferSelect,
  "id" | "url" | "giftUrl"
>;

export interface ScrapeResult {
  tier: ScrapeTier;
  metadata: LinkMetadata | null;
}

export interface ProcessUrlOptions {
  /**
   * Whether to fall back to the headless browser. Background scraping sets
   * this; interactive requests leave it off so that a page full of links
   * cannot occupy every browser slot.
   */
  allowBrowser?: boolean;
}

/**
 * Scrapes a URL's metadata, cheapest tier first.
 *
 * A plain fetch handles the majority of sites, since Open Graph tags are
 * usually server rendered. Only when that yields nothing usable — a
 * JavaScript-rendered page, or a bot wall — does the URL go to the headless
 * browser, which is slower and has limited concurrency.
 */
async function scrapeUrlMetadata(
  url: string,
  allowBrowser: boolean
): Promise<ScrapeResult> {
  const html = await fetchHtml(url);
  if (html) {
    const metadata = await extractHtmlMetadata(html);
    if (metadata) {
      return { tier: "fetch", metadata };
    }
  }

  if (!allowBrowser || !isBrowserRenderConfigured()) {
    return { tier: "none", metadata: null };
  }

  const rendered = await renderPageContent({ url });
  if (!rendered.success) {
    console.warn(`[SCRAPE] browser render failed for ${url}:`, rendered.error);
    return { tier: "none", metadata: null };
  }

  const metadata = await extractHtmlMetadata(rendered.html);
  return metadata ? { tier: "browser", metadata } : { tier: "none", metadata: null };
}

/**
 * Scrapes a URL and persists whatever metadata was found to the link record.
 *
 * Marks the link scraped either way, so a URL that cannot be read is not
 * retried on every idle pass.
 */
export async function processUrl(
  url: string,
  options: ProcessUrlOptions = {}
): Promise<ScrapeResult> {
  const { allowBrowser = true } = options;
  const result = await scrapeUrlMetadata(url, allowBrowser);

  if (result.metadata) {
    await updateLinkMetadata(url, result.metadata);
    console.log(`[SCRAPE] updated metadata via ${result.tier} tier for ${url}`);
    return result;
  }

  await db.update(link).set({ scraped: true }).where(eq(link.url, url));
  console.log(`[SCRAPE] no metadata found for ${url}`);
  return result;
}

/**
 * Finds URLs with high activity in the last 24 hours that haven't been scraped yet.
 * Returns links that have been shared at least `threshold` times and excludes PDFs.
 * @param threshold - Minimum number of shares required (default: 5, can be overridden via SCRAPE_SHARE_THRESHOLD env var)
 * @returns Array of unique URLs that meet the criteria
 */
export async function getHighActivityUrls(
  threshold?: number
): Promise<string[]> {
  const shareThreshold =
    threshold ??
    (process.env.SCRAPE_SHARE_THRESHOLD
      ? Number.parseInt(process.env.SCRAPE_SHARE_THRESHOLD)
      : 5);

  const linkPostCounts = await db
    .select({
      linkUrl: linkPostDenormalized.linkUrl,
      postCount: count(linkPostDenormalized.id).as("postCount"),
    })
    .from(linkPostDenormalized)
    .innerJoin(link, eq(linkPostDenormalized.linkUrl, link.url))
    .where(
      and(
        gte(linkPostDenormalized.postDate, sql`NOW() - INTERVAL '1 day'`),
        eq(link.scraped, false),
        not(ilike(link.url, "%.pdf"))
      )
    )
    .groupBy(linkPostDenormalized.linkUrl)
    .having(sql`COUNT(${linkPostDenormalized.id}) >= ${shareThreshold}`);

  return [...new Set(linkPostCounts.map((lpc) => lpc.linkUrl))];
}
