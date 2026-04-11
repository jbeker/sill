import { and, eq, gte } from "drizzle-orm";
import { uuidv7 } from "uuidv7-js";
import {
  db,
  digestItem,
  digestRssFeed,
  user,
  type MostRecentLinkPosts,
} from "@sill/schema";
import { isSubscribed } from "@sill/auth";
import { renderDigestRSS, sendDigestEmail } from "@sill/emails";
import { filterLinkOccurrences } from "./links.js";

const DIGEST_BASE_URL = "https://sill.social/digest";
const DIGEST_SUBJECT = "Your Sill Daily Digest";

const digestPreview = (linkPosts: MostRecentLinkPosts[]): string => {
  if (linkPosts.length === 0) {
    return "Sill is having trouble syncing with your Bluesky and/or Mastodon accounts";
  }
  const hosts = linkPosts
    .map((linkPost) => new URL(linkPost.link?.url || "").hostname)
    .slice(0, 3);
  return `Today's top links from ${hosts.join(", ")}`;
};

export type DigestSendResult = {
  sent: number;
  skipped: number;
  errors: number;
};

// In-memory dedupe so multiple loop iterations in the same hour don't
// re-send for a user we've already processed. Cleared whenever the
// current UTC hour key changes. A worker restart mid-hour falls back to
// the DB check below.
let cachedHourKey: string | null = null;
const processedThisHour = new Set<string>();

/**
 * Sends all scheduled digests whose scheduled_time hour matches the
 * current UTC hour (or the provided hour override). Dedupes per-user
 * within the same hour via an in-memory set plus a DB check against
 * existing digest_item rows.
 */
export async function sendScheduledDigests(
  { hour }: { hour?: number } = {}
): Promise<DigestSendResult> {
  const now = new Date();
  const currentHourUTC = hour ?? now.getUTCHours();
  const hourKey = now.toISOString().slice(0, 13); // "YYYY-MM-DDTHH"

  if (hourKey !== cachedHourKey) {
    processedThisHour.clear();
    cachedHourKey = hourKey;
  }

  const hourStart = new Date(now);
  hourStart.setUTCMinutes(0, 0, 0);

  const result: DigestSendResult = { sent: 0, skipped: 0, errors: 0 };

  const scheduledDigests = await db.query.digestSettings.findMany();

  for (const digest of scheduledDigests) {
    if (
      Number.parseInt(digest.scheduledTime.split(":")[0]) !== currentHourUTC
    ) {
      continue;
    }

    if (processedThisHour.has(digest.userId)) {
      result.skipped += 1;
      continue;
    }

    try {
      // DB-level dedupe fallback — catches worker restart mid-hour for
      // users who already received a digest this hour.
      const existingThisHour = await db.query.digestItem.findFirst({
        where: and(
          eq(digestItem.userId, digest.userId),
          gte(digestItem.pubDate, hourStart.toISOString())
        ),
        columns: { id: true },
      });
      if (existingThisHour) {
        processedThisHour.add(digest.userId);
        result.skipped += 1;
        continue;
      }

      const dbUser = await db.query.user.findFirst({
        where: eq(user.id, digest.userId),
        with: { subscriptions: true },
      });

      if (!dbUser) {
        console.error(
          `[Digests] Couldn't find user for digest ${digest.userId}`
        );
        processedThisHour.add(digest.userId);
        result.errors += 1;
        continue;
      }

      const subscribed = await isSubscribed(dbUser.id);
      if (subscribed === "free") {
        processedThisHour.add(digest.userId);
        result.skipped += 1;
        continue;
      }

      let links: MostRecentLinkPosts[] = [];
      try {
        links = await filterLinkOccurrences({
          userId: dbUser.id,
          hideReposts: digest.hideReposts,
          limit: digest.topAmount,
        });
      } catch (error) {
        console.error(`[Digests] Failed to fetch links for ${dbUser.id}:`, error);
        // Retry once — mirrors prior behavior in the HTTP cron handler.
        try {
          links = await filterLinkOccurrences({
            userId: dbUser.id,
            hideReposts: digest.hideReposts,
            limit: digest.topAmount,
          });
        } catch (retryError) {
          console.error(
            `[Digests] Second fetch failed for ${dbUser.id}:`,
            retryError
          );
        }
      }

      const digestId = uuidv7();
      const digestUrl = `${DIGEST_BASE_URL}/${dbUser.id}/${digestId}`;

      const digestItemValues: typeof digestItem.$inferInsert = {
        id: digestId,
        title: DIGEST_SUBJECT,
        json: links,
        description: digestPreview(links),
        pubDate: new Date().toISOString(),
        userId: dbUser.id,
      };

      if (digest.digestType === "email") {
        if (!dbUser.email) {
          console.log(
            `[Digests] Skipping email digest for user ${dbUser.id} - no email address`
          );
          processedThisHour.add(digest.userId);
          result.skipped += 1;
          continue;
        }

        const emailSubject =
          links.length === 0 ? "No links found" : DIGEST_SUBJECT;

        try {
          await sendDigestEmail({
            to: dbUser.email,
            subject: emailSubject,
            links,
            name: dbUser.name,
            digestUrl,
            layout: digest.layout,
            subscribed,
            freeTrialEnd: dbUser.freeTrialEnd
              ? new Date(dbUser.freeTrialEnd)
              : null,
          });
          console.log(`[Digests] Email sent to ${dbUser.email}: ${emailSubject}`);
        } catch (error) {
          console.error(
            `[Digests] Failed to send email to ${dbUser.email}:`,
            error
          );
          // Fall through to the digestItem insert only when there were
          // actual links to record — match prior behavior.
        }
      } else {
        const rssFeed = await db.query.digestRssFeed.findFirst({
          where: eq(digestRssFeed.userId, digest.userId),
        });
        digestItemValues.feedId = rssFeed?.id;

        try {
          digestItemValues.html = await renderDigestRSS({
            links,
            name: dbUser.name,
            digestUrl,
            subscribed,
          });
          console.log(
            `[Digests] RSS digest rendered for ${dbUser.email ?? dbUser.id}`
          );
        } catch (error) {
          console.error(
            `[Digests] Failed to render RSS for ${dbUser.email ?? dbUser.id}:`,
            error
          );
          digestItemValues.html = "<p>Error rendering digest content</p>";
        }
      }

      if (links.length === 0) {
        // Preserve prior semantics: don't store an empty digest item.
        // For email users this means they just got a "No links found"
        // mail with nothing to record; for RSS users no item is added.
        processedThisHour.add(digest.userId);
        result.skipped += 1;
        continue;
      }

      try {
        await db.insert(digestItem).values(digestItemValues);
        processedThisHour.add(digest.userId);
        result.sent += 1;
      } catch (error) {
        console.error(
          `[Digests] Failed to insert digest item for ${dbUser.email ?? dbUser.id}:`,
          error
        );
        // Intentionally do NOT add to processedThisHour — a retry on the
        // next loop iteration is desirable so the user still gets their
        // digest if the insert was transient.
        result.errors += 1;
      }
    } catch (error) {
      console.error(
        `[Digests] Unexpected error for digest ${digest.userId}:`,
        error
      );
      result.errors += 1;
    }
  }

  return result;
}
