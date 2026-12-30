/**
 * The paper strategies' picks: pure functions over one cycle's data. Code only,
 * no Claude. A token whose answer lacks a value a strategy needs is left out of
 * that strategy with the reason; a missing value is never read as 0. Reasons
 * never carry Nansen's netflow figures.
 */
import { createHash } from "node:crypto";
import type { Settings } from "../config";
import type { ChainOps } from "../chains";
import { filterPools, parseTrending, poolFromTokenInfo, type TokenRef, type TrendingPool } from "../trending";
import { filterStocks, parseStocks, type StockRead } from "../stocks";
import type { Entry, PaperConfig } from "./config";

export interface Pick {
  token: string;
  symbol: string | null;
  ref: TokenRef;
}
export interface Picks {
  /** In the order the strategy prefers them. */
  order: Pick[];
  excluded: Array<{ symbol: string | null; token: string; reason: string }>;
}

/** What one cycle's answers held (null: not bought or not usable this cycle). */
export interface CycleData {
  runId: string;
  at: Date;
  trending: unknown | null;
  majorPrices: unknown | null;
  majorList: Array<{ address: string; symbol: string }>;
  netflow: unknown | null;
  stocks: unknown | null;
  stockList: Array<{ address: string; symbol: string }>;
  /** Pool data per token (token info: { data, included }), for majors and netflow tokens. */
  infos: Map<string, unknown>;
  marketOpen: boolean;
  blocked: Set<string>;
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Nansen's netflow rows that are not a quote token. */
export function netflowRows(json: unknown, chain: Pick0): Array<{ token: string; symbol: string | null; flowUsd: number | null; marketCapUsd: number | null }> {
  const d = (json as { data?: unknown } | null)?.data;
  return (Array.isArray(d) ? d : [])
    .map((r: any) => ({ token: chain.norm(String(r?.token_address ?? "")), symbol: r?.token_symbol ?? null, flowUsd: num(r?.net_flow_24h_usd), marketCapUsd: num(r?.market_cap_usd) }))
    .filter((r) => r.token && !chain.quotes.has(r.token));
}
type Pick0 = { norm: (a: string) => string; quotes: Set<string> };

/** Tokens whose pool data the picks need and the trending list does not give. */
export function tokensNeedingInfo(d: CycleData, chain: ChainOps, cfg: PaperConfig): string[] {
  const majors = d.majorPrices ? d.majorList.map((t) => chain.norm(t.address)) : [];
  const flows = d.netflow ? netflowRows(d.netflow, chain).filter((r) => r.flowUsd !== null && r.flowUsd >= cfg.entries.flow.minNetflow24hUsd).map((r) => r.token) : [];
  return [...new Set([...majors, ...flows])];
}

/** The same order for the same cycle id: sha-256 of the id and the token. */
export const seeded = (seed: string, token: string) => createHash("sha256").update(`${seed}:${token}`).digest("hex");

export function pickAll(d: CycleData, chain: ChainOps, filters: Settings["filters"], cfg: PaperConfig): Record<Exclude<Entry, "claude">, Picks> {
  const isStock = (t: TokenRef) => chain.isStock(t);
  const common = { blocked: d.blocked, marketOpen: d.marketOpen, isStock, stocksAllowed: chain.stocksAllowed, network: chain.network, quotes: chain.quotes };
  const ref = (p: TrendingPool): Pick => ({ token: p.base.address, symbol: p.base.symbol, ref: p.base });

  // Every pool that passes the live filters, once per token; why the others did not.
  const passed = new Map<string, TrendingPool>();
  const dropped = new Map<string, string>();
  const trendingPools = d.trending ? parseTrending(d.trending, d.at, chain.network) : [];
  const tf = filterPools(trendingPools, filters, common);
  for (const p of tf.passed) passed.set(p.base.address, p);
  const reported = new Set<string>();
  for (const x of tf.dropped) {
    if (x.reasons.includes("suspicious_reports")) reported.add(x.token);
    if (!passed.has(x.token)) dropped.set(x.token, x.detail.join("; "));
  }
  const trendingTokens = new Set(tf.passed.map((p) => p.base.address));
  const majors = new Set(d.majorList.map((t) => chain.norm(t.address)));
  for (const token of tokensNeedingInfo(d, chain, cfg)) {
    if (passed.has(token)) continue;
    if (reported.has(token)) {
      dropped.set(token, "suspicious report(s) on its pool in the trending list");
      continue;
    }
    const info = d.infos.get(token);
    const pool = info ? poolFromTokenInfo(info, token, chain.network, d.at) : null;
    if (!pool) {
      dropped.set(token, info ? "no pool where it is the base token" : "no pool data (liquidity, volume, pool age)");
      continue;
    }
    const f = filterPools([pool], filters, { ...common, communityOptional: true, allowQuoteAsToken: majors.has(token) });
    if (f.passed.length) passed.set(token, pool);
    else dropped.set(token, f.dropped[0]?.detail.join("; ") ?? "filtered out");
  }
  // Tokenized stocks belong to the stock strategy, which has its own exits.
  const tokens = [...passed.values()].filter((p) => !isStock(p.base));

  const need = (p: TrendingPool, vals: Record<string, number | null | undefined>, out: Picks) => {
    const missing = Object.entries(vals).filter(([, v]) => v === null || v === undefined).map(([k]) => k);
    if (missing.length) out.excluded.push({ symbol: p.base.symbol, token: p.base.address, reason: `not in the answer: ${missing.join(", ")}` });
    return !missing.length;
  };
  const empty = (): Picks => ({ order: [], excluded: [] });
  const sorted = (xs: Array<{ p: Pick; by: number }>) => xs.sort((a, b) => b.by - a.by || (a.p.token < b.p.token ? -1 : 1)).map((x) => x.p);

  // flow: Smart Money's 24h inflow, by inflow ÷ market cap.
  const flow = empty();
  const flows: Array<{ p: Pick; by: number }> = [];
  for (const r of d.netflow ? netflowRows(d.netflow, chain) : []) {
    const drop = (reason: string) => flow.excluded.push({ symbol: r.symbol, token: r.token, reason });
    if (r.flowUsd === null) drop("not in the answer: 24h netflow");
    else if (r.flowUsd < cfg.entries.flow.minNetflow24hUsd) continue;
    else {
      const p = passed.get(r.token);
      const cap = r.marketCapUsd ?? p?.marketCapUsd ?? null;
      if (!p) drop(dropped.get(r.token) ?? "filtered out");
      else if (isStock(p.base)) drop("tokenized stock");
      else if (cap === null || cap <= 0) drop("not in the answer: market cap");
      // As for the live candidates (implausibleNansen): a net figure above the whole token's worth is not believed.
      else if (r.flowUsd > cap) drop("24h netflow above the market cap");
      else flows.push({ p: ref(p), by: r.flowUsd / cap });
    }
  }
  flow.order = sorted(flows);

  // trend: a trending token up in 1h, 6h and 24h (24h below the ceiling), more buys than sells.
  const trend = empty();
  const trends: Array<{ p: Pick; by: number }> = [];
  for (const p of tokens.filter((x) => trendingTokens.has(x.base.address))) {
    const { h1, h6, h24 } = p.priceChangePct;
    const buys = p.tx24h?.buys;
    const sells = p.tx24h?.sells;
    if (!need(p, { "1h change": h1, "6h change": h6, "24h change": h24, buys, sells, volume: p.volume24hUsd, liquidity: p.reserveUsd }, trend)) continue;
    if (h1! > 0 && h6! > 0 && h24! > 0 && h24! < cfg.entries.trend.maxH24Pct && buys! > sells!) trends.push({ p: ref(p), by: p.volume24hUsd! / p.reserveUsd! });
  }
  trend.order = sorted(trends);

  // rebound: well down over 24h and up in the last hour.
  const rebound = empty();
  const rebounds: Array<{ p: Pick; by: number }> = [];
  for (const p of tokens) {
    const { h1, h24 } = p.priceChangePct;
    if (!need(p, { "1h change": h1, "24h change": h24 }, rebound)) continue;
    if (h24! <= cfg.entries.rebound.maxH24Pct && h1! > 0) rebounds.push({ p: ref(p), by: h1! });
  }
  rebound.order = sorted(rebounds);

  // major: a major token clearly up over 24h.
  const major = empty();
  const ups: Array<{ p: Pick; by: number }> = [];
  for (const s of d.majorPrices ? parseStocks(d.majorPrices, d.majorList.map((t) => ({ address: chain.norm(t.address), symbol: t.symbol })), chain.network) : []) {
    if (s.change24hPct === null) major.excluded.push({ symbol: s.symbol, token: s.address, reason: "not in the answer: 24h change" });
    else if (s.change24hPct >= cfg.entries.major.minH24Pct) {
      const p = passed.get(s.address);
      if (p) ups.push({ p: ref(p), by: s.change24hPct });
      else major.excluded.push({ symbol: s.symbol, token: s.address, reason: dropped.get(s.address) ?? "filtered out" });
    }
  }
  major.order = sorted(ups);

  // random: any token that passed, in an order drawn from the cycle's id.
  const random: Picks = { order: tokens.map(ref).sort((a, b) => (seeded(d.runId, a.token) < seeded(d.runId, b.token) ? -1 : 1)), excluded: [] };

  // stock: a tokenized stock up over 24h, while the US market is open.
  const stock = empty();
  const st: Array<{ p: Pick; by: number }> = [];
  for (const s of eligibleStocks(d, chain, filters)) {
    if (s.change24hPct === null) stock.excluded.push({ symbol: s.symbol, token: s.address, reason: "not in the answer: 24h change" });
    else if (s.change24hPct > 0) st.push({ p: stockPick(s), by: s.change24hPct });
  }
  stock.order = sorted(st);

  return { flow, trend, rebound, major, random, stock };
}

export const stockPick = (s: StockRead): Pick => ({ token: s.address, symbol: s.symbol, ref: { address: s.address, symbol: s.symbol, name: s.symbol, decimals: null } });

/** The tokenized stocks that pass the liquidity and volume floors (none while the US market is closed). */
export function eligibleStocks(d: CycleData, chain: ChainOps, filters: Settings["filters"]): StockRead[] {
  if (!d.marketOpen || !d.stocks || !chain.stocksAllowed) return [];
  return filterStocks(parseStocks(d.stocks, d.stockList, chain.network), filters, { blocked: d.blocked }).passed;
}
