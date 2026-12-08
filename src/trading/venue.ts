/**
 * Where a V2 swap goes: Uniswap's Trading API first (classic routing, Uniswap
 * pools only), KyberSwap's aggregator when Uniswap has no route (it reaches
 * Aerodrome and the other Base DEXes). The venue is chosen by the round-trip
 * check and kept with the position, so its sell goes the same way.
 */
import * as uni from "./uniswap";
import * as kyber from "./kyber";
import { executeTokenSwap, type SwapDeps, type SwapRecord, type TokenSwapPlan } from "./swap";

export type Venue = "uniswap" | "kyber" | "jupiter";
export const VENUES: Venue[] = ["uniswap", "kyber"];

export interface QuoteOut {
  venue: Venue;
  amountOut: bigint;
  routing: string;
  route: string | null;
  transferFeeBps: { buy: number; sell: number } | null;
}

export interface QuoteArgs {
  tokenIn: string;
  tokenOut: string;
  amount: string;
  wallet: string;
  slippagePct: number;
  uniswapKey: string | null;
  fetchImpl?: typeof fetch;
}

/** An exact-input quote on one venue; throws when there is no usable route. */
export async function quoteOut(venue: Venue, a: QuoteArgs): Promise<QuoteOut> {
  const f = a.fetchImpl ?? fetch;
  if (venue === "uniswap") {
    if (!a.uniswapKey) throw new Error("UNISWAP_API_KEY not configured");
    const q = await uni.quote({ wallet: a.wallet, tokenIn: a.tokenIn, tokenOut: a.tokenOut, amount: a.amount, slippagePct: a.slippagePct }, a.uniswapKey, f);
    if (q.routing !== "CLASSIC") throw new Error(`routing ${q.routing}, not CLASSIC`);
    const out = q.quote?.output?.amount;
    if (!out || BigInt(out) <= 0n) throw new Error("quote gives nothing");
    const other = [a.tokenIn, a.tokenOut].find((t) => !/^0x833589fcd6edb6e08f4c7c32d4f71b54bda02913$/i.test(t)) ?? a.tokenOut;
    return { venue, amountOut: BigInt(out), routing: q.routing, route: q.quote?.routeString ?? null, transferFeeBps: uni.transferFeeBps(q.quote, other) };
  }
  const r = await kyber.routes({ tokenIn: a.tokenIn, tokenOut: a.tokenOut, amountIn: a.amount }, f);
  const out = BigInt(r.routeSummary.amountOut || "0");
  if (out <= 0n) throw new Error("route gives nothing");
  return { venue, amountOut: out, routing: "KYBER", route: kyber.routeString(r.routeSummary), transferFeeBps: null };
}

/** The first venue (in `order`) that quotes; the reasons the others did not. */
export async function firstQuote(order: Venue[], a: QuoteArgs): Promise<{ q: QuoteOut | null; tried: Array<{ venue: Venue; reason: string }> }> {
  const tried: Array<{ venue: Venue; reason: string }> = [];
  for (const v of order) {
    try {
      return { q: await quoteOut(v, a), tried };
    } catch (e) {
      tried.push({ venue: v, reason: String(e instanceof Error ? e.message : e).slice(0, 200) });
    }
  }
  return { q: null, tried };
}

export function swapVia(venue: Venue, plan: TokenSwapPlan, d: SwapDeps): Promise<SwapRecord> {
  return venue === "kyber" ? kyber.executeKyberSwap(plan, d) : executeTokenSwap(plan, d);
}

/** The position's venue first, then the other. */
export const orderFrom = (v: Venue | undefined | null): Venue[] => (v === "kyber" ? ["kyber", "uniswap"] : ["uniswap", "kyber"]);
