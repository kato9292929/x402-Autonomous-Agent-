/**
 * One swap on Base, within the caps: USDC ⇄ WETH (V1, executeSwap) or USDC ⇄ any
 * token (V2 trending, executeTokenSwap):
 *   1. check_approval   2. approval tx via Circle (if needed; not in a dry run)
 *   3. /quote           4. Permit2 signature (Circle sign typed data)
 *   5. /swap            6. send /swap's data as callData, value as amount
 *   7. confirmed by both Circle's state and the Base receipt
 * A dry run stops after step 5: quoted, signed, calldata in hand, nothing sent.
 */
import type { ClientEvmSigner } from "@x402/evm";
import { CHAIN_ID, USDC, WETH } from "./config";
import * as uni from "./uniswap";
import { contractExecution, waitForTransaction, type CircleCreds } from "./circle";
import { erc20Balance, readReceipt } from "./chain";

export interface SwapPlan {
  side: "buy" | "sell";
  /** USD notional to swap. */
  usd: number;
  /** WETH price (USD) used to size a sell. */
  priceUsd: number;
}

export interface TokenSwapPlan {
  side: "buy" | "sell";
  tokenIn: string;
  tokenOut: string;
  /** Raw units of tokenIn. */
  amountIn: bigint;
  /** USD notional, for the record. */
  usd: number;
  /** Overrides the deps' slippage (the trending path uses its own). */
  slippagePct?: number;
}

export interface SwapRecord {
  side: "buy" | "sell";
  /** Where it was routed: Uniswap's Trading API (default) or the KyberSwap aggregator. */
  venue?: "uniswap" | "kyber" | "jupiter";
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  usd: number;
  dryRun: boolean;
  approval: { needed: boolean; sent: boolean; tx?: string | null; circleId?: string | null; state?: string | null; gasEth?: number | null };
  quote?: { requestId?: string; routing: string; amountOut?: string; minOut?: string | null; priceImpact?: number | null; gasFeeUsd?: number | null; route?: string | null; quotedAt: string; requotes: number; transferFeeBps?: { buy: number; sell: number } | null };
  permitSigned: boolean;
  calldata?: { to: string; bytes: number; valueWei: string };
  circle?: { id: string; state: string; txHash?: string | null; error?: string | null };
  receipt?: { ok: boolean; block: number; gasEth: number; amountIn: string; amountOut: string } | null;
  /** Filled price: USD per WETH. */
  fillPriceUsd?: number | null;
  /** Observations that did not stop the step (dry run only). */
  notes: string[];
  error?: string;
}

export interface SwapDeps {
  creds: CircleCreds;
  walletId: string;
  wallet: string;
  signer: ClientEvmSigner;
  uniswapKey: string;
  rpcUrl: string;
  slippagePct: number;
  quoteMaxAgeMs: number;
  dryRun: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  waitOpts?: Parameters<typeof waitForTransaction>[2];
}

const toUnits = (x: number, decimals: number) => BigInt(Math.floor(x * 10 ** Math.min(decimals, 12))) * 10n ** BigInt(Math.max(0, decimals - 12));

export { toUnits };

/** V1: USDC ⇄ WETH, sized in USD; the fill is priced in USD per WETH. */
export async function executeSwap(plan: SwapPlan, d: SwapDeps): Promise<SwapRecord> {
  const buy = plan.side === "buy";
  const rec = await executeTokenSwap(
    {
      side: plan.side,
      tokenIn: buy ? USDC : WETH,
      tokenOut: buy ? WETH : USDC,
      amountIn: buy ? toUnits(plan.usd, 6) : toUnits(plan.usd / plan.priceUsd, 18),
      usd: plan.usd,
    },
    d
  );
  if (rec.receipt?.ok) {
    const weth = Number(BigInt(buy ? rec.receipt.amountOut : rec.receipt.amountIn)) / 1e18;
    const usdc = Number(BigInt(buy ? rec.receipt.amountIn : rec.receipt.amountOut)) / 1e6;
    rec.fillPriceUsd = weth > 0 ? usdc / weth : null;
  }
  return rec;
}

/** Any ERC-20 pair: tokenIn → tokenOut for a raw amount of tokenIn. */
export async function executeTokenSwap(plan: TokenSwapPlan, d: SwapDeps): Promise<SwapRecord> {
  const f = d.fetchImpl ?? fetch;
  const now = d.now ?? Date.now;
  const { tokenIn, tokenOut, amountIn } = plan;
  const slippagePct = plan.slippagePct ?? d.slippagePct;
  const rec: SwapRecord = {
    side: plan.side, tokenIn, tokenOut, amountIn: amountIn.toString(), usd: plan.usd, dryRun: d.dryRun, venue: "uniswap",
    approval: { needed: false, sent: false }, permitSigned: false, notes: [],
  };
  try {
    if (amountIn <= 0n) throw new Error("amount rounds to zero");
    // Never more than the wallet holds (a sell is sized from the price).
    const bal = await erc20Balance(d.rpcUrl, tokenIn, d.wallet, f);
    if (bal < amountIn) {
      if (d.dryRun) rec.notes.push(`balance ${bal} < ${amountIn}: a live run would stop here`);
      else throw new Error(`balance ${bal} of ${tokenIn === USDC ? "USDC" : tokenIn === WETH ? "WETH" : tokenIn} is below ${amountIn}`);
    }

    // 1–2. Permit2 allowance for the input token.
    const ap = await uni.checkApproval({ wallet: d.wallet, token: tokenIn, amount: amountIn.toString() }, d.uniswapKey, f);
    if (ap.approval) {
      rec.approval.needed = true;
      if (!d.dryRun) {
        const sent = await contractExecution(d.creds, { walletId: d.walletId, contractAddress: ap.approval.to, callData: ap.approval.data, valueWei: ap.approval.value }, f);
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

    // 3–5. Quote, sign, build — requoting when the quote is older than allowed by the time it is used.
    let q: uni.QuoteResponse | null = null;
    let quotedAt = 0;
    let built: uni.TxRequest | null = null;
    let signature: string | undefined;
    for (let attempt = 0; attempt < 3 && !built; attempt++) {
      q = await uni.quote({ wallet: d.wallet, tokenIn, tokenOut, amount: amountIn.toString(), slippagePct }, d.uniswapKey, f);
      quotedAt = now();
      if (q.routing !== "CLASSIC") throw new Error(`routing ${q.routing}: only CLASSIC is sent`);
      const impact = Number(q.quote?.priceImpact);
      if (Number.isFinite(impact) && impact > slippagePct) throw new Error(`price impact ${impact}% above the ${slippagePct}% slippage limit`);
      signature = undefined;
      if (q.permitData) {
        signature = await d.signer.signTypedData(uni.permitTypedData(q.permitData) as never);
        rec.permitSigned = true;
      }
      if (now() - quotedAt > d.quoteMaxAgeMs) continue;
      built = await uni.swap({ quote: q.quote, signature, permitData: q.permitData }, d.uniswapKey, f);
      if (now() - quotedAt > d.quoteMaxAgeMs) built = null;
      rec.quote = {
        requestId: q.requestId,
        routing: q.routing,
        amountOut: q.quote?.output?.amount ?? undefined,
        minOut: q.quote?.aggregatedOutputs?.[0]?.minAmount ?? null,
        priceImpact: q.quote?.priceImpact ?? null,
        gasFeeUsd: q.quote?.gasFeeUSD != null ? Number(q.quote.gasFeeUSD) : null,
        route: q.quote?.routeString ?? null,
        quotedAt: new Date(quotedAt).toISOString(),
        requotes: attempt,
        transferFeeBps: uni.transferFeeBps(q.quote, tokenIn === USDC ? tokenOut : tokenIn),
      };
    }
    if (!built || !q) throw new Error(`quote older than ${d.quoteMaxAgeMs / 1000}s three times`);
    rec.calldata = { to: built.to, bytes: (built.data.length - 2) / 2, valueWei: BigInt(built.value || "0").toString() };
    if (d.dryRun) return rec;

    // 6. Send /swap's data unchanged.
    const sent = await contractExecution(d.creds, { walletId: d.walletId, contractAddress: built.to, callData: built.data, valueWei: built.value }, f);
    rec.circle = { id: sent.id, state: sent.state };
    // 7. Circle's state, then the receipt on Base.
    const done = await waitForTransaction(d.creds, sent.id, { ...d.waitOpts, fetchImpl: f });
    rec.circle = { id: sent.id, state: done.state, txHash: done.txHash ?? null, error: done.errorReason ?? null };
    if (!done.txHash) throw new Error(`swap not confirmed by Circle: ${done.state} ${done.errorReason ?? ""}`);
    const rcpt = await readReceipt(d.rpcUrl, done.txHash, d.wallet, f);
    if (!rcpt) throw new Error(`no receipt yet for ${done.txHash}`);
    const out = rcpt.received[tokenOut.toLowerCase()] ?? 0n;
    const inn = rcpt.sent[tokenIn.toLowerCase()] ?? 0n;
    rec.receipt = { ok: rcpt.ok, block: rcpt.block, gasEth: Number(rcpt.gasWei) / 1e18, amountIn: inn.toString(), amountOut: out.toString() };
    if (!rcpt.ok) throw new Error(`swap reverted on chain (${done.txHash})`);
    return rec;
  } catch (err) {
    rec.error = String(err instanceof Error ? err.message : err).slice(0, 400);
    return rec;
  }
}

export { CHAIN_ID };
