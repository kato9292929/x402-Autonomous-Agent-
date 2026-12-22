/**
 * EDINET402 (osd.x402jp.com, our own seller; a trusted seller in
 * config/trusted-sellers.json): the SEC filings of the US company behind a
 * stock token, bought over x402 for each tokenized-stock candidate, so Claude
 * has more than a day's price move when it judges "+5% within 5 trading days".
 *
 *   GET /api/solana-stocks/{ticker}?view=full   $0.005  tender offers, 13D/13G holders,
 *       8-K items with acceptance time, XBRL financials. By ticker, token symbol or mint
 *       (xStocks: SPYx; Base's Coinbase tokens: the ticker without the trailing c, MSFTc → MSFT).
 *       404 when no token has it or nothing was filed: free, given to Claude as "no filings".
 *   GET /api/solana-stocks/signals?date=YYYY-MM-DD   $0.01  filings published while the US
 *       market was closed on that New York date that meet the rules (new 13D, 13D/A up 2+
 *       points, tender offers, 8-K key items), each with its token symbols. A date with none is
 *       free (200). Bought once a date, for the dates since the last trading day's open.
 *
 * Paid from the Solana wallet (EDINET402 takes Solana USDC, not Base), also for
 * Base's candidates. The payee is our own address: the purchase goes through
 * only because the seller is on the allowlist with `own: true`.
 */
import { trustedSeller, trustedTarget } from "./trusted";
import { isTradingDay, nyParts } from "./market";
import { SOLANA_MAINNET } from "../probe/svm-client";
import type { Target } from "../spbuy/select";

export const EDINET_HOST = "osd.x402jp.com";
const BASE_URL = `https://${EDINET_HOST}`;

/** The ticker EDINET402 is asked for: Base's Coinbase tokens drop the trailing c; xStocks keep their symbol. */
export function edinetTicker(symbol: string | null, chain: "base" | "solana"): string | null {
  if (!symbol) return null;
  const s = symbol.trim();
  if (chain === "base") return /^[A-Z0-9.]{1,10}c$/.test(s) ? s.slice(0, -1) : null;
  return /^[A-Za-z0-9.]{1,12}$/.test(s) ? s : null;
}

/** The xStock symbol a ticker's filings are listed under in signals (MSFT → MSFTx; SPYx stays). */
const xSymbol = (ticker: string) => (/x$/.test(ticker) ? ticker : `${ticker}x`);
const bareTicker = (ticker: string) => ticker.replace(/x$/, "");

export const edinetUrls = {
  company: (ticker: string) => `${BASE_URL}/api/solana-stocks/${encodeURIComponent(ticker)}?view=full`,
  signals: (date: string) => `${BASE_URL}/api/solana-stocks/signals?date=${date}`,
};

export function edinetTarget(kind: "company" | "signals", arg: string): Target | null {
  const seller = trustedSeller(EDINET_HOST);
  if (!seller) return null;
  return trustedTarget(seller, {
    key: kind,
    method: "GET",
    url: kind === "company" ? edinetUrls.company(arg) : edinetUrls.signals(arg),
    network: SOLANA_MAINNET,
    priceUsd: kind === "company" ? 0.005 : 0.01,
  });
}

/**
 * The unpaid request first: EDINET402 answers 404 (nothing for this ticker) and,
 * for signals, 200 (a date with none) without charging. Only a 402 is bought.
 */
export async function edinetFree(url: string, fetchImpl: typeof fetch = fetch): Promise<{ status: number; json: unknown | null }> {
  try {
    const r = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(20_000) });
    const text = await r.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: r.status, json };
  } catch {
    return { status: 0, json: null };
  }
}

/** New York dates whose signals matter at `nowMs`: from the last trading day before today through today. */
export function signalDates(nowMs: number, env: Record<string, string | undefined> = process.env): string[] {
  const today = nyParts(nowMs).date;
  const out = [today];
  let ms = Date.parse(`${today}T12:00:00Z`);
  for (let i = 0; i < 6; i++) {
    ms -= 86_400_000;
    const d = new Date(ms).toISOString().slice(0, 10);
    out.unshift(d);
    if (isTradingDay(d, env)) break;
  }
  return out;
}

/** Pure: the signals that name this ticker's stock token. */
export function signalsFor(json: unknown, ticker: string): unknown[] {
  const list = (json as { signals?: unknown[] } | null)?.signals;
  if (!Array.isArray(list)) return [];
  const sym = xSymbol(ticker);
  const bare = bareTicker(ticker);
  return list.filter((s) => {
    const text = JSON.stringify(s);
    return text.includes(`"symbol":"${sym}"`) || text.includes(`"ticker":"${bare}"`);
  });
}
