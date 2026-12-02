/** Base reads over JSON-RPC: receipts, balances, the pool's spot price. */

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export async function rpc<T>(url: string, method: string, params: unknown[], fetchImpl: typeof fetch = fetch): Promise<T> {
  const r = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message ?? "rpc error"}`);
  return j.result as T;
}

const pad = (addr: string) => addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");

export async function erc20Balance(url: string, token: string, owner: string, fetchImpl?: typeof fetch): Promise<bigint> {
  const r = await rpc<string>(url, "eth_call", [{ to: token, data: "0x70a08231" + pad(owner) }, "latest"], fetchImpl);
  return BigInt(r || "0x0");
}

export async function ethBalance(url: string, owner: string, fetchImpl?: typeof fetch): Promise<bigint> {
  return BigInt(await rpc<string>(url, "eth_getBalance", [owner, "latest"], fetchImpl));
}

/**
 * WETH price in USDC from a v3 pool's slot0 (token0 WETH 18 decimals, token1
 * USDC 6): (sqrtPriceX96 / 2^96)^2 × 10^12. Free: no x402 call.
 */
export async function poolPriceUsd(url: string, pool: string, fetchImpl?: typeof fetch): Promise<number> {
  const r = await rpc<string>(url, "eth_call", [{ to: pool, data: "0x3850c7bd" }, "latest"], fetchImpl);
  const sqrt = BigInt("0x" + r.replace(/^0x/, "").slice(0, 64));
  const q = Number(sqrt) / 2 ** 96;
  return q * q * 1e12;
}

export interface ReceiptRead {
  ok: boolean;
  block: number;
  gasWei: bigint;
  /** ERC-20 amounts received by `owner` in this tx, by token (lowercase). */
  received: Record<string, bigint>;
  /** ERC-20 amounts sent by `owner` in this tx, by token (lowercase). */
  sent: Record<string, bigint>;
}

export async function readReceipt(url: string, txHash: string, owner: string, fetchImpl?: typeof fetch): Promise<ReceiptRead | null> {
  const r = await rpc<any>(url, "eth_getTransactionReceipt", [txHash], fetchImpl);
  if (!r) return null;
  const me = pad(owner);
  const received: Record<string, bigint> = {};
  const sent: Record<string, bigint> = {};
  for (const l of r.logs ?? []) {
    if (String(l.topics?.[0]).toLowerCase() !== TRANSFER_TOPIC || l.topics.length < 3) continue;
    const token = String(l.address).toLowerCase();
    const amt = BigInt(l.data && l.data !== "0x" ? l.data : "0x0");
    if (String(l.topics[2]).toLowerCase().replace(/^0x/, "") === me) received[token] = (received[token] ?? 0n) + amt;
    if (String(l.topics[1]).toLowerCase().replace(/^0x/, "") === me) sent[token] = (sent[token] ?? 0n) + amt;
  }
  return {
    ok: r.status === "0x1",
    block: Number(r.blockNumber),
    gasWei: BigInt(r.gasUsed ?? "0x0") * BigInt(r.effectiveGasPrice ?? "0x0"),
    received,
    sent,
  };
}
