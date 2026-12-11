import { data } from "react-router";
import { z } from "zod";
import { apiScrapeLinkMetadata } from "~/utils/api-client.server";
import { requireUserFromContext } from "~/utils/context.server";
import type { Route } from "./+types/link.scrape";

const ScrapeLinkSchema = z.object({
	url: z.string().url(),
});

/**
 * Fetches metadata for a link that has none stored yet. The fetch happens on
 * our own server, so no third-party proxy sees which links a user is reading.
 */
export const loader = async ({ request, context }: Route.LoaderArgs) => {
	await requireUserFromContext(context);

	const url = new URL(request.url);
	const parsed = ScrapeLinkSchema.safeParse({
		url: url.searchParams.get("url"),
	});

	if (!parsed.success) {
		return data({ metadata: null, error: "Invalid url" }, { status: 400 });
	}

	try {
		const metadata = await apiScrapeLinkMetadata(request, parsed.data.url);
		return data({ metadata, error: null });
	} catch (error) {
		console.error("Scrape link metadata error:", error);
		return data(
			{ metadata: null, error: "Failed to scrape link metadata" },
			{ status: 500 },
		);
	}
};
