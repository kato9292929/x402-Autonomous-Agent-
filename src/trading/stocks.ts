/**
 * Tokenized stocks on Base (base.org/stocks, Coinbase Tokenized Stock, 8
 * decimals), a second source of candidates next to the trending pools.
 * AA is an internal test, run with the company's own money as the buyer;
 * these trades stay on chain and show on aa.x402jp.com.
 *
 * Each cycle buys one CoinGecko onchain call for all of them over x402
 * ($0.005): GET …/onchain/simple/networks/base/token_price/{addresses} with
 * market cap, 24h volume, 24h change and liquidity. Built from Seller Probe's
 * CoinGecko request like the trending list. The same liquidity and volume
 * floors apply; pool age and community reports do not (there is no pool in
 * this answer, and the issuer is known).
 */
import type { Target } from "../spbuy/select";
import { USDC, STOCK_TOKENS, type Settings } from "./config";

export { STOCK_TOKENS };
import type { FilterName, TrendingPool } from "./trending";

export const STOCK_DECIMALS = 8;

export const STOCK_QUERY = {
  include_market_cap: "true",
  include_24hr_vol: "true",
  include_24hr_price_change: "true",
  include_total_reserve_in_usd: "true",
};

/** GET …/onchain/simple/networks/base/token_price/{a,b,…}?include_… */
export function stocksTarget(base: Target, addresses: string[], network = "base"): Target {
  const url = new URL(base.request.url);
  const norm = network === "solana" ? (a: string) => a : (a: string) => a.toLowerCase();
  url.pathname = `/api/v3/x402/onchain/simple/networks/${network}/token_price/${addresses.map(norm).join(",")}`;
  url.search = "";
  for (const [k, v] of Object.entries(STOCK_QUERY)) url.searchParams.set(k, v);
  return {
    ...base,
    url: url.origin + url.pathname,
    request: {
      method: "GET",
      url: url.toString(),
      query: Object.fromEntries(url.searchParams),
      body: null,
      values: Object.entries(STOCK_QUERY).map(([name, value]) => ({ in: "query", name, value, from: "trending select: stocks" })),
    },
  };
}

export interface StockRead {
  address: string;
  symbol: string;
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  reserveUsd: number | null;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

/** The token_price body → one read per stock (missing fields stay null). */
export function parseStocks(json: unknown, list: Array<{ address: string; symbol: string }>, network = "base"): StockRead[] {
  const a = ((json as any)?.data?.attributes ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const lower = (m: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [network === "solana" ? k : k.toLowerCase(), v]));
  const price = lower(a.token_prices);
  const cap = lower(a.market_cap_usd);
  const vol = lower(a.h24_volume_usd);
  const chg = lower(a.h24_price_change_percentage);
  const res = lower(a.total_reserve_in_usd);
  return list.map((t) => {
    const k = network === "solana" ? t.address : t.address.toLowerCase();
    return { address: k, symbol: t.symbol, priceUsd: num(price[k]), marketCapUsd: num(cap[k]), volume24hUsd: num(vol[k]), change24hPct: num(chg[k]), reserveUsd: num(res[k]) };
  });
}

/** A stock read in the shape the rest of the cycle uses (no pool: rank 0, empty address). */
export function asCandidatePool(s: StockRead, usdc: string = USDC.toLowerCase(), decimals: number | null = STOCK_DECIMALS, label = "base.org/stocks"): TrendingPool {
  return {
    rank: 0,
    address: "",
    name: `${s.symbol} (${label})`,
    network: "base",
    dex: null,
    base: { address: s.address, symbol: s.symbol, name: s.symbol, decimals },
    quote: { address: usdc, symbol: "USDC", name: "USD Coin", decimals: 6 },
    reserveUsd: s.reserveUsd,
    volume24hUsd: s.volume24hUsd,
    createdAt: null,
    ageH: null,
    susReports: null,
    sentimentUp: null,
    sentimentDown: null,
    priceUsd: s.priceUsd,
    priceChangePct: { h24: s.change24hPct },
    fdvUsd: null,
    marketCapUsd: s.marketCapUsd,
    tx24h: null,
    raw: s,
  };
}

export interface StockFilter {
  passed: StockRead[];
  dropped: Array<{ token: string; symbol: string; reasons: FilterName[]; detail: string[] }>;
}

/** Liquidity and 24h volume floors; held, blocked and already-a-candidate tokens are left out. */
export function filterStocks(reads: StockRead[], f: Settings["filters"], o: { held?: Set<string>; blocked?: Set<string>; taken?: Set<string> } = {}): StockFilter {
  const out: StockFilter = { passed: [], dropped: [] };
  for (const s of reads) {
    const why: FilterName[] = [];
    const detail: string[] = [];
    const fail = (k: FilterName, d: string) => {
      why.push(k);
      detail.push(d);
    };
    if (!(s.reserveUsd !== null && s.reserveUsd >= f.minReserveUsd)) fail("liquidity", `liquidity $${Math.round(s.reserveUsd ?? 0)} < $${f.minReserveUsd}`);
    if (!(s.volume24hUsd !== null && s.volume24hUsd >= f.minVolume24hUsd)) fail("volume_24h", `24h volume $${Math.round(s.volume24hUsd ?? 0)} < $${f.minVolume24hUsd}`);
    if (o.taken?.has(s.address)) fail("duplicate_token", "already a candidate from the trending list");
    if (o.held?.has(s.address)) fail("already_held", "already held");
    if (o.blocked?.has(s.address)) fail("blocked", "blocked after a failed check");
    if (why.length) out.dropped.push({ token: s.address, symbol: s.symbol, reasons: why, detail });
    else out.passed.push(s);
  }
  return out;
}
