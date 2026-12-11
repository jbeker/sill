import { asc, eq, sql } from "drizzle-orm";
import {
	db,
	accountUpdateQueue,
	networkTopTenView,
	user,
	type bookmark,
	type notificationGroup,
} from "@sill/schema";
import {
	type ProcessedResult,
	insertNewLinks,
	dequeueJobs,
	enqueueJob,
	processUrl,
	type ScrapeTier,
	updateBookmarkPosts,
	processJob,
	processNotificationGroup,
	getHighActivityUrls,
	clearUrlExpansionCache,
	flushCacheReport,
	sendScheduledDigests,
} from "@sill/links";

// Constants
const MAX_ERRORS_PER_BATCH = 10;
const JOB_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes
// Scraping runs against our own fetch path and headless browser, so the limit
// is local capacity rather than a third-party quota. Keep it at or below the
// browser's concurrency so the slow tier does not queue up behind itself.
const SCRAPE_CONCURRENCY = (() => {
	const configured = Number.parseInt(process.env.SCRAPE_CONCURRENCY ?? "");
	return Number.isFinite(configured) && configured > 0 ? configured : 4;
})();
const QUEUE_POLL_INTERVAL_MS = 10 * 1000; // 10 seconds between batches
const SLOW_QUEUE_DELAY_MS = 120 * 1000; // 2 minute delay when few users
const DIGEST_CHECK_INTERVAL_MS = 60 * 1000; // 1 minute between digest dispatch checks

type JobResult =
	| { status: "success"; duration: number }
	| { status: "error"; error: unknown; duration: number };

// Graceful shutdown support
let isShuttingDown = false;

// Track the last time we dispatched scheduled digests so we don't run
// the check on every 10-second poll of the main queue loop.
let lastDigestCheck = 0;

/**
 * Dispatches any scheduled digests whose time matches the current UTC
 * hour. Runs at most once every DIGEST_CHECK_INTERVAL_MS. The sender
 * itself dedupes per-user within the hour, so this is safe to invoke
 * more often than strictly required.
 */
async function dispatchScheduledDigests(): Promise<void> {
	const now = Date.now();
	if (now - lastDigestCheck < DIGEST_CHECK_INTERVAL_MS) return;
	lastDigestCheck = now;
	try {
		const result = await sendScheduledDigests();
		if (result.sent > 0 || result.errors > 0) {
			console.log(
				`[Digests] sent=${result.sent}, skipped=${result.skipped}, errors=${result.errors}`,
			);
		}
	} catch (error) {
		console.error("[Digests] Error running scheduled digests:", error);
	}
}

process.on("SIGTERM", () => {
	console.log("[Queue] Received SIGTERM, shutting down gracefully...");
	isShuttingDown = true;
});

process.on("SIGINT", () => {
	console.log("[Queue] Received SIGINT, shutting down gracefully...");
	isShuttingDown = true;
});

/**
 * Processes a single job with timeout protection
 */
async function processJobWithTimeout(
	job: typeof accountUpdateQueue.$inferSelect,
	allLinks: ProcessedResult[],
	notificationGroups: (typeof notificationGroup.$inferSelect)[],
	bookmarks: (typeof bookmark.$inferSelect)[],
): Promise<JobResult> {
	const jobStart = Date.now();
	let timeoutId: NodeJS.Timeout | undefined;

	try {
		const timeoutPromise = new Promise<never>((_, reject) => {
			timeoutId = setTimeout(() => {
				reject(new Error("Job timed out after 3 minutes"));
			}, JOB_TIMEOUT_MS);
		});

		const result = await Promise.race([timeoutPromise, processJob(job)]);

		// Only push results if we got here (didn't timeout)
		allLinks.push(...result.links);
		notificationGroups.push(...result.notificationGroups);
		bookmarks.push(...result.bookmarks);

		return { status: "success", duration: Date.now() - jobStart };
	} catch (error) {
		console.error(
			`[Queue] Error processing job ${job.id} for user ${job.userId}:`,
			error,
		);

		await db
			.update(accountUpdateQueue)
			.set({
				status: "failed",
				error: String(error),
				retries: sql`${accountUpdateQueue.retries} + 1`,
			})
			.where(eq(accountUpdateQueue.id, job.id));

		return { status: "error", error, duration: Date.now() - jobStart };
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
	}
}

/**
 * Processes a batch of jobs
 */
async function processBatch(
	jobs: (typeof accountUpdateQueue.$inferSelect)[],
): Promise<void> {
	console.log(`[Queue] Processing batch of ${jobs.length} jobs`);
	const batchStart = Date.now();

	const allLinks: ProcessedResult[] = [];
	const notificationGroups: (typeof notificationGroup.$inferSelect)[] = [];
	const bookmarks: (typeof bookmark.$inferSelect)[] = [];

	// Process all jobs in parallel
	const results = await Promise.all(
		jobs.map((job) =>
			processJobWithTimeout(job, allLinks, notificationGroups, bookmarks),
		),
	);

	// Insert all new links
	await insertNewLinks(allLinks);

	// Process notifications sequentially
	for (const group of notificationGroups) {
		try {
			await processNotificationGroup(group);
		} catch (error) {
			console.error("[Queue] Error processing notification group:", error);
		}
	}

	// Update bookmarks sequentially
	for (const bookmark of bookmarks) {
		try {
			await updateBookmarkPosts(bookmark);
		} catch (error) {
			console.error("[Queue] Error updating bookmark:", error);
		}
	}

	clearUrlExpansionCache();

	// Log batch results
	const errorCount = results.filter((r) => r.status === "error").length;
	const successCount = results.filter((r) => r.status === "success").length;
	const batchDuration = Date.now() - batchStart;

	const cacheReport = flushCacheReport();
	const cacheHits = cacheReport.filter((r) => r.hits > 0).map((r) => r.handle);
	const cacheMisses = cacheReport
		.filter((r) => r.misses > 0)
		.map((r) => r.handle);
	const cacheErrors = cacheReport
		.filter((r) => r.errors > 0)
		.map((r) => r.handle);
	console.log(
		`[Queue] Batch complete: ${successCount} success, ${errorCount} errors, ${batchDuration}ms`,
	);
	console.log(
		`[Queue] Agent cache — ${cacheHits.length} hits, ${cacheMisses.length} misses, ${cacheErrors.length} errors: hits=[${cacheHits.join(", ")}], misses=[${cacheMisses.join(", ")}], errors=[${cacheErrors.join(", ")}]`,
	);

	// Exit if too many errors
	if (errorCount >= MAX_ERRORS_PER_BATCH) {
		console.error(
			`[Queue] Too many errors (${errorCount}/${MAX_ERRORS_PER_BATCH}), restarting process...`,
		);
		process.exit(1);
	}
}

/**
 * Scrapes URLs through a fixed pool of workers, tallying which tier each one
 * came from. A failure on one URL never stops the batch.
 */
async function scrapeUrls(urls: string[]): Promise<Record<ScrapeTier, number>> {
	const tiers: Record<ScrapeTier, number> = { fetch: 0, browser: 0, none: 0 };
	const pending = [...urls];

	const workers = Array.from(
		{ length: Math.max(1, Math.min(SCRAPE_CONCURRENCY, pending.length)) },
		async () => {
			let url = pending.shift();
			while (url !== undefined) {
				try {
					const { tier } = await processUrl(url);
					tiers[tier] += 1;
				} catch (error) {
					console.error(`[SCRAPE] Failed to process ${url}:`, error);
					tiers.none += 1;
				}
				url = pending.shift();
			}
		},
	);

	await Promise.all(workers);
	return tiers;
}

/**
 * Handles idle queue state
 */
async function handleIdleQueue(batchSize: number): Promise<void> {
	// Refresh materialized view
	await db.refreshMaterializedView(networkTopTenView);

	// Scrape high-activity URLs with a bounded worker pool
	const highActivityUrls = await getHighActivityUrls();
	if (highActivityUrls.length > 0) {
		console.log(
			`[SCRAPE] scraping ${highActivityUrls.length} urls at concurrency ${SCRAPE_CONCURRENCY}`,
		);
		const start = Date.now();
		const tiers = await scrapeUrls(highActivityUrls);

		console.log(
			`[SCRAPE] batch complete in ${Date.now() - start}ms — ${tiers.fetch} via fetch, ${tiers.browser} via browser, ${tiers.none} failed`,
		);
	}

	const usersWithAccounts = await db.query.user.findMany({
		with: {
			blueskyAccounts: true,
			mastodonAccounts: true,
		},
		orderBy: asc(user.createdAt),
	});

	const users = usersWithAccounts.filter(
		(u) =>
			u.blueskyAccounts.some((a) => a.mostRecentPostDate !== null) ||
			u.mastodonAccounts.some((a) => a.mostRecentPostId !== null),
	);

	// Delete completed jobs
	await db
		.delete(accountUpdateQueue)
		.where(eq(accountUpdateQueue.status, "completed"));

	// Enqueue users in parallel
	await Promise.all(users.map((u) => enqueueJob(u.id)));
	console.log(`[Queue] No jobs found, enqueued ${users.length} users`);

	// Slow down if few users
	if (users.length < batchSize) {
		await new Promise((resolve) => setTimeout(resolve, SLOW_QUEUE_DELAY_MS));
	}
}

/**
 * Main queue processing loop
 */
async function processQueue() {
	const BATCH_SIZE = Number.parseInt(process.env.UPDATE_BATCH_SIZE || "100");

	console.log(`[Queue] Starting with batch size ${BATCH_SIZE}`);

	while (!isShuttingDown) {
		try {
			await dispatchScheduledDigests();

			const jobs = await dequeueJobs(BATCH_SIZE);

			if (jobs.length > 0) {
				await processBatch(jobs);
			} else {
				await handleIdleQueue(BATCH_SIZE);
			}

			// Wait before next poll
			await new Promise((resolve) =>
				setTimeout(resolve, QUEUE_POLL_INTERVAL_MS),
			);
		} catch (error) {
			console.error("[Queue] Unexpected error in main loop:", error);
			// Continue processing despite errors in individual iterations
		}
	}

	console.log("[Queue] Shutdown complete");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	processQueue().catch((error) => {
		console.error("[Queue] Fatal error:", error);
		process.exit(1);
	});
}
