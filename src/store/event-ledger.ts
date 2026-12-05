/**
 * Autonomous Trading — one P&L for AA's Base wallet (0xAE7C…), which both pays
 * for the data over x402 and trades.
 *
 *   net = trade P&L (realized + unrealized) − x402 data − gas − Claude
 *
 * - x402 data: what each trigger paid for its research, from the x402 wallet
 *   (0xAE7C…). The 06:00 purchases paid from the same wallet are not trading
 *   costs and are not counted here.
 * - gas: the wallet's approval and swap transactions, in ETH at the price of the run.
 * - Claude: tokens × list price of the model that answered (CLAUDE_USD_PER_MTOK).
 * - trade P&L: WETH bought and sold by the wallet, average-cost basis;
 *   realized on sells, unrealized on what is held, at the current pool price.
 *   WETH sold that this side did not buy is valued at the run's market price.
 *
 * Live runs (swaps sent) and dry runs (quoted, signed, not sent: paper fills
 * from the quote, paper gas from the quote's gas estimate) are kept apart;
 * each side's net uses its own costs. Data and Claude are real money in both.
 */
import type { EventRunRecord } from "./event-store";

/** Anthropic list prices, USD per million tokens [input, output] (2026-11). */
export const CLAUDE_USD_PER_MTOK: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-opus-4-8": [5, 25],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
};

export interface RunAccounting {
  runId: string;
  at: string;
  dryRun: boolean;
  dataUsd: number;
  gasUsd: number;
  claudeUsd: number | null;
  /** P&L realized by this run's swap (a sell against the average cost). */
  realizedUsd: number;
  /** This run's costs, signed: −(data + gas + Claude). */
  costsUsd: number;
}

export interface Side {
  runs: number;
  swaps: number;
  dataUsd: number;
  gasUsd: number;
  claudeUsd: number;
  realizedUsd: number;
  /** WETH held from this side's swaps, its cost, and its value now. */
  wethHeld: number;
  costBasisUsd: number;
  unrealizedUsd: number | null;
  tradeUsd: number | null;
  netUsd: number | null;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function claudeCostUsd(llm: EventRunRecord["decision"]["llm"] | null | undefined): number | null {
  if (!llm?.usage) return llm ? 0 : null;
  const price = CLAUDE_USD_PER_MTOK[llm.modelServed ?? llm.modelRequested];
  if (!price) return null;
  return (llm.usage.inputTokens * price[0] + llm.usage.outputTokens * price[1]) / 1e6;
}

/** Fill of a run's swap: live from the receipt, paper from the quote. */
function fill(run: EventRunRecord): { weth: number; usdc: number; side: "buy" | "sell"; gasEth: number; gasUsdQuoted: number | null } | null {
  const s = run.swap;
  if (!s || s.error) return null;
  const buy = s.side === "buy";
  if (!run.dryRun) {
    if (!s.receipt?.ok) return null;
    const inn = Number(BigInt(s.receipt.amountIn));
    const out = Number(BigInt(s.receipt.amountOut));
    return {
      side: s.side,
      weth: (buy ? out : inn) / 1e18,
      usdc: (buy ? inn : out) / 1e6,
      gasEth: s.receipt.gasEth + (s.approval?.gasEth ?? 0),
      gasUsdQuoted: null,
    };
  }
  if (!s.quote?.amountOut) return null;
  const inn = Number(BigInt(s.amountIn));
  const out = Number(BigInt(s.quote.amountOut));
  return { side: s.side, weth: (buy ? out : inn) / 1e18, usdc: (buy ? inn : out) / 1e6, gasEth: 0, gasUsdQuoted: s.quote.gasFeeUsd ?? null };
}

const emptySide = (): Side => ({ runs: 0, swaps: 0, dataUsd: 0, gasUsd: 0, claudeUsd: 0, realizedUsd: 0, wethHeld: 0, costBasisUsd: 0, unrealizedUsd: null, tradeUsd: null, netUsd: null });

/**
 * Per-run accounting (oldest first) and the two sides' totals.
 * `priceNow` is WETH in USD now (the watched pool); without it unrealized is unknown.
 */
export function buildLedger(runs: EventRunRecord[], priceNow: number | null): { runs: RunAccounting[]; live: Side; paper: Side } {
  const live = emptySide();
  const paper = emptySide();
  const rows: RunAccounting[] = [];
  for (const run of [...runs].sort((a, b) => (a.at < b.at ? -1 : 1))) {
    const side = run.dryRun ? paper : live;
    side.runs++;
    const dataUsd = (run.research?.spentUsd ?? 0) + (run.research?.pendingUsd ?? 0);
    const claudeUsd = claudeCostUsd(run.decision?.llm);
    const price = run.swap?.fillPriceUsd ?? run.decision?.market?.priceUsd ?? priceNow ?? 0;
    let gasUsd = 0;
    let realizedUsd = 0;
    const f = fill(run);
    if (f) {
      side.swaps++;
      gasUsd = f.gasUsdQuoted ?? f.gasEth * price;
      if (f.side === "buy") {
        side.wethHeld += f.weth;
        side.costBasisUsd += f.usdc;
      } else {
        // Average-cost basis of what this side bought; WETH sold beyond that (not bought by
        // this side) is valued at the run's market price, so only the fill's difference counts.
        const fromHeld = Math.min(f.weth, side.wethHeld);
        const basis = (side.wethHeld > 0 ? (side.costBasisUsd / side.wethHeld) * fromHeld : 0) + (f.weth - fromHeld) * price;
        realizedUsd = f.usdc - basis;
        side.wethHeld = Math.max(0, side.wethHeld - f.weth);
        side.costBasisUsd = Math.max(0, side.costBasisUsd - basis);
      }
    }
    side.dataUsd += dataUsd;
    side.gasUsd += gasUsd;
    side.claudeUsd += claudeUsd ?? 0;
    side.realizedUsd += realizedUsd;
    rows.push({ runId: run.id, at: run.at, dryRun: run.dryRun, dataUsd: r6(dataUsd), gasUsd: r6(gasUsd), claudeUsd: claudeUsd === null ? null : r6(claudeUsd), realizedUsd: r6(realizedUsd), costsUsd: r6(-(dataUsd + gasUsd + (claudeUsd ?? 0))) });
  }
  for (const s of [live, paper]) {
    s.unrealizedUsd = priceNow === null ? null : r6(s.wethHeld * priceNow - s.costBasisUsd);
    s.tradeUsd = s.unrealizedUsd === null ? null : r6(s.realizedUsd + s.unrealizedUsd);
    s.netUsd = s.tradeUsd === null ? null : r6(s.tradeUsd - s.dataUsd - s.gasUsd - s.claudeUsd);
    for (const k of ["dataUsd", "gasUsd", "claudeUsd", "realizedUsd", "wethHeld", "costBasisUsd"] as const) s[k] = r6(s[k]);
  }
  return { runs: rows, live, paper };
}
