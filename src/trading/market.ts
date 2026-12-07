/**
 * US equity market hours, for tokenized stocks: their underlying price moves
 * only while NYSE / Nasdaq are open (Mon–Fri 9:30–16:00 America/New_York,
 * holidays excepted). Outside those hours only the DEX price moves, so a new
 * buy may be far from the share price. New stock buys wait for the open, and
 * an open stock position can only be stopped out while the market is closed.
 *
 * Holidays and early closes are NYSE's published calendar for 2026–2027.
 * TRADING_MARKET_HOLIDAYS adds dates (YYYY-MM-DD, comma-separated). After the
 * listed years the calendar knows only weekends, and says so.
 */
import type { TokenRef } from "./trending";

/** NYSE full-day closures. */
export const NYSE_HOLIDAYS = new Set([
  // 2026
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  // 2027
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
/** NYSE early closes (13:00 ET). */
export const NYSE_EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);
export const CALENDAR_LAST_YEAR = 2027;

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });

/** The New York calendar date, weekday and minute of the day for an instant. */
export function nyParts(ms: number): { date: string; weekday: string; minute: number } {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, minute: Number(p.hour) * 60 + Number(p.minute) };
}

const extra = (env: Record<string, string | undefined>) =>
  new Set((env.TRADING_MARKET_HOLIDAYS ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)));

/** A New York date the market trades on. */
export function isTradingDay(date: string, env: Record<string, string | undefined> = process.env): boolean {
  const wd = new Date(`${date}T12:00:00Z`).getUTCDay();
  return wd !== 0 && wd !== 6 && !NYSE_HOLIDAYS.has(date) && !extra(env).has(date);
}

export interface MarketState {
  open: boolean;
  /** Why it is closed, or the session it is in. */
  reason: string;
  nyDate: string;
}

export function usMarket(ms: number = Date.now(), env: Record<string, string | undefined> = process.env): MarketState {
  const { date, minute } = nyParts(ms);
  const year = Number(date.slice(0, 4));
  const unknown = year > CALENDAR_LAST_YEAR ? ` (holiday calendar ends ${CALENDAR_LAST_YEAR}: weekends only)` : "";
  if (!isTradingDay(date, env)) {
    const wd = new Date(`${date}T12:00:00Z`).getUTCDay();
    return { open: false, reason: (wd === 0 || wd === 6 ? "weekend" : "US market holiday") + unknown, nyDate: date };
  }
  const close = NYSE_EARLY_CLOSE.has(date) ? 13 * 60 : 16 * 60;
  if (minute < 9 * 60 + 30) return { open: false, reason: `before the 9:30 ET open${unknown}`, nyDate: date };
  if (minute >= close) return { open: false, reason: `after the ${close === 13 * 60 ? "13:00 ET early" : "16:00 ET"} close${unknown}`, nyDate: date };
  return { open: true, reason: `US market open (closes ${close === 13 * 60 ? "13:00" : "16:00"} ET)${unknown}`, nyDate: date };
}

/** Trading days after the day of `fromMs` up to and including the day of `toMs` (New York dates). */
export function tradingDaysBetween(fromMs: number, toMs: number, env: Record<string, string | undefined> = process.env): number {
  const from = nyParts(fromMs).date;
  const to = nyParts(toMs).date;
  let n = 0;
  const d = new Date(`${from}T12:00:00Z`);
  for (let i = 0; i < 400; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const s = d.toISOString().slice(0, 10);
    if (s > to) break;
    if (isTradingDay(s, env)) n++;
  }
  return n;
}

/**
 * Coinbase Tokenized Stocks on Base: the listed base.org/stocks tokens, any
 * token CoinGecko files as a "…-tokenized-stock", or the issuer's address
 * pattern (0xb2 followed by eighteen zero bytes' worth of zeros).
 */
export function isTokenizedStock(t: Pick<TokenRef, "address"> & { coingeckoId?: string | null; name?: string | null }, listed: Array<{ address: string }> = []): boolean {
  const a = t.address.toLowerCase();
  return listed.some((x) => x.address.toLowerCase() === a) || /tokenized-stock/i.test(t.coingeckoId ?? "") || /^0xb2000000000000000000/.test(a);
}
