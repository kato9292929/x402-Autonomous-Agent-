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

export interface Candidate {
  pool: TrendingPool;
  sell: Sellability;
  /** Token info bought for it (null when not bought or not as described). */
  info: Bought | null;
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
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldH: number;
}

export const PICK_SYSTEM_PROMPT = [
  "You pick at most one token for an autonomous agent on Base to buy with USDC, from tokens trending on CoinGecko in the last hour.",
  "The candidates have already passed code filters (liquidity, 24h volume, pool age, no community suspicious reports, quote token USDC or WETH) and a round-trip quote showing they can be sold back.",
  "You get, unedited, each candidate's trending-pool entry, its round-trip quote and the token info bought for it, plus the limits and the open positions.",
  "The code sells every position by fixed rules you do not control: take profit, stop loss, or the maximum holding time (given in the limits). Choose a token whose move over that horizon the data supports.",
  "Choosing nothing is a normal outcome. Choose none when the data does not support a buy.",
  "The amount is in USD and must not exceed the per-buy cap, the room left under the total held, or the USDC available. Anything over a cap is not bought. Use 0 for none.",
  "In used_data list the keys of the data your decision rests on; in unused_data list every other key you were given, with why you did not use it.",
].join("\n");

export const dataKey = {
  trending: (c: Candidate) => `trending:${c.pool.base.symbol ?? c.pool.base.address}`,
  sell: (c: Candidate) => `roundtrip:${c.pool.base.symbol ?? c.pool.base.address}`,
  info: (c: Candidate) => `token_info:${c.pool.base.symbol ?? c.pool.base.address}`,
};

export function buildPickPrompt(cands: Candidate[], limits: PickLimits, positions: Array<{ token: string; symbol: string | null; costUsd: number; valueUsd: number | null; openedAt: string }>): string {
  const parts: string[] = [];
  parts.push(
    "## Limits",
    JSON.stringify({
      per_buy_cap_usd: limits.buyMaxUsd,
      held_total_cap_usd: limits.heldMaxUsd,
      held_total_cost_usd: Number(limits.heldCostUsd.toFixed(2)),
      room_left_usd: Number(Math.max(0, limits.heldMaxUsd - limits.heldCostUsd).toFixed(2)),
      max_tokens: limits.maxTokens,
      tokens_held: limits.heldCount,
      usdc_available: limits.usdcAvailable === null ? "unknown" : Number(limits.usdcAvailable.toFixed(2)),
      exit_rules: { take_profit_pct: limits.takeProfitPct, stop_loss_pct: -limits.stopLossPct, max_hold_hours: limits.maxHoldH },
    }),
    "## Open positions",
    JSON.stringify(positions),
    "## Candidates"
  );
  for (const c of cands) {
    parts.push(
      `### ${c.pool.base.symbol ?? "?"} — token ${c.pool.base.address} (trending rank ${c.pool.rank}, pool ${c.pool.address})`,
      `#### ${dataKey.trending(c)}: its entry in GET /onchain/networks/base/trending_pools?duration=1h (CoinGecko, x402)`,
      "```",
      JSON.stringify(c.pool.raw),
      "```",
      `#### ${dataKey.sell(c)}: Uniswap quotes, buy $${c.sell.testUsd} then sell what it buys`,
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
  }
  return parts.join("\n");
}

/** Claude's pick, with the code's guards. */
export async function pick(
  cands: Candidate[],
  limits: PickLimits,
  positions: Parameters<typeof buildPickPrompt>[2],
  o: Pick<LlmOptions, "client" | "model" | "effort">
): Promise<PickDecision> {
  const none = (reason: string, llm: LlmCall | null = null): PickDecision => ({ action: "none", token: null, symbol: null, sizeUsd: 0, reason, usedData: [], unusedData: [], llm });
  if (!cands.length) return none("no candidate passed the filters and the sellability check");
  const user = buildPickPrompt(cands, limits, positions);
  const { call, parsed: d, failure } = await askClaude(o, PICK_SYSTEM_PROMPT, user, PickSchema);
  if (failure || !d) return none(failure ?? "no answer", call);
  const base = { reason: d.reason, usedData: d.used_data, unusedData: d.unused_data, llm: call };
  if (d.action === "none") return { action: "none", token: null, symbol: null, sizeUsd: 0, ...base };
  const c = cands.find((x) => x.pool.base.address === d.token.trim().toLowerCase());
  if (!c) return { ...none(`Claude chose ${d.token}, which is not a candidate: not bought`, call), reason: `Claude chose ${d.token}, which is not a candidate: not bought. Its reason: ${d.reason}` };
  if (!(d.amount_usd > 0)) return { ...none(`Claude chose ${c.pool.base.symbol} with amount ${d.amount_usd}`, call) };
  return { action: "buy", token: c.pool.base.address, symbol: c.pool.base.symbol, sizeUsd: Math.round(d.amount_usd * 100) / 100, ...base };
}
