/**
 * V2: Claude picks 0 or 1 token to buy from the candidates that survived the
 * code filters and the sellability check.
 *
 * Claude gets, unedited: each candidate's entry in the trending list as
 * CoinGecko sent it, the round-trip quote, and the token info bought for it;
 * plus the limits, the open positions and the exit rules (which the code
 * applies, not Claude). It returns schema-checked JSON: buy or none, the
 * token, the amount, the reason, the data used and not used.
 *
 * No call is made when there is no candidate or the trending list did not
 * pass Seller Probe's checks. A token outside the candidates, or an amount
 * over a cap, is not bought (the agent records the proposal and why).
 */
import * as z from "zod/v4";
import type { Bought } from "./research";
import type { TrendingPool, Sellability } from "./trending";
import { askClaude, type LlmCall, type LlmOptions } from "./decide";

export type CandidateSource = "trending" | "stocks" | "tracked" | "netflow" | "manual";

export interface Candidate {
  pool: TrendingPool;
  sell: Sellability;
  /** Token info bought for it (trending and smart-money candidates; null for stocks). */
  info: Bought | null;
  /** Where it came from: the trending list, the tokenized stocks, the tracked traders' buys, Smart Money netflow, or a manual request. */
  source?: CandidateSource;
  /** Nansen answers bought for it (who-bought-sold, flow-intelligence), unedited. */
  nansen?: Array<{ key: string; bought: Bought }>;
  /** Why Nansen put it forward: the tracked traders' buys (with their 30/90-day record), or its netflow row. */
  smartMoney?: { trackedBuys?: unknown; netflow?: unknown } | null;
  /** EDINET402: the SEC filings of the US company behind a tokenized stock, and the off-hours signals naming its token. */
  edinet?: { key: string; ticker: string; status: "filings" | "none"; body: string | null; tx: string | null; at: string; signals: Array<{ date: string; signal: unknown }> } | null;
}

export const PickSchema = z.object({
  action: z.enum(["buy", "none"]).describe("buy = swap USDC for the chosen token; none = buy nothing this hour"),
  token: z.string().describe("The chosen token's address (one of the candidates); empty string for none"),
  amount_usd: z.number().describe("USDC to spend; 0 for none"),
  reason: z.string().describe("Why, in a few sentences, citing the figures used"),
  used_data: z.array(z.string()).describe("Keys of the data the decision rests on"),
  unused_data: z.array(z.object({ key: z.string(), why: z.string() })).describe("Keys of the data given but not used, each with the reason"),
});

export interface PickDecision {
  action: "buy" | "none";
  token: string | null;
  symbol: string | null;
  sizeUsd: number;
  reason: string;
  usedData: string[];
  unusedData: Array<{ key: string; why: string }>;
  llm: LlmCall | null;
}

export interface PickLimits {
  buyMaxUsd: number;
  heldMaxUsd: number;
  heldCostUsd: number;
  maxTokens: number;
  heldCount: number;
  /** USDC the wallet may use: the balance less the reserve. */
  usdcAvailable: number | null;
  /** The most this buy may be: the per-buy cap, the room under the total, the USDC available; the round trips were quoted at it. */
  maxBuyNowUsd?: number | null;
  /** Which positions the total and the token count cover (e.g. "Base and Solana together"). */
  heldScope?: string;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldH: number;
  /** Exit rules for tokenized stocks, and the US market now. */
  stock?: { takeProfitPct: number; stopLossPct: number; maxHoldTradingDays: number };
  usMarket?: string;
}

/** The chain the pick is for: its name, its quote tokens and what its tokenized stocks are. */
export interface PickChain {
  label: string;
  quotes: string;
  stocks: string;
}
export const BASE_PICK: PickChain = { label: "Base", quotes: "USDC or WETH", stocks: "tokenized US stocks on Base (Coinbase Tokenized Stock, base.org/stocks)" };
export const SOLANA_PICK: PickChain = { label: "Solana", quotes: "USDC or SOL", stocks: "tokenized US stocks on Solana (Backed's xStocks, SPL Token-2022; the issuer can pause and move them)" };

export const pickSystemPrompt = (c: PickChain) => [
  `You pick at most one token for an autonomous agent on ${c.label} to buy with USDC. Candidates come from two sources: tokens trending on CoinGecko in the last hour, and ${c.stocks}.`,
  `Trending candidates have passed code filters (liquidity, 24h volume, pool age, no community suspicious reports, quote token ${c.quotes}); stock candidates have passed the liquidity and 24h volume floors. All have a round-trip quote showing they can be sold back.`,
  "You get, unedited, each trending candidate's trending-pool entry and the token info bought for it, the stock market data bought for the stocks, each candidate's round-trip quote, the limits and the open positions. A tokenized stock follows its share price; the US market may be closed.",
  "The code sells every position by fixed rules you do not control: take profit, stop loss, or the maximum holding time (given in the limits; tokenized stocks have their own, tighter rules). Choose a token whose move over that horizon the data supports.",
  "Tokenized stocks are offered only while the US market is open.",
  "Some candidates come from Nansen: tokens bought since the last cycle by tracked traders (wallets in the top of Nansen's spot Smart Money PnL leaderboard for both 30 and 90 days; you get who bought, when, how much, and each wallet's 30- and 90-day realized PnL, win rate and trades), and tokens with a large 24h Smart Money inflow. They passed the same filters and round trip. A tracked trader's buy is information, not an order to copy: the fill comes later than theirs.",
  "Data keys starting with nansen_ are Nansen answers (field names as Nansen sends them); the others are CoinGecko's or the quotes. If Nansen's data is part of your reason, list its keys in used_data.",
  "For a tokenized stock you also get, under edinet_sec:<symbol>, the SEC filings of the US company behind it from EDINET402 (tender offers, Schedule 13D/13G holders, 8-K items with their acceptance time, XBRL financials), field names as sent, or a note that it has none; and under edinet_signals:<symbol> the filings published while the US market was closed since the last trading day that meet EDINET402's rules (new 13D, 13D/A up 2+ points, tender offers, 8-K key items), or a note that there are none. If a filing is part of your reason, list its key in used_data.",
  "Choosing nothing is a normal outcome. Choose none when the data does not support a buy.",
  "The amount is in USD and must not exceed max_buy_now_usd (the per-buy cap, the room left under the total held, and the USDC available, whichever is least). Choose the amount yourself within it; anything over a cap is not bought. The round trips were quoted at max_buy_now_usd; a smaller amount is quoted again before it is sent. Use 0 for none.",
  "In used_data list the keys of the data your decision rests on; in unused_data list every other key you were given, with why you did not use it.",
].join("\n");
export const PICK_SYSTEM_PROMPT = pickSystemPrompt(BASE_PICK);

const sym = (c: { pool: { base: { symbol: string | null; address: string } } }) => c.pool.base.symbol ?? c.pool.base.address;
export const dataKey = {
  trending: (c: Candidate) => `trending:${sym(c)}`,
  pool: (c: Candidate) => `pool:${sym(c)}`,
  sell: (c: Candidate) => `roundtrip:${sym(c)}`,
  info: (c: Candidate) => `token_info:${sym(c)}`,
  nansen: (kind: string, c: { pool: { base: { symbol: string | null; address: string } } }) => `nansen_${kind}:${sym(c)}`,
  tracked: (c: Candidate) => `nansen_tracked_buys:${sym(c)}`,
  netflow: (c: Candidate) => `nansen_netflow:${sym(c)}`,
  edinet: (c: { pool: { base: { symbol: string | null; address: string } } }) => `edinet_sec:${sym(c)}`,
  edinetSignals: (c: { pool: { base: { symbol: string | null; address: string } } }) => `edinet_signals:${sym(c)}`,
};

/** Whether Claude rested its decision on EDINET402's SEC filings. */
export const usedEdinet = (used: string[]) => used.some((k) => k.startsWith("edinet_"));

const EDINET_BODY_MAX = 8000;
function edinetParts(c: Candidate): string[] {
  const e = c.edinet;
  if (!e) return [];
  const out: string[] = [];
  if (e.status === "none") {
    out.push(`#### ${e.key}: EDINET402 (SEC filings of the US company, ticker ${e.ticker})`, `no filings: ${e.body ?? "none found"}`);
  } else {
    const body = e.body ?? "(no body)";
    out.push(
      `#### ${e.key}: GET https://osd.x402jp.com/api/solana-stocks/${e.ticker}?view=full (EDINET402: SEC filings of the US company, ticker ${e.ticker}; bought ${e.at.slice(0, 16)}Z)`,
      "```",
      body.length > EDINET_BODY_MAX ? `${body.slice(0, EDINET_BODY_MAX)}… (cut at ${EDINET_BODY_MAX} of ${body.length} characters)` : body,
      "```"
    );
  }
  out.push(
    `#### ${dataKey.edinetSignals(c)}: off-hours SEC signals naming its token, since the last trading day (EDINET402)`,
    e.signals.length ? JSON.stringify(e.signals) : "none"
  );
  return out;
}

/** Whether Claude rested its decision on Nansen's data (a used_data key from Nansen). */
export const usedNansen = (used: string[]) => used.some((k) => k.startsWith("nansen_"));

function nansenParts(c: Candidate): string[] {
  const out: string[] = [];
  if (c.smartMoney?.trackedBuys) out.push(`#### ${dataKey.tracked(c)}: tracked traders' buys since the last cycle (Nansen smart-money/dex-trades; wallet records from the 30- and 90-day spot PnL leaderboard)`, JSON.stringify(c.smartMoney.trackedBuys));
  if (c.smartMoney?.netflow) out.push(`#### ${dataKey.netflow(c)}: its row in Nansen smart-money/netflow`, JSON.stringify(c.smartMoney.netflow));
  for (const n of c.nansen ?? []) {
    out.push(
      `#### ${n.key}: POST ${n.bought.record.request.url} ${JSON.stringify(n.bought.record.request.body)}`,
      `Nansen, paid ${n.bought.record.amount_usd ?? n.bought.record.quoted_usd ?? "?"} USDC`,
      "```",
      n.bought.body ?? "(no body)",
      "```"
    );
  }
  return out;
}

export function buildPickPrompt(
  cands: Candidate[],
  limits: PickLimits,
  positions: Array<{ chain?: string; token: string; symbol: string | null; costUsd: number; valueUsd: number | null; openedAt: string }>,
  stocks: Bought | null = null
): string {
  const parts: string[] = [];
  parts.push(
    "## Limits",
    JSON.stringify({
      per_buy_cap_usd: limits.buyMaxUsd,
      held_total_cap_usd: limits.heldMaxUsd,
      held_total_cost_usd: Number(limits.heldCostUsd.toFixed(2)),
      room_left_usd: Number(Math.max(0, limits.heldMaxUsd - limits.heldCostUsd).toFixed(2)),
      ...(limits.heldScope ? { held_total_covers: limits.heldScope } : {}),
      max_tokens: limits.maxTokens,
      tokens_held: limits.heldCount,
      usdc_available: limits.usdcAvailable === null ? "unknown" : Number(limits.usdcAvailable.toFixed(2)),
      ...(limits.maxBuyNowUsd != null ? { max_buy_now_usd: Number(limits.maxBuyNowUsd.toFixed(2)) } : {}),
      exit_rules: { take_profit_pct: limits.takeProfitPct, stop_loss_pct: -limits.stopLossPct, max_hold_hours: limits.maxHoldH },
      ...(limits.stock
        ? { exit_rules_tokenized_stocks: { take_profit_pct: limits.stock.takeProfitPct, stop_loss_pct: -limits.stock.stopLossPct, max_hold_us_trading_days: limits.stock.maxHoldTradingDays, while_us_market_closed: "stop loss only" } }
        : {}),
      ...(limits.usMarket ? { us_market: limits.usMarket } : {}),
    }),
    "## Open positions",
    JSON.stringify(positions),
    "## Candidates"
  );
  const stockCands = cands.filter((c) => c.source === "stocks");
  if (stockCands.length && stocks) {
    parts.push(
      `### stocks: ${stocks.record.request.method} ${stocks.record.request.url}`,
      `CoinGecko onchain token prices for the tokenized stocks (one call); paid ${stocks.record.amount_usd ?? stocks.record.quoted_usd ?? "?"} USDC; Seller Probe checks: ${stocks.record.verdict}`,
      "```",
      stocks.body ?? "(no body)",
      "```"
    );
    for (const c of stockCands) {
      parts.push(
        `### ${c.pool.base.symbol} — tokenized stock ${c.pool.base.address}`,
        `#### ${dataKey.sell(c)}: quotes on ${c.sell.venue}, buy $${c.sell.testUsd} then sell what it buys`,
        JSON.stringify({ usdc_back: c.sell.usdcBack, loss_pct: c.sell.lossPct, route_buy: c.sell.route.buy, route_sell: c.sell.route.sell }),
        ...nansenParts(c),
        ...edinetParts(c)
      );
    }
  }
  for (const c of cands.filter((x) => x.source !== "stocks")) {
    const net = c.pool.network ?? "base";
    const from =
      c.source === "tracked"
        ? "bought by tracked traders (Nansen)"
        : c.source === "netflow"
          ? "Smart Money inflow (Nansen)"
          : c.source === "manual"
            ? "manual request"
            : `trending rank ${c.pool.rank}`;
    parts.push(
      `### ${c.pool.base.symbol ?? "?"} — token ${c.pool.base.address} (${from}, pool ${c.pool.address})`,
      c.source === "tracked" || c.source === "netflow"
        ? `#### ${dataKey.pool(c)}: its most liquid pool, from the token info below (CoinGecko, x402)`
        : `#### ${dataKey.trending(c)}: its entry in GET /onchain/networks/${net}/trending_pools?duration=1h (CoinGecko, x402)`,
      "```",
      JSON.stringify(c.pool.raw),
      "```",
      `#### ${dataKey.sell(c)}: quotes on ${c.sell.venue}, buy $${c.sell.testUsd} then sell what it buys`,
      JSON.stringify({ usdc_back: c.sell.usdcBack, loss_pct: c.sell.lossPct, route_buy: c.sell.route.buy, route_sell: c.sell.route.sell }),
    );
    if (c.info) {
      parts.push(
        `#### ${dataKey.info(c)}: ${c.info.record.request.method} ${c.info.record.request.url}`,
        `paid ${c.info.record.amount_usd ?? c.info.record.quoted_usd ?? "?"} USDC; Seller Probe checks: ${c.info.record.verdict}`,
        "```",
        c.info.body ?? "(no body)",
        "```"
      );
    }
    parts.push(...nansenParts(c), ...edinetParts(c));
  }
  return parts.join("\n");
}

/** Claude's pick, with the code's guards. */
export async function pick(
  cands: Candidate[],
  limits: PickLimits,
  positions: Parameters<typeof buildPickPrompt>[2],
  o: Pick<LlmOptions, "client" | "model" | "effort">,
  stocks: Bought | null = null,
  chain: PickChain = BASE_PICK
): Promise<PickDecision> {
  const none = (reason: string, llm: LlmCall | null = null): PickDecision => ({ action: "none", token: null, symbol: null, sizeUsd: 0, reason, usedData: [], unusedData: [], llm });
  if (!cands.length) return none("no candidate passed the filters and the sellability check");
  const user = buildPickPrompt(cands, limits, positions, stocks);
  const { call, parsed: d, failure } = await askClaude(o, pickSystemPrompt(chain), user, PickSchema);
  if (failure || !d) return none(failure ?? "no answer", call);
  const base = { reason: d.reason, usedData: d.used_data, unusedData: d.unused_data, llm: call };
  if (d.action === "none") return { action: "none", token: null, symbol: null, sizeUsd: 0, ...base };
  const want = d.token.trim();
  const c = cands.find((x) => x.pool.base.address === want) ?? cands.find((x) => x.pool.base.address.toLowerCase() === want.toLowerCase() && /^0x/i.test(want));
  if (!c) return { ...none(`Claude chose ${d.token}, which is not a candidate: not bought`, call), reason: `Claude chose ${d.token}, which is not a candidate: not bought. Its reason: ${d.reason}` };
  if (!(d.amount_usd > 0)) return { ...none(`Claude chose ${c.pool.base.symbol} with amount ${d.amount_usd}`, call) };
  return { action: "buy", token: c.pool.base.address, symbol: c.pool.base.symbol, sizeUsd: Math.round(d.amount_usd * 100) / 100, ...base };
}
