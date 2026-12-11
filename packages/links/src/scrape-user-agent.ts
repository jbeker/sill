/**
 * User agent used by both scraping tiers.
 *
 * Headless Chromium advertises itself as "HeadlessChrome/<version>" by
 * default, which several large publishers treat as a bot signal and answer
 * with a challenge page instead of the article. Presenting a normal desktop
 * Chrome string gets real HTML back from those sites.
 */
export const SCRAPE_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
