/**
 * The agent's scheduled purchases, stopped on 2026-12-28 to save their cost:
 * the 06:00 JST daily run (our own APIs, osd, and the external endpoints Seller
 * Probe judged as described), the weekly external probe, and the weekly
 * catalyst / EDINET sweeps with their autopilots.
 *
 * SCHEDULED_BUYS=true starts them again. Not covered: the data Autonomous
 * Trading buys for its decisions (src/trading), and the one-shot commands
 * (--run-now, npm run spbuy, …), which a person runs on purpose.
 *
 * While stopped, the page keeps their last results on show.
 */

/** The first daily run that was not made: 2026-12-28 06:00 JST. */
export const STOPPED_AT = "2026-12-27T21:00:00.000Z";

export const scheduledBuysOn = (env: Record<string, string | undefined> = process.env): boolean => env.SCHEDULED_BUYS === "true";

/** What the page says: null while they run, else the JST day they stopped. */
export const scheduledBuysStopped = (env: Record<string, string | undefined> = process.env): { since: string; at: string } | null =>
  scheduledBuysOn(env) ? null : { since: new Date(Date.parse(STOPPED_AT) + 9 * 3_600_000).toISOString().slice(0, 10), at: STOPPED_AT };
