/**
 * Uniswap v3 Swap logs of the watched pools → swap events.
 *
 * For a USDC/WETH pool on Base token0 is WETH and token1 is USDC (0x4200… <
 * 0x8335…), so `amount1` is the USDC side: positive means USDC went into the
 * pool, i.e. someone bought WETH (+1); negative, someone sold WETH (-1).
 */
import { V3_SWAP_TOPIC } from "./config";

export interface SwapEvent {
  source: "chain" | "manual";
  pool: string;
  tx: string;
  /** USDC side of the swap, USD. */
  usd: number;
  /** +1: WETH bought from the pool (USDC in); -1: WETH sold into it (USDC out). */
  direction: 1 | -1;
  block?: number | null;
}

/** An eth_getLogs entry, as far as it is read here. */
export interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  transactionHash: string;
  blockNumber: string;
}

/** int256 from a 32-byte hex word. */
function int256(word: string): bigint {
  const v = BigInt("0x" + word);
  return v >= 1n << 255n ? v - (1n << 256n) : v;
}

/** amount0, amount1 of a v3 Swap log's data. */
export function decodeV3Swap(data: string): { amount0: bigint; amount1: bigint } | null {
  const d = data.replace(/^0x/, "");
  if (d.length < 128) return null;
  return { amount0: int256(d.slice(0, 64)), amount1: int256(d.slice(64, 128)) };
}

/** Swap events in the logs on the watched pools, one per transaction (its largest), largest first. */
export function swapEventsFromLogs(logs: RpcLog[], pools: string[]): SwapEvent[] {
  const watch = new Set(pools.map((p) => p.toLowerCase()));
  const byTx = new Map<string, SwapEvent>();
  for (const l of logs) {
    if (String(l.topics?.[0] ?? "").toLowerCase() !== V3_SWAP_TOPIC) continue;
    const pool = String(l.address ?? "").toLowerCase();
    if (!watch.has(pool)) continue;
    const s = decodeV3Swap(String(l.data ?? ""));
    if (!s || s.amount1 === 0n) continue;
    const e: SwapEvent = {
      source: "chain",
      pool,
      tx: String(l.transactionHash),
      usd: Number(s.amount1 < 0n ? -s.amount1 : s.amount1) / 1e6,
      direction: s.amount1 > 0n ? 1 : -1,
      block: l.blockNumber ? Number(l.blockNumber) : null,
    };
    const cur = byTx.get(e.tx);
    if (!cur || e.usd > cur.usd) byTx.set(e.tx, e);
  }
  return [...byTx.values()].sort((a, b) => b.usd - a.usd);
}
