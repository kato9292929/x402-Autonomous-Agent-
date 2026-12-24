/**
 * Which candidates Claude sees (2026-12-24): at most TRADING_CLAUDE_MAX_CANDIDATES
 * (5) a cycle, chosen in code after every safety filter and round trip has run.
 *
 *   1. A candidate that is the same as a position held (the same token, or the
 *      same stock on the other chain: NVDAc on Base and NVDAx on Solana) is left out.
 *   2. The rest are ranked by 24h volume ÷ liquidity, highest first; a tie goes
 *      to the smaller round-trip loss. No volume or liquidity: ranked last.
 *   3. Each source with a candidate (tokenized stocks, xStocks, trending, major
 *      tokens, Nansen's) gets its best one in first, then the places left go by rank.
 *
 * Nansen and EDINET402 are bought only for the candidates chosen here; CoinGecko's
 * prices and liquidity, which the ranking needs, are bought for all of them.
 */
import type { Candidate } from "./pick";

export const RANK_RULE =
  "after the safety filters and the round trip: candidates the same as a held position left out (the same token, or the same stock on the other chain); ranked by 24h volume ÷ liquidity, highest first, a tie to the smaller round-trip loss, no volume or liquidity last; the best of each source first (tokenized stocks, xStocks, trending, major tokens, Nansen), then the places left by rank";

export type SourceGroup = "stocks" | "xstocks" | "trending" | "major" | "nansen" | "manual";

export interface RankRow {
  rank: number;
  token: string;
  symbol: string | null;
  source: SourceGroup;
  volume24hUsd: number | null;
  liquidityUsd: number | null;
  /** 24h volume ÷ liquidity (null when either is missing). */
  turnover: number | null;
  lossPct: number | null;
  /** Why it is in ("best of its source", "by rank"), or out ("over the limit", "same as held X"). */
  why: string;
}

export interface Ranking {
  rule: string;
  max: number;
  /** Candidates that passed every filter and the round trip. */
  passed: number;
  given: RankRow[];
  cut: RankRow[];
  held: RankRow[];
}

export const sourceGroup = (c: Pick<Candidate, "source">, chain: "base" | "solana"): SourceGroup =>
  c.source === "stocks" ? (chain === "solana" ? "xstocks" : "stocks") : c.source === "tracked" || c.source === "netflow" ? "nansen" : c.source === "major" ? "major" : c.source === "manual" ? "manual" : "trending";

/** The same asset across chains: a tokenized stock by its ticker (NVDAc, NVDAx → NVDA), anything else by its symbol. */
export function assetKey(symbol: string | null, stock: boolean): string | null {
  if (!symbol) return null;
  const s = symbol.trim().toUpperCase();
  return stock ? s.replace(/(C|X|ON|\.US)$/, "") : s;
}

export function rankCandidates(
  cands: Candidate[],
  o: { max: number; chain: "base" | "solana"; held: Array<{ token: string; symbol: string | null; stock?: boolean }>; isStock: (c: Candidate) => boolean }
): { chosen: Candidate[]; ranking: Ranking } {
  const heldTokens = new Set(o.held.map((p) => p.token.toLowerCase()));
  const heldKeys = new Map(o.held.map((p) => [assetKey(p.symbol, !!p.stock), p.symbol ?? p.token] as const).filter(([k]) => k));
  const row = (c: Candidate, why: string, rank = 0): RankRow => {
    const vol = c.pool.volume24hUsd ?? null;
    const liq = c.pool.reserveUsd ?? null;
    return { rank, token: c.pool.base.address, symbol: c.pool.base.symbol, source: sourceGroup(c, o.chain), volume24hUsd: vol, liquidityUsd: liq, turnover: vol !== null && liq ? Math.round((vol / liq) * 10_000) / 10_000 : null, lossPct: c.sell?.lossPct ?? null, why };
  };
  const held: RankRow[] = [];
  const open: Candidate[] = [];
  for (const c of cands) {
    const k = assetKey(c.pool.base.symbol, o.isStock(c));
    if (heldTokens.has(c.pool.base.address.toLowerCase())) held.push(row(c, "already held"));
    else if (k && heldKeys.has(k)) held.push(row(c, `same as held ${heldKeys.get(k)}`));
    else open.push(c);
  }
  const scored = open.map((c, i) => ({ c, r: row(c, ""), i }));
  scored.sort((a, b) => {
    const ta = a.r.turnover ?? -1;
    const tb = b.r.turnover ?? -1;
    if (tb !== ta) return tb - ta;
    const la = a.r.lossPct ?? Infinity;
    const lb = b.r.lossPct ?? Infinity;
    if (la !== lb) return la - lb;
    return a.i - b.i;
  });
  scored.forEach((s, i) => (s.r.rank = i + 1));
  const max = Math.max(0, Math.floor(o.max));
  const taken = new Set<number>();
  const seen = new Set<SourceGroup>();
  // The best of each source, in rank order, while places remain.
  for (const s of scored) {
    if (taken.size >= max) break;
    if (seen.has(s.r.source)) continue;
    seen.add(s.r.source);
    taken.add(s.r.rank);
    s.r.why = "best of its source";
  }
  for (const s of scored) {
    if (taken.size >= max) break;
    if (taken.has(s.r.rank)) continue;
    taken.add(s.r.rank);
    s.r.why = "by rank";
  }
  for (const s of scored) if (!taken.has(s.r.rank)) s.r.why = `over the limit of ${max}`;
  const given = scored.filter((s) => taken.has(s.r.rank));
  return {
    chosen: given.map((s) => s.c),
    ranking: { rule: RANK_RULE, max, passed: cands.length, given: given.map((s) => s.r), cut: scored.filter((s) => !taken.has(s.r.rank)).map((s) => s.r), held },
  };
}
