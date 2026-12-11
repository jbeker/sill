import type { SuccessResult } from "open-graph-scraper-lite";
import { useEffect, useState } from "react";
import type { link } from "@sill/schema";

type LinkMetadata = Omit<typeof link.$inferSelect, "id" | "url" | "giftUrl">;

interface UseClientMetadataProps {
  url: string;
  metadata: SuccessResult["result"] | null;
}

interface UseClientMetadataReturn {
  clientMetadata: LinkMetadata | null;
  isLoading: boolean;
  error: string | null;
}

class FetchQueue {
  private queue: Array<() => Promise<void>> = [];
  private isProcessing = false;

  async add(fetchFn: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          await fetchFn();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      this.processQueue();
    });
  }

  private async processQueue() {
    if (this.isProcessing || this.queue.length === 0) {
      return;
    }

    this.isProcessing = true;

    while (this.queue.length > 0) {
      const fetchFn = this.queue.shift();
      if (fetchFn) {
        await fetchFn();
        await new Promise((resolve) => setTimeout(resolve, 333));
      }
    }

    this.isProcessing = false;
  }
}

const globalFetchQueue = new FetchQueue();

/**
 * Fills in metadata for links that were never scraped, by asking our own
 * server to fetch and parse the page. The scrape is persisted server side, so
 * the next viewer of the same link gets it from the database.
 */
export function useClientMetadata({
  url,
  metadata,
}: UseClientMetadataProps): UseClientMetadataReturn {
  const [clientMetadata, setClientMetadata] = useState<LinkMetadata | null>(
    null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (metadata || url.endsWith(".pdf")) {
      return;
    }

    let cancelled = false;

    const fetchClientMetadata = async () => {
      setIsLoading(true);
      setError(null);

      try {
        await globalFetchQueue.add(async () => {
          if (cancelled) return;

          const response = await fetch(
            `/api/link/scrape?url=${encodeURIComponent(url)}`
          );

          if (!response.ok) {
            setError(`Metadata request failed: ${response.status}`);
            return;
          }

          const result = (await response.json()) as {
            metadata: LinkMetadata | null;
            error: string | null;
          };

          if (cancelled) return;

          if (result.metadata?.title) {
            setClientMetadata(result.metadata);
          } else {
            setError(result.error || "Could not extract metadata");
          }
        });
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Unknown error");
        console.error("Client metadata fetch error:", err);
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };

    fetchClientMetadata();

    return () => {
      cancelled = true;
    };
  }, [url, metadata]);

  return {
    clientMetadata,
    isLoading,
    error,
  };
}
