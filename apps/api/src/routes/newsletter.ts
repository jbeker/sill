import { Hono } from "hono";
import { sendScheduledDigests } from "@sill/links";

const newsletter = new Hono()
  // GET /api/newsletter/send - Trigger scheduled digests on demand.
  // The worker process runs this automatically every minute; this
  // endpoint is retained for manual testing and external schedulers.
  .get("/send", async (c) => {
    const authHeader = c.req.header("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const token = authHeader.split(" ")[1];
    if (token !== process.env.CRON_API_KEY) {
      return c.json({ error: "Forbidden" }, 403);
    }

    try {
      const hourParam = c.req.query("hour");
      const hour =
        hourParam !== undefined ? Number.parseInt(hourParam) : undefined;
      const result = await sendScheduledDigests(
        hour !== undefined && !Number.isNaN(hour) ? { hour } : {}
      );
      return c.json({ success: true, ...result });
    } catch (error) {
      console.error("Newsletter send error:", error);
      return c.json({ error: "Internal server error" }, 500);
    }
  });

export default newsletter;
