/**
 * Jupiter Swap API V2 (https://api.jup.ag/swap/v2), Order & Execute, for
 * Autonomous Trading's Solana chain:
 *
 *   GET  /order     a quote and, with `taker`, an unsigned transaction
 *   POST /execute   the signed transaction + requestId; Jupiter sends and
 *                   confirms it
 *
 * The transaction from /order is signed by AA's Circle Solana wallet (Circle's
 * sign-transaction API, through the same adapter the x402 Solana payments
 * use): decoded, signed by the taker, re-encoded, sent to /execute unchanged
 * otherwise. Quotes without `taker` (no transaction) serve the round-trip
 * check and the valuation of positions.
 *
 * Without an API key Jupiter allows 0.5 requests a second; JUPITER_API_KEY
 * (free, developers.jup.ag/portal) raises it to 1. Calls are paced to the
 * limit and a 429 is retried. /execute has its own, larger bucket.
 */
import { getBase64EncodedWireTransaction, getTransactionDecoder, type Transaction, type TransactionPartialSigner } from "@solana/kit";
import type { SwapRecord, TokenSwapPlan } from "./swap";

export const JUPITER_API = "https://api.jup.ag/swap/v2";
export const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface JupOrder {
  requestId: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold?: string;
  slippageBps?: number;
  priceImpact?: number;
  router?: string;
  mode?: string;
  routePlan?: Array<{ swapInfo?: { label?: string } }>;
  transaction?: string | null;
  gasless?: boolean;
  signatureFeeLamports?: number;
  prioritizationFeeLamports?: number;
  rentFeeLamports?: number;
  rentFeePayer?: string | null;
  inUsdValue?: number;
  outUsdValue?: number;
  errorCode?: number;
  errorMessage?: string;
  error?: string;
  lastValidBlockHeight?: string;
}

export interface JupExecute {
  status: "Success" | "Failed";
  signature?: string;
  slot?: string | number;
  code?: number;
  error?: string;
  totalInputAmount?: string;
  totalOutputAmount?: string;
  inputAmountResult?: string;
  outputAmountResult?: string;
}

let PACE_MS = { keyless: 2_100, keyed: 1_050 };
let RETRY_MS = 4_000;
let nextAt = 0;
export function setJupiterPacingForTest(ms: number, retryMs = 0): void {
  PACE_MS = { keyless: ms, keyed: ms };
  RETRY_MS = retryMs;
  nextAt = 0;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call<T>(f: typeof fetch, url: string, key: string | null, init?: RequestInit, paced = true): Promise<T> {
  let r: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (paced) {
      const wait = nextAt - Date.now();
      nextAt = Math.max(Date.now(), nextAt) + (key ? PACE_MS.keyed : PACE_MS.keyless);
      if (wait > 0) await sleep(wait);
    }
    r = await f(url, {
      ...init,
      headers: { Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}), ...(key ? { "x-api-key": key } : {}) },
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status !== 429) break;
    await sleep(RETRY_MS * (attempt + 1));
  }
  const text = await r!.text();
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`[JUPITER] HTTP ${r!.status} ${text.slice(0, 200)}`);
  }
  if (!r!.ok) throw new Error(`[JUPITER] HTTP ${r!.status} ${String(j?.error ?? j?.message ?? text).slice(0, 200)}`);
  return j as T;
}

/** GET /order. Without `taker`: a quote only. */
export async function order(
  a: { inputMint: string; outputMint: string; amount: string; taker?: string; slippageBps?: number },
  key: string | null,
  f: typeof fetch = fetch
): Promise<JupOrder> {
  const q = new URLSearchParams({ inputMint: a.inputMint, outputMint: a.outputMint, amount: a.amount });
  if (a.taker) q.set("taker", a.taker);
  if (a.slippageBps !== undefined) q.set("slippageBps", String(a.slippageBps));
  const o = await call<JupOrder>(f, `${JUPITER_API}/order?${q}`, key);
  if (!o.outAmount || BigInt(o.outAmount) <= 0n) throw new Error(`[JUPITER] no route: ${o.errorMessage ?? o.error ?? "outAmount 0"}`);
  return o;
}

export const execute = (a: { signedTransaction: string; requestId: string }, key: string | null, f: typeof fetch = fetch) =>
  call<JupExecute>(f, `${JUPITER_API}/execute`, key, { method: "POST", body: JSON.stringify(a) }, false);

export const routeLabels = (o: Pick<JupOrder, "routePlan">) => [...new Set((o.routePlan ?? []).map((r) => r.swapInfo?.label).filter(Boolean))].join("+") || null;

/**
 * Sign /order's transaction with the taker's signer (Circle). Only the taker's
 * slot is filled; a slot another party fills at /execute (RFQ market makers)
 * stays as it is.
 */
export async function signOrderTransaction(txBase64: string, signer: TransactionPartialSigner): Promise<{ signed: string; signers: string[] }> {
  const tx = getTransactionDecoder().decode(Buffer.from(txBase64, "base64")) as Transaction;
  const signers = Object.keys(tx.signatures);
  if (!signers.includes(signer.address)) throw new Error(`the order's transaction does not ask ${signer.address} to sign (signers: ${signers.join(", ")})`);
  const [dict] = await signer.signTransactions([tx as Parameters<TransactionPartialSigner["signTransactions"]>[0][number]]);
  const sig = dict[signer.address];
  if (!sig) throw new Error("the signer returned no signature for the taker");
  const merged = { ...tx, signatures: { ...tx.signatures, [signer.address]: sig } } as Transaction;
  return { signed: getBase64EncodedWireTransaction(merged), signers };
}

export interface JupiterDeps {
  wallet: string;
  signer: TransactionPartialSigner | null;
  key: string | null;
  slippagePct: number;
  dryRun: boolean;
  /** Read the confirmed transaction's fee (lamports) and the native/token deltas, if the RPC answers. */
  txFee?: (signature: string) => Promise<{ feeLamports: number; slot: number } | null>;
  /** SOL in USD, for the fee. */
  solUsd?: () => Promise<number | null>;
  fetchImpl?: typeof fetch;
}

/** One swap on Jupiter, recorded in the same shape as a Base swap (venue "jupiter"; fees in SOL in `gasEth`). */
export async function executeJupiterSwap(plan: TokenSwapPlan, d: JupiterDeps): Promise<SwapRecord> {
  const f = d.fetchImpl ?? fetch;
  const rec: SwapRecord = {
    side: plan.side, venue: "jupiter", tokenIn: plan.tokenIn, tokenOut: plan.tokenOut, amountIn: plan.amountIn.toString(), usd: plan.usd, dryRun: d.dryRun,
    approval: { needed: false, sent: false }, permitSigned: false, notes: [],
  };
  try {
    if (plan.amountIn <= 0n) throw new Error("amount rounds to zero");
    const o = await order({ inputMint: plan.tokenIn, outputMint: plan.tokenOut, amount: plan.amountIn.toString(), taker: d.wallet, slippageBps: Math.round((plan.slippagePct ?? d.slippagePct) * 100) }, d.key, f);
    const feeLamports = (o.signatureFeeLamports ?? 0) + (o.prioritizationFeeLamports ?? 0);
    const solUsd = d.solUsd ? await d.solUsd().catch(() => null) : null;
    rec.quote = {
      requestId: o.requestId,
      routing: `JUPITER ${o.router ?? ""}`.trim(),
      amountOut: o.outAmount,
      minOut: o.otherAmountThreshold ?? null,
      priceImpact: o.priceImpact ?? null,
      gasFeeUsd: solUsd !== null ? (feeLamports / 1e9) * solUsd : null,
      route: routeLabels(o),
      quotedAt: new Date().toISOString(),
      requotes: 0,
      transferFeeBps: null,
    };
    if (o.rentFeeLamports) rec.notes.push(`token account rent ${(o.rentFeeLamports / 1e9).toFixed(6)} SOL (payer ${o.rentFeePayer === d.wallet ? "this wallet" : o.rentFeePayer ?? "?"})`);
    if (o.gasless) rec.notes.push("gasless: another party pays the transaction fee");
    if (!o.transaction) {
      const why = `${o.errorCode ?? ""} ${o.errorMessage ?? o.error ?? "no transaction"}`.trim();
      if (d.dryRun) {
        rec.notes.push(`no transaction from /order (${why}): a live run would stop here`);
        return rec;
      }
      throw new Error(`[JUPITER] /order gave no transaction: ${why}`);
    }
    rec.calldata = { to: "jupiter:/execute", bytes: Buffer.from(o.transaction, "base64").length, valueWei: "0" };
    if (!d.signer) throw new Error("Circle Solana wallet not configured: cannot sign");
    // Circle signs the taker's slot (in a dry run too: the signature is the check).
    const { signed } = await signOrderTransaction(o.transaction, d.signer);
    rec.permitSigned = true;
    if (d.dryRun) return rec;

    const x = await execute({ signedTransaction: signed, requestId: o.requestId }, d.key, f);
    rec.circle = { id: o.requestId, state: x.status, txHash: x.signature ?? null, error: x.error ?? (x.code ? `code ${x.code}` : null) };
    if (x.status !== "Success" || !x.signature) throw new Error(`[JUPITER] /execute ${x.status}: ${x.error ?? `code ${x.code}`}`);
    const fee = d.txFee ? await d.txFee(x.signature).catch(() => null) : null;
    rec.receipt = {
      ok: true,
      block: Number(fee?.slot ?? x.slot ?? 0),
      gasEth: (fee?.feeLamports ?? feeLamports) / 1e9,
      amountIn: x.totalInputAmount ?? x.inputAmountResult ?? plan.amountIn.toString(),
      amountOut: x.totalOutputAmount ?? x.outputAmountResult ?? "0",
    };
    return rec;
  } catch (err) {
    rec.error = String(err instanceof Error ? err.message : err).slice(0, 400);
    return rec;
  }
}
