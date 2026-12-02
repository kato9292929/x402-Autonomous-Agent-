/**
 * Alchemy webhooks: signature check and the swap events they carry.
 *
 *   X-Alchemy-Signature = hex(HMAC-SHA256(signing key, raw body))
 *
 * Two payload kinds are read:
 *   - GRAPHQL (Custom Webhook): Uniswap v3 Swap logs of the watched pools,
 *     filtered by Alchemy on pool address + Swap topic0. The preferred setup.
 *   - ADDRESS_ACTIVITY: token transfers in and out of the watched pools; the
 *     USDC leg of each transaction gives the size and the side.
 * For a USDC/WETH pool on Base token0 is WETH and token1 is USDC (0x4200… <
 * 0x8335…), so USDC flowing into the pool means someone bought WETH.
 */
import { USDC, V3_SWAP_TOPIC } from "./config";

export interface SwapEvent {
  source: "alchemy" | "manual";
  pool: string;
  tx: string;
  /** USDC side of the swap, USD. */
  usd: number;
  /** +1: WETH bought from the pool (USDC in); -1: WETH sold into it (USDC out). */
  direction: 1 | -1;
  block?: number | null;
}

const enc = new TextEncoder();
const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hmacHex(key: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(body)));
}

/** Constant-time comparison of two hex strings. */
function sameHex(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

export async function verifyAlchemySignature(rawBody: string, signature: string | null, signingKey: string | undefined): Promise<boolean> {
  if (!signature || !signingKey) return false;
  return sameHex(await hmacHex(signingKey, rawBody), signature.trim());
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

function fromSwapLog(pool: string, tx: string, data: string, block: number | null): SwapEvent | null {
  const s = decodeV3Swap(data);
  if (!s || s.amount1 === 0n) return null;
  const usd = Number(s.amount1 < 0n ? -s.amount1 : s.amount1) / 1e6;
  return { source: "alchemy", pool, tx, usd, direction: s.amount1 > 0n ? 1 : -1, block };
}

/**
 * The swap events in a webhook payload on the watched pools, one per
 * transaction (the largest USDC leg when a transaction has several).
 */
export function parseAlchemy(payload: any, pools: string[]): SwapEvent[] {
  const watch = new Set(pools.map((p) => p.toLowerCase()));
  const out: SwapEvent[] = [];
  const type = String(payload?.type ?? "");
  const ev = payload?.event ?? {};

  if (type === "GRAPHQL" || ev?.data?.block) {
    const block = ev?.data?.block ?? {};
    const num = block.number != null ? Number(block.number) : null;
    for (const l of block.logs ?? []) {
      const topics: string[] = l.topics ?? [];
      if (String(topics[0] ?? "").toLowerCase() !== V3_SWAP_TOPIC) continue;
      const pool = String(l.account?.address ?? l.address ?? "").toLowerCase();
      if (!watch.has(pool)) continue;
      const tx = String(l.transaction?.hash ?? l.transactionHash ?? "");
      const e = fromSwapLog(pool, tx, String(l.data ?? ""), num);
      if (e) out.push(e);
    }
  } else if (type === "ADDRESS_ACTIVITY" || Array.isArray(ev?.activity)) {
    const byTx = new Map<string, SwapEvent>();
    for (const a of ev.activity ?? []) {
      // A Swap log carried along with the transfer is the most exact source.
      const log = a.log;
      if (log && String(log.topics?.[0] ?? "").toLowerCase() === V3_SWAP_TOPIC && watch.has(String(log.address ?? "").toLowerCase())) {
        const e = fromSwapLog(String(log.address).toLowerCase(), String(log.transactionHash ?? a.hash), String(log.data ?? ""), a.blockNum ? Number(a.blockNum) : null);
        if (e) byTx.set(e.tx, e);
        continue;
      }
      const token = String(a.rawContract?.address ?? "").toLowerCase();
      if (token !== USDC.toLowerCase()) continue;
      const from = String(a.fromAddress ?? "").toLowerCase();
      const to = String(a.toAddress ?? "").toLowerCase();
      const pool = watch.has(to) ? to : watch.has(from) ? from : null;
      if (!pool) continue;
      const raw = a.rawContract?.rawValue ? Number(BigInt(a.rawContract.rawValue)) / 1e6 : Number(a.value);
      if (!(raw > 0)) continue;
      const e: SwapEvent = { source: "alchemy", pool, tx: String(a.hash), usd: raw, direction: pool === to ? 1 : -1, block: a.blockNum ? Number(a.blockNum) : null };
      const cur = byTx.get(e.tx);
      if (!cur || e.usd > cur.usd) byTx.set(e.tx, e);
    }
    out.push(...byTx.values());
  }
  // One per transaction, largest first.
  const seen = new Map<string, SwapEvent>();
  for (const e of out) {
    const cur = seen.get(e.tx);
    if (!cur || e.usd > cur.usd) seen.set(e.tx, e);
  }
  return [...seen.values()].sort((a, b) => b.usd - a.usd);
}

/** The GraphQL query for the Custom Webhook: Swap logs of the watched pools. */
export function graphqlQuery(pools: string[]): string {
  return `{ block { number logs(filter: { addresses: [${pools.map((p) => `"${p}"`).join(", ")}], topics: ["${V3_SWAP_TOPIC}"] }) { data topics index account { address } transaction { hash } } } }`;
}
