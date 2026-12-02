/**
 * The decision for one trigger, with Mode A's scoring (src/modes/scoring.ts
 * scoreSmartMoney) — no new model:
 *
 *   flow  ← the triggering swap: its USDC size, its side as the direction
 *   score ← the market's own read of the same pool from the data bought:
 *           the share of buys in the last hour (CoinGecko pool data), mapped
 *           onto 0..1 in the event's direction (0.5 → 0, all one side → 1)
 *
 * BUY long → swap USDC→WETH, BUY short → WETH→USDC, SKIP → nothing.
 * Nothing is done when any data failed Seller Probe's checks, when no data
 * was bought, or when no price could be read.
 */
import { scoreSmartMoney, SCORING, type Decision } from "../../src/modes/scoring";
import type { SwapEvent } from "./alchemy";
import type { Bought } from "./research";
import { WETH } from "./config";

export interface MarketRead {
  /** WETH in USD. */
  priceUsd: number | null;
  priceFrom: string | null;
  /** The pool the read came from, and its last-hour trade counts. */
  pool: { address: string; name: string | null; buysH1: number | null; sellsH1: number | null; priceChangeH1Pct: number | null } | null;
  fundingRate: number | null;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const n = (v: unknown): number | null => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};

/** WETH price, pool flow and funding from what was bought. */
export function readMarket(bought: Bought[], watchedPool: string): MarketRead {
  const out: MarketRead = { priceUsd: null, priceFrom: null, pool: null, fundingRate: null };
  const weth = WETH.toLowerCase();

  const token = bought.find((b) => b.key === "token" && b.record.verdict === "as_described");
  const attrs = isObj(token?.json) && isObj(token!.json.data) ? token!.json.data.attributes : null;
  if (isObj(attrs) && n(attrs.price_usd)) {
    out.priceUsd = n(attrs.price_usd);
    out.priceFrom = "coingecko token";
  }

  const pools = bought.find((b) => b.key === "pools" && b.record.verdict === "as_described");
  const list: any[] = isObj(pools?.json) && Array.isArray(pools!.json.data) ? pools!.json.data : [];
  const baseIsWeth = (p: any) => String(p?.relationships?.base_token?.data?.id ?? "").toLowerCase().endsWith(weth);
  const pick =
    list.find((p) => String(p?.attributes?.address ?? "").toLowerCase() === watchedPool.toLowerCase()) ??
    list.find((p) => baseIsWeth(p) && /usdc/i.test(String(p?.attributes?.name ?? "")));
  if (pick && isObj(pick.attributes)) {
    const a = pick.attributes;
    const h1 = a.transactions?.h1 ?? {};
    out.pool = {
      address: String(a.address ?? ""),
      name: a.name ?? null,
      buysH1: n(h1.buys),
      sellsH1: n(h1.sells),
      priceChangeH1Pct: n(a.price_change_percentage?.h1),
    };
    if (out.priceUsd === null && baseIsWeth(pick) && n(a.base_token_price_usd)) {
      out.priceUsd = n(a.base_token_price_usd);
      out.priceFrom = "coingecko pool";
    }
  }

  const price = bought.find((b) => b.key === "price" && b.record.verdict === "as_described");
  if (out.priceUsd === null && isObj(price?.json)) {
    const j = price!.json as Record<string, any>;
    const v = n(j.price ?? j.usd ?? j.ethereum?.usd ?? j.data?.price);
    if (v) {
      out.priceUsd = v;
      out.priceFrom = "x402engine";
    }
  }

  const funding = bought.find((b) => b.key === "funding" && b.record.verdict === "as_described");
  if (isObj(funding?.json)) {
    const j = funding!.json as Record<string, any>;
    const rows = Array.isArray(j.data) ? j.data : Array.isArray(j.history) ? j.history : Array.isArray(j) ? j : [];
    const last = rows.length ? rows[rows.length - 1] : j;
    out.fundingRate = n(last?.fundingRate ?? last?.funding_rate ?? last?.rate ?? j.fundingRate);
  }
  return out;
}

export interface TriggerDecision {
  action: "buy" | "sell" | "hold";
  reason: string;
  sizeUsd: number;
  score: Decision | null;
  candidate: { netFlowUsd: number; direction: 1 | -1; normalizedScore: number | undefined; scoreFrom: string } | null;
  market: MarketRead;
  usedData: string[];
}

export function decide(event: SwapEvent, bought: Bought[], watchedPool: string, o: { netflowSaturationUsd: number }): TriggerDecision {
  const market = readMarket(bought, watchedPool);
  const usedData = bought.filter((b) => b.record.verdict === "as_described").map((b) => `${b.key}: ${b.record.host}${new URL(b.record.url).pathname}`);
  const hold = (reason: string): TriggerDecision => ({ action: "hold", reason, sizeUsd: 0, score: null, candidate: null, market, usedData });

  if (!bought.length) return hold("no data bought");
  const failed = bought.filter((b) => b.record.verdict !== "as_described");
  if (failed.length) {
    return hold(`content check not passed: ${failed.map((b) => `${b.key} (${b.record.verdict}: ${b.record.verdict_reason.slice(0, 80)})`).join("; ")}`);
  }
  if (!market.priceUsd) return hold("no WETH price in the data");

  let normalizedScore: number | undefined;
  let scoreFrom = "none (flow only)";
  const p = market.pool;
  if (p && p.buysH1 !== null && p.sellsH1 !== null && p.buysH1 + p.sellsH1 > 0) {
    const share = p.buysH1 / (p.buysH1 + p.sellsH1);
    const along = event.direction > 0 ? share : 1 - share;
    normalizedScore = Math.max(0, Math.min(1, (along - 0.5) * 2));
    scoreFrom = `h1 ${event.direction > 0 ? "buy" : "sell"} share ${(along * 100).toFixed(1)}% (${p.buysH1} buys / ${p.sellsH1} sells)`;
  }
  const candidate = { netFlowUsd: event.direction * event.usd, direction: event.direction, normalizedScore, scoreFrom };
  const d = scoreSmartMoney(candidate, { netflowSaturationUsd: o.netflowSaturationUsd });
  const why =
    `Mode A score ${d.score} (flow ${d.breakdown.flowComponent} × ${SCORING.W_FLOW} + market ${d.breakdown.scoreComponent} × ${SCORING.W_SCORE}; ` +
    `buy at |score| ≥ ${SCORING.BUY_THRESHOLD}) | trigger ${event.direction > 0 ? "USDC→WETH" : "WETH→USDC"} $${Math.round(event.usd).toLocaleString("en-US")} ` +
    `(saturates at $${o.netflowSaturationUsd.toLocaleString("en-US")}) | ${scoreFrom} | WETH $${market.priceUsd} (${market.priceFrom})`;
  if (d.action === "SKIP") return { action: "hold", reason: `SKIP: ${why}`, sizeUsd: 0, score: d, candidate, market, usedData };
  return { action: d.direction === "long" ? "buy" : "sell", reason: `BUY ${d.direction}: ${why}`, sizeUsd: d.sizeUsdProposal, score: d, candidate, market, usedData };
}
