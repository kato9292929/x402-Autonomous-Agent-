/**
 * One check on the production wallets, after a deploy that changes the packages
 * that pay, sign or trade (POST /api/trading/deploy-check, Bearer):
 *
 *   - one x402 purchase from EDINET402, our own seller, on Base and one on
 *     Solana ($0.005 each), settled, with its data returned
 *   - for each live Solana position, the sale's transaction from Jupiter:
 *     signed by Circle, the signature verified, simulated. Never sent.
 *
 * It runs once per CHECK_ID: the claim is taken before the first payment, so
 * a second request, or one after a restart, pays nothing and gets the first
 * result. It does not start near a selection, during a cycle or a review, or
 * while the US market is open. The log gets step names only.
 */
import { getPublicKeyFromAddress, getTransactionDecoder, verifySignature, type TransactionPartialSigner } from "@solana/kit";
import { jstDay, settings } from "./config";
import { chainOps, solRpc, SOL_USDC, type ChainId, type ChainOps } from "./chains";
import { getCircleSolanaSignerFromEnv } from "../circle/solana-signer";
import { edinetTarget } from "./edinet";
import * as jup from "./jupiter";
import * as state from "./state";
import { usMarket } from "./market";
import { liveBusy, positions, selectWithin, tradingHealth } from "./select";
import { buyTarget, rebuildRequest, type BuyResult } from "../spbuy/buy";
import { findSettlement } from "../spbuy/settle-search";

/** Change it for the next deploy that needs a check. */
export const CHECK_ID = "2026-12-31-packages";
const CLAIM = `trading:deploy-check:${CHECK_ID}`;
const CAP_USD = 0.01;
const QUIET_MS = 15 * 60_000;
const NETWORK: Record<ChainId, string> = { base: "eip155:8453", solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };

export interface Step {
  step: string;
  ok: boolean;
  detail: Record<string, unknown>;
}
export interface CheckResult {
  id: string;
  at: string;
  ok: boolean;
  steps: Step[];
}

/** Long encoded strings (a payment header, a signed transaction) never leave in an error. */
export const clean = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/[A-Za-z0-9+/=_-]{50,}/g, "[removed]").slice(0, 240);

const outside = {
  market: (ms: number) => usMarket(ms),
  busy: liveBusy,
  health: () => tradingHealth(),
  selectWithin,
  positions: () => positions(false, "solana"),
  chain: (id: ChainId): ChainOps => chainOps(id, settings()),
  buy: async (id: ChainId, chain: ChainOps): Promise<BuyResult> => {
    const t = edinetTarget("company", "NVDAx");
    if (!t) throw new Error("EDINET402 is not on the list of trusted sellers");
    const target = { ...t, network: NETWORK[id], maxPriceUsd: CAP_USD };
    const client = chain.x402Client(CAP_USD);
    if (!client) throw new Error("the wallet is not configured");
    client.setCallCap?.(CAP_USD);
    return buyTarget(target, rebuildRequest(target), { client, fetchImpl: fetch, dryRun: false, path: "event-research", findSettlement });
  },
  signer: (): TransactionPartialSigner | null => getCircleSolanaSignerFromEnv()?.signer ?? null,
  order: (a: Parameters<typeof jup.order>[0]) => jup.order(a, process.env.JUPITER_API_KEY || null),
  rpc: <T>(method: string, params: unknown[]) => solRpc<T>(settings().solana.rpc, method, params),
};
export function setDeployCheckDepsForTest(d: Partial<typeof outside>): void {
  Object.assign(outside, d);
}

/** Why the check may not start now, or null. */
async function notNow(nowMs: number): Promise<string | null> {
  if (outside.market(nowMs).open || outside.market(nowMs + QUIET_MS).open) return "the US market is open, or opens within 15 minutes";
  if (outside.busy()) return "a selection or an exit review is running";
  const h = outside.health();
  if (!h.ok || !h.store.ok || h.store.waiting) return "the exit review or the store is not in order";
  if (await outside.selectWithin(QUIET_MS, nowMs)) return "a selection is due within 15 minutes";
  return null;
}

async function pay(id: ChainId): Promise<Record<string, unknown>> {
  const r = await outside.buy(id, outside.chain(id));
  const spent = r.paidUsd + r.pendingUsd;
  if (spent > 0) await state.addDay(jstDay(new Date()), { data_usd: spent }, outside.chain(id).prefix).catch(() => undefined);
  if (r.record.http_status !== 200 || !r.body) throw new Error(`HTTP ${r.record.http_status}: ${r.record.verdict_reason}`);
  const data = JSON.parse(r.body.toString("utf8")) as unknown;
  if (!data || typeof data !== "object" || !Object.keys(data).length) throw new Error("no data came back");
  if (!r.record.tx) throw new Error("data came back, but no settlement was found");
  if (r.record.network !== NETWORK[id]) throw new Error(`settled on ${r.record.network}`);
  return { usd: r.paidUsd, tx: r.record.tx, bytes: r.body.length };
}

/** The sale of one position, up to the simulation. Nothing here sends it. */
async function signSale(chain: ChainOps, p: { token: string; symbol: string | null; amount: string }): Promise<Record<string, unknown>> {
  const signer = outside.signer();
  if (!signer) throw new Error("the Circle Solana wallet is not configured");
  const held = await chain.tokenBalance(p.token);
  if (!held) throw new Error("the wallet's balance could not be read, or is zero");
  const amount = held < BigInt(p.amount) ? held : BigInt(p.amount);
  const o = await outside.order({ inputMint: p.token, outputMint: SOL_USDC, amount: amount.toString(), taker: signer.address, slippageBps: Math.round(settings().solana.slippagePct * 100) });
  if (!o.transaction) throw new Error(`no transaction from Jupiter: ${o.errorMessage ?? o.error ?? "?"}`);
  const { signed } = await jup.signOrderTransaction(o.transaction, signer);
  const tx = getTransactionDecoder().decode(Buffer.from(signed, "base64"));
  const sig = tx.signatures[signer.address];
  if (!sig || !(await verifySignature(await getPublicKeyFromAddress(signer.address), sig, tx.messageBytes))) throw new Error("the wallet's signature does not match the transaction");
  // A market maker signs its slot only at /execute; then the node cannot check every signature, and ours is checked above.
  const complete = Object.values(tx.signatures).every((s) => s && s.some((b) => b !== 0));
  const sim = await outside.rpc<{ value: { err: unknown; unitsConsumed?: number } }>("simulateTransaction", [signed, { encoding: "base64", sigVerify: complete, commitment: "confirmed" }]);
  if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)}`);
  return { quoteUsd: Number(o.outAmount) / 1e6, signature: "verified", simulation: "ok", allSignaturesChecked: complete, units: sim.value.unitsConsumed ?? null, sent: false };
}

const stored = async (): Promise<CheckResult | null> => {
  const s = await state.getString(`${CLAIM}:result`);
  return s ? (JSON.parse(s) as CheckResult) : null;
};

export async function deployCheck(nowMs = Date.now()): Promise<{ status: number; body: Record<string, unknown> }> {
  const already = async () => ({ status: 409, body: { ok: false, error: "the check has already run", result: await stored() } });
  if (await state.getString(CLAIM)) return already();
  const why = await notNow(nowMs);
  if (why) return { status: 425, body: { ok: false, error: `not now: ${why}` } };
  const held = await outside.positions();
  if (!(await state.claimOnce(CLAIM))) return already();

  const steps: Step[] = [];
  const run = async (step: string, fn: () => Promise<Record<string, unknown>>) => {
    try {
      steps.push({ step, ok: true, detail: await fn() });
    } catch (e) {
      steps.push({ step, ok: false, detail: { error: clean(e) } });
    }
  };
  // The sales first: they cost nothing, and matter most.
  const sol = outside.chain("solana");
  for (const p of held) await run(`sell ${p.symbol ?? p.token.slice(0, 8)} on Solana (not sent)`, () => signSale(sol, p));
  if (!held.length) steps.push({ step: "sell on Solana (not sent)", ok: false, detail: { error: "no Solana position to check with" } });
  await run("pay on Base", () => pay("base"));
  await run("pay on Solana", () => pay("solana"));

  const result: CheckResult = { id: CHECK_ID, at: new Date(nowMs).toISOString(), ok: steps.every((s) => s.ok), steps };
  await state.setString(`${CLAIM}:result`, JSON.stringify(result)).catch(() => undefined);
  console.log(`[TRADING] deploy check: ${steps.map((s) => `${s.step}: ${s.ok ? "ok" : "FAILED"}`).join("; ")}`);
  return { status: result.ok ? 200 : 500, body: { ...result } };
}
