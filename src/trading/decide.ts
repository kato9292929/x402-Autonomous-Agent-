/**
 * The decision for one trigger, made by Claude from what was bought.
 *
 * Claude receives the triggering swap (pool, size, side) and the response
 * bodies of the data bought over x402, unedited, and returns JSON:
 * buy / sell / hold, an amount in USD, the reason, the data it relied on and
 * the data it did not use. The code keeps the guards that do not depend on
 * judgment:
 *   - nothing is decided (no Claude call) when no data was bought, when any
 *     data failed Seller Probe's checks, or when no WETH price could be read;
 *   - the caps (per swap, per day), slippage and price impact are enforced by
 *     the agent and the swap step, whatever Claude proposes — an amount over a
 *     cap is not sent.
 * Every call is recorded with its full input, output and the model that served it.
 */
import Anthropic from "@anthropic-ai/sdk";
import * as z from "zod/v4";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { SwapEvent } from "./swaps";
import type { Bought } from "./research";
import { WETH } from "./config";

export interface MarketRead {
  /** WETH in USD, read from the bought data (needed to size a sell). */
  priceUsd: number | null;
  priceFrom: string | null;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const n = (v: unknown): number | null => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) && x > 0 ? x : null;
};

/** The WETH price in the bought data: CoinGecko token, else a WETH-based pool, else x402engine. */
export function readPrice(bought: Bought[], watchedPool: string): MarketRead {
  const ok = (k: string) => bought.find((b) => b.key === k && b.record.verdict === "as_described");
  const token = ok("token");
  const attrs = isObj(token?.json) && isObj(token!.json.data) ? token!.json.data.attributes : null;
  if (isObj(attrs) && n(attrs.price_usd)) return { priceUsd: n(attrs.price_usd), priceFrom: "coingecko token" };
  const pools = ok("pools");
  const list: any[] = isObj(pools?.json) && Array.isArray(pools!.json.data) ? pools!.json.data : [];
  const wethBase = (p: any) => String(p?.relationships?.base_token?.data?.id ?? "").toLowerCase().endsWith(WETH.toLowerCase());
  const pick = list.find((p) => String(p?.attributes?.address ?? "").toLowerCase() === watchedPool.toLowerCase() && wethBase(p)) ?? list.find(wethBase);
  if (pick && n(pick.attributes?.base_token_price_usd)) return { priceUsd: n(pick.attributes.base_token_price_usd), priceFrom: "coingecko pool" };
  const price = ok("price");
  if (isObj(price?.json)) {
    const j = price!.json as Record<string, any>;
    const v = n(j.price ?? j.usd ?? j.ethereum?.usd ?? j.data?.price);
    if (v) return { priceUsd: v, priceFrom: "x402engine" };
  }
  return { priceUsd: null, priceFrom: null };
}

/** What Claude must return. */
export const DecisionSchema = z.object({
  action: z.enum(["buy", "sell", "hold"]).describe("buy = swap USDC for WETH; sell = swap WETH for USDC; hold = do nothing"),
  amount_usd: z.number().describe("USD notional to swap; 0 for hold"),
  reason: z.string().describe("Why, in a few sentences, citing the figures used"),
  used_data: z.array(z.string()).describe("Keys of the data that the decision rests on"),
  unused_data: z
    .array(z.object({ key: z.string(), why: z.string() }))
    .describe("Keys of the data given but not used, each with the reason"),
});
export type LlmDecision = z.infer<typeof DecisionSchema>;

export interface LlmCall {
  modelRequested: string;
  /** The model that answered (differs when a refusal fell back to another model). */
  modelServed: string | null;
  fallback: boolean;
  effort: string;
  stopReason: string | null;
  input: { system: string; user: string };
  /** The raw text Claude returned. */
  output: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  error: string | null;
}

export interface TriggerDecision {
  action: "buy" | "sell" | "hold";
  reason: string;
  sizeUsd: number;
  usedData: string[];
  unusedData: Array<{ key: string; why: string }>;
  market: MarketRead;
  llm: LlmCall | null;
}

export interface LlmOptions {
  client: Pick<Anthropic, "beta">;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  caps: { swapMaxUsd: number; swapLeftTodayUsd: number; slippagePct: number };
  /** What the wallet can use (USDC above the reserve, WETH), so a trade is not proposed without the funds. */
  balances?: { usdc: number; weth: number } | null;
}

export const SYSTEM_PROMPT = [
  "You decide one trade for an autonomous agent on Base: swap USDC for WETH (buy), WETH for USDC (sell), or do nothing (hold).",
  "You are woken by one large swap in a watched Uniswap USDC/WETH pool. You get that swap and the responses of market data the agent has just bought, unedited.",
  "Decide from the data. Hold when the data does not support a trade; holding is a normal outcome.",
  "The amount is in USD. It must not exceed the per-swap cap or what is left of today's cap; anything over a cap is not sent. Use 0 for hold.",
  "Do not propose a sell larger than the WETH the wallet holds, or a buy larger than its USDC.",
  "In used_data list the keys of the data your decision rests on; in unused_data list every other key you were given, with why you did not use it.",
].join("\n");

export function buildUserPrompt(event: SwapEvent, bought: Bought[], o: Pick<LlmOptions, "caps" | "balances">, price: MarketRead): string {
  const parts: string[] = [];
  parts.push(
    "## Trigger",
    JSON.stringify({
      pool: event.pool,
      pool_tokens: "token0 WETH, token1 USDC (Uniswap v3, Base)",
      swap_usd: event.usd,
      side: event.direction > 0 ? "USDC in, WETH out (someone bought WETH)" : "WETH in, USDC out (someone sold WETH)",
      tx: event.tx,
      source: event.source,
    }),
    "## Limits",
    JSON.stringify({
      per_swap_cap_usd: o.caps.swapMaxUsd,
      left_today_usd: Number(o.caps.swapLeftTodayUsd.toFixed(2)),
      slippage_pct: o.caps.slippagePct,
      wallet: o.balances ?? "unknown",
      weth_price_usd: price.priceUsd,
      weth_price_from: price.priceFrom,
    }),
    "## Data bought for this decision"
  );
  for (const b of bought) {
    parts.push(
      `### ${b.key}: ${b.record.request.method} ${b.record.request.url}`,
      `seller: ${b.record.operator} (${b.record.host}); paid ${b.record.amount_usd ?? b.record.quoted_usd ?? "?"} USDC; Seller Probe checks: ${b.record.verdict}`,
      "```",
      b.body ?? "(no body)",
      "```"
    );
  }
  return parts.join("\n");
}

/** Claude's decision, with the code's guards before it. */
export async function decide(event: SwapEvent, bought: Bought[], watchedPool: string, o: LlmOptions): Promise<TriggerDecision> {
  const market = readPrice(bought, watchedPool);
  const hold = (reason: string, llm: LlmCall | null = null): TriggerDecision => ({ action: "hold", reason, sizeUsd: 0, usedData: [], unusedData: [], market, llm });

  if (!bought.length) return hold("no data bought");
  const failed = bought.filter((b) => b.record.verdict !== "as_described");
  if (failed.length) {
    return hold(`content check not passed: ${failed.map((b) => `${b.key} (${b.record.verdict}: ${b.record.verdict_reason.slice(0, 80)})`).join("; ")}`);
  }
  if (!market.priceUsd) return hold("no WETH price in the data");

  const user = buildUserPrompt(event, bought, o, market);
  const { call, parsed: d, failure } = await askClaude(o, SYSTEM_PROMPT, user, DecisionSchema);
  if (failure || !d) return hold(failure ?? "no answer", call);
  if (d.action === "hold") return { action: "hold", reason: d.reason, sizeUsd: 0, usedData: d.used_data, unusedData: d.unused_data, market, llm: call };
  if (!(d.amount_usd > 0)) return hold(`Claude chose ${d.action} with amount ${d.amount_usd}`, call);
  return { action: d.action, reason: d.reason, sizeUsd: Math.round(d.amount_usd * 100) / 100, usedData: d.used_data, unusedData: d.unused_data, market, llm: call };
}

/**
 * One structured call: schema-checked JSON, server-side fallback on a refusal,
 * the call recorded in full. `failure` says why there is no usable answer.
 */
export async function askClaude<S extends z.ZodType>(
  o: Pick<LlmOptions, "client" | "model" | "effort">,
  system: string,
  user: string,
  schema: S
): Promise<{ call: LlmCall; parsed: z.infer<S> | null; failure: string | null }> {
  const call: LlmCall = {
    modelRequested: o.model,
    modelServed: null,
    fallback: false,
    effort: o.effort,
    stopReason: null,
    input: { system, user },
    output: null,
    usage: null,
    error: null,
  };
  try {
    const res = await o.client.beta.messages.parse({
      model: o.model,
      max_tokens: 16000,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { effort: o.effort, format: betaZodOutputFormat(schema) },
      // On a classifier refusal, retry on the model Anthropic recommends for that category.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    call.modelServed = res.model;
    call.stopReason = res.stop_reason;
    call.fallback = (res.usage.iterations ?? []).some((it: { type?: string }) => it.type === "fallback_message");
    call.usage = { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    call.output = res.content.map((b) => (b.type === "text" ? b.text : "")).join("") || null;
    if (res.stop_reason === "refusal") return { call, parsed: null, failure: `Claude declined (${res.stop_details?.category ?? "no category"})` };
    const d = res.parsed_output as z.infer<S> | null;
    if (!d) return { call, parsed: null, failure: `Claude's answer did not match the schema (stop: ${res.stop_reason})` };
    return { call, parsed: d, failure: null };
  } catch (err) {
    call.error = String(err instanceof Error ? err.message : err).slice(0, 400);
    return { call, parsed: null, failure: `Claude call failed: ${call.error}` };
  }
}
