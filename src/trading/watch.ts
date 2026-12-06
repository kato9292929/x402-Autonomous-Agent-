/**
 * The trigger: once a minute the Railway server reads the watched pools' Swap
 * logs since its last look (Base public RPC, eth_getLogs) and wakes the agent
 * on the largest swap of at least TRADING_MIN_EVENT_USD. No webhook service:
 * two RPC calls a minute, free. The swap that wakes it is an on-chain event at
 * most a minute old.
 *
 *   - Inside the cooldown no logs are read; the position just moves on.
 *   - After a gap longer than MAX_RANGE blocks (a restart, an RPC outage) it
 *     starts again from the last minute instead of waking on stale swaps.
 *   - The position is kept in Upstash, so a restart does not re-read.
 */
import { settings, V3_SWAP_TOPIC } from "./config";
import { swapEventsFromLogs, type RpcLog, type SwapEvent } from "./swaps";
import * as state from "./state";

/** eth_getLogs span the public RPC answers (Base ≈ 5 blocks a second). */
export const MAX_RANGE = 9_000;
/** Where a fresh start (or a long gap) begins: about the last minute. */
export const START_BACK = 300;

export interface WatchStatus {
  at: string;
  fromBlock: number | null;
  toBlock: number;
  /** Swap logs read, swaps at or above the threshold. */
  swaps: number;
  large: number;
  maxUsd: number | null;
  result: string;
  error?: string;
}

type Rpc = <T>(method: string, params: unknown[]) => Promise<T>;

const rpcOver =
  (url: string, fetchImpl: typeof fetch = fetch): Rpc =>
  async <T>(method: string, params: unknown[]): Promise<T> => {
    const r = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json()) as { result?: T; error?: { message?: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message ?? "rpc error"}`);
    return j.result as T;
  };

const hex = (n: number) => "0x" + n.toString(16);

/**
 * One look at the chain. `wake` is the agent's accept() (passed in so this
 * file stays free of the agent and can be tested on its own).
 */
export async function watchTick(
  wake: (e: SwapEvent) => Promise<{ accepted: boolean; reason: string }>,
  o: { rpc?: Rpc; now?: number } = {}
): Promise<WatchStatus> {
  const cfg = settings();
  const rpc = o.rpc ?? rpcOver(cfg.baseRpc);
  const now = o.now ?? Date.now();
  const at = new Date(now).toISOString();
  const head = Number(await rpc<string>("eth_blockNumber", []));
  const lastRaw = await state.getString("trading:watch:last_block");
  const last = lastRaw ? Number(lastRaw) : null;
  let from = last === null || head - last > MAX_RANGE ? head - START_BACK : last + 1;
  const save = async (s: WatchStatus) => {
    await state.setString("trading:watch:last_block", String(s.toBlock));
    await state.setString("trading:watch:status", JSON.stringify(s), 7 * 86_400);
    return s;
  };
  if (from > head) return save({ at, fromBlock: null, toBlock: head, swaps: 0, large: 0, maxUsd: null, result: "no new block" });

  // Inside the cooldown nothing would be accepted: skip the logs, move on.
  const lastTrigger = await state.getString("trading:last_trigger");
  if (lastTrigger && now - Date.parse(lastTrigger) < cfg.cooldownMs) {
    return save({ at, fromBlock: from, toBlock: head, swaps: 0, large: 0, maxUsd: null, result: `cooldown (last trigger ${lastTrigger})` });
  }

  const logs = await rpc<RpcLog[]>("eth_getLogs", [{ address: cfg.pools, topics: [V3_SWAP_TOPIC], fromBlock: hex(from), toBlock: hex(head) }]);
  const events = swapEventsFromLogs(logs ?? [], cfg.pools);
  const large = events.filter((e) => e.usd >= cfg.minEventUsd);
  const base = { at, fromBlock: from, toBlock: head, swaps: events.length, large: large.length, maxUsd: events[0]?.usd ?? null };
  if (!large.length) return save({ ...base, result: `no swap ≥ $${cfg.minEventUsd}` });
  const r = await wake(large[0]);
  return save({ ...base, result: r.accepted ? `run started on ${large[0].tx}` : r.reason });
}

export async function watchStatus(): Promise<{ lastBlock: number | null; last: WatchStatus | null }> {
  const lb = await state.getString("trading:watch:last_block");
  const s = await state.getString("trading:watch:status");
  return { lastBlock: lb ? Number(lb) : null, last: s ? (JSON.parse(s) as WatchStatus) : null };
}

let running = false;
/** The minute loop's body: one tick at a time, errors kept in the status. */
export async function watchOnce(wake: (e: SwapEvent) => Promise<{ accepted: boolean; reason: string }>): Promise<void> {
  if (running) return;
  running = true;
  try {
    await watchTick(wake);
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
    console.warn(`[TRADING] watch: ${msg}`);
    await state
      .setString("trading:watch:status", JSON.stringify({ at: new Date().toISOString(), fromBlock: null, toBlock: 0, swaps: 0, large: 0, maxUsd: null, result: "error", error: msg }), 7 * 86_400)
      .catch(() => {});
  } finally {
    running = false;
  }
}
