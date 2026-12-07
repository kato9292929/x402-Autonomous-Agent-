/**
 * KyberSwap Aggregator on Base (https://aggregator-api.kyberswap.com/base),
 * used when Uniswap's Trading API has no route for a token. It routes across
 * Base DEXes, Aerodrome included (where most tokenized stocks and trending
 * pools trade). No API key.
 *
 *   GET  /api/v1/routes        the best route for an exact input
 *   POST /api/v1/route/build   calldata for the router (slippage in bps)
 *
 * Sent the same way as a Uniswap swap: an ERC-20 approve of the exact amount
 * to the router when the allowance is short, then the router calldata, both as
 * Circle contract executions from the one wallet, each confirmed by Circle's
 * state and the Base receipt. A dry run stops after the build (and builds
 * without gas estimation when the allowance is not there yet).
 */
import { contractExecution, waitForTransaction } from "./circle";
import { erc20Balance, readReceipt, rpc } from "./chain";
import { USDC, WETH } from "./config";
import type { SwapDeps, SwapRecord, TokenSwapPlan } from "./swap";

export const KYBER_API = "https://aggregator-api.kyberswap.com/base/api/v1";

export interface KyberRoute {
  routeSummary: Record<string, any> & { amountIn: string; amountOut: string; gasUsd?: string; route?: Array<Array<{ exchange?: string }>> };
  routerAddress: string;
}

export interface KyberBuilt {
  amountIn: string;
  amountOut: string;
  gasUsd?: string;
  data: string;
  routerAddress: string;
  transactionValue?: string;
}

/**
 * Pacing: without an API key KyberSwap answers 429 to bursts (about 20 quick
 * calls, measured 2026-12-07); one call a second never hit it. Calls are spaced
 * by PACE_MS and a 429 is retried twice after a pause.
 */
let PACE_MS = 1_100;
let RETRY_MS = 3_000;
let nextAt = 0;
export function setKyberPacingForTest(paceMs: number, retryMs = 0): void {
  PACE_MS = paceMs;
  RETRY_MS = retryMs;
  nextAt = 0;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call<T>(f: typeof fetch, url: string, init?: RequestInit): Promise<T> {
  let r: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = nextAt - Date.now();
    nextAt = Math.max(Date.now(), nextAt) + PACE_MS;
    if (wait > 0) await sleep(wait);
    r = await f(url, {
      ...init,
      // A generic client name (KyberSwap asks for one); nothing that identifies the operator.
      headers: { Accept: "application/json", "x-client-id": "autonomous-agent", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status !== 429) break;
    await sleep(RETRY_MS * (attempt + 1));
  }
  const text = await r!.text();
  let j: { code?: number; message?: string; data?: T };
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`[KYBER] HTTP ${r!.status} ${text.slice(0, 200)}`);
  }
  if (!r!.ok || j.code !== 0 || !j.data) throw new Error(`[KYBER] ${j.code ?? r!.status} ${String(j.message ?? text).slice(0, 200)}`);
  return j.data;
}

export const routes = (a: { tokenIn: string; tokenOut: string; amountIn: string }, f: typeof fetch = fetch) =>
  call<KyberRoute>(f, `${KYBER_API}/routes?tokenIn=${a.tokenIn}&tokenOut=${a.tokenOut}&amountIn=${a.amountIn}`);

export const build = (a: { route: KyberRoute; wallet: string; slippagePct: number; estimateGas: boolean }, f: typeof fetch = fetch) =>
  call<KyberBuilt>(f, `${KYBER_API}/route/build`, {
    method: "POST",
    body: JSON.stringify({
      routeSummary: a.route.routeSummary,
      sender: a.wallet,
      recipient: a.wallet,
      slippageTolerance: Math.round(a.slippagePct * 100),
      deadline: Math.floor(Date.now() / 1000) + 600,
      enableGasEstimation: a.estimateGas,
    }),
  });

/** The DEXes a route goes through, e.g. "aero-cl+uniswap-v4-fee". */
export const routeString = (r: KyberRoute["routeSummary"]) => [...new Set((r.route ?? []).flat().map((h) => h.exchange).filter(Boolean))].join("+") || null;

const pad = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");

export async function allowance(rpcUrl: string, token: string, owner: string, spender: string, f?: typeof fetch): Promise<bigint> {
  return BigInt((await rpc<string>(rpcUrl, "eth_call", [{ to: token, data: "0xdd62ed3e" + pad(owner) + pad(spender) }, "latest"], f)) || "0x0");
}

export const approveData = (spender: string, amount: bigint) => "0x095ea7b3" + pad(spender) + amount.toString(16).padStart(64, "0");

const name = (t: string) => (t.toLowerCase() === USDC.toLowerCase() ? "USDC" : t.toLowerCase() === WETH.toLowerCase() ? "WETH" : t);

/** One swap through KyberSwap, recorded in the same shape as a Uniswap swap (venue "kyber"). */
export async function executeKyberSwap(plan: TokenSwapPlan, d: SwapDeps): Promise<SwapRecord> {
  const f = d.fetchImpl ?? fetch;
  const now = d.now ?? Date.now;
  const slippagePct = plan.slippagePct ?? d.slippagePct;
  const { tokenIn, tokenOut, amountIn } = plan;
  const rec: SwapRecord = {
    side: plan.side, tokenIn, tokenOut, amountIn: amountIn.toString(), usd: plan.usd, dryRun: d.dryRun, venue: "kyber",
    approval: { needed: false, sent: false }, permitSigned: false, notes: [],
  };
  try {
    if (amountIn <= 0n) throw new Error("amount rounds to zero");
    const bal = await erc20Balance(d.rpcUrl, tokenIn, d.wallet, f);
    if (bal < amountIn) {
      if (d.dryRun) rec.notes.push(`balance ${bal} < ${amountIn}: a live run would stop here`);
      else throw new Error(`balance ${bal} of ${name(tokenIn)} is below ${amountIn}`);
    }
    // 1. Route.
    const route = await routes({ tokenIn, tokenOut, amountIn: amountIn.toString() }, f);
    const quotedAt = now();
    // 2. Allowance for the router (exact amount).
    const have = await allowance(d.rpcUrl, tokenIn, d.wallet, route.routerAddress, f);
    if (have < amountIn) {
      rec.approval.needed = true;
      if (!d.dryRun) {
        const sent = await contractExecution(d.creds, { walletId: d.walletId, contractAddress: tokenIn, callData: approveData(route.routerAddress, amountIn), valueWei: "0" }, f);
        rec.approval.circleId = sent.id;
        const done = await waitForTransaction(d.creds, sent.id, { ...d.waitOpts, fetchImpl: f });
        rec.approval.state = done.state;
        rec.approval.tx = done.txHash ?? null;
        if (!done.txHash || !["COMPLETE", "CONFIRMED"].includes(done.state)) throw new Error(`approval not confirmed: ${done.state} ${done.errorReason ?? ""}`);
        const rcpt = await readReceipt(d.rpcUrl, done.txHash, d.wallet, f);
        if (rcpt) rec.approval.gasEth = Number(rcpt.gasWei) / 1e18;
        if (!rcpt?.ok) throw new Error(`approval reverted on chain (${done.txHash})`);
        rec.approval.sent = true;
      }
    }
    // 3. Build: simulated (gas estimation) whenever the allowance is in place.
    const canEstimate = !rec.approval.needed || rec.approval.sent;
    if (!canEstimate) rec.notes.push("built without gas estimation: the router has no allowance yet (a live run approves first)");
    let fresh = route;
    if (now() - quotedAt > d.quoteMaxAgeMs) fresh = await routes({ tokenIn, tokenOut, amountIn: amountIn.toString() }, f);
    const built = await build({ route: fresh, wallet: d.wallet, slippagePct, estimateGas: canEstimate }, f);
    const minOut = (BigInt(built.amountOut) * BigInt(Math.round((100 - slippagePct) * 100))) / 10_000n;
    rec.quote = {
      routing: "KYBER",
      amountOut: built.amountOut,
      minOut: minOut.toString(),
      priceImpact: null,
      gasFeeUsd: built.gasUsd != null ? Number(built.gasUsd) : fresh.routeSummary.gasUsd != null ? Number(fresh.routeSummary.gasUsd) : null,
      route: routeString(fresh.routeSummary),
      quotedAt: new Date(quotedAt).toISOString(),
      requotes: fresh === route ? 0 : 1,
      transferFeeBps: null,
    };
    if (!built.data || built.data === "0x") throw new Error("[KYBER] build returned no calldata");
    rec.calldata = { to: built.routerAddress, bytes: (built.data.length - 2) / 2, valueWei: BigInt(built.transactionValue || "0").toString() };
    if (d.dryRun) return rec;

    // 4. Send the router calldata unchanged; 5. Circle's state, then the receipt.
    const sent = await contractExecution(d.creds, { walletId: d.walletId, contractAddress: built.routerAddress, callData: built.data, valueWei: built.transactionValue || "0" }, f);
    rec.circle = { id: sent.id, state: sent.state };
    const done = await waitForTransaction(d.creds, sent.id, { ...d.waitOpts, fetchImpl: f });
    rec.circle = { id: sent.id, state: done.state, txHash: done.txHash ?? null, error: done.errorReason ?? null };
    if (!done.txHash) throw new Error(`swap not confirmed by Circle: ${done.state} ${done.errorReason ?? ""}`);
    const rcpt = await readReceipt(d.rpcUrl, done.txHash, d.wallet, f);
    if (!rcpt) throw new Error(`no receipt yet for ${done.txHash}`);
    rec.receipt = {
      ok: rcpt.ok,
      block: rcpt.block,
      gasEth: Number(rcpt.gasWei) / 1e18,
      amountIn: (rcpt.sent[tokenIn.toLowerCase()] ?? 0n).toString(),
      amountOut: (rcpt.received[tokenOut.toLowerCase()] ?? 0n).toString(),
    };
    if (!rcpt.ok) throw new Error(`swap reverted on chain (${done.txHash})`);
    return rec;
  } catch (err) {
    rec.error = String(err instanceof Error ? err.message : err).slice(0, 400);
    return rec;
  }
}
