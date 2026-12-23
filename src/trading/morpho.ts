/**
 * Morpho (Base, 2026-12-23): the USDC the agent is not using waits in one
 * Morpho USDC vault, fixed in config/morpho.json. Deposits and withdrawals
 * only — never a borrow.
 *
 *   deposit   after each live Base select cycle: what is left of the Base USDC
 *             once the $10 reserve, the day's unspent data budget and the next
 *             buy's cap are kept out (none below TRADING_MORPHO_MIN_USD nor the
 *             gas it would cost)
 *   withdraw  before a buy, the buy's amount, confirmed on chain before the swap
 *             is sent; and, after a select, whatever the wallet is short of what
 *             it keeps out
 *
 * The transactions come from Morpho's CLI (@morpho-org/cli prepare-deposit /
 * prepare-withdraw), which simulates them on Base. They are sent through
 * Circle's contract execution, in order, each confirmed before the next, and
 * only when: the simulation ran and reported no error; every transaction is on
 * Base, sends no ETH and goes to the vault, Morpho's Bundler3 or (an approval)
 * USDC, with the approval's spender Morpho's GeneralAdapter1 or the vault and
 * its amount no more than the deposit; and the simulation shows the wallet
 * receiving the vault's shares (deposit) or the USDC (withdraw).
 *
 * The CLI runs as a child process with no secret in its environment. Vault
 * figures (APY, total assets) come from Morpho's MCP (morpho_query_vaults); the
 * position is read on chain (the vault's ERC-4626 balanceOf / convertToAssets).
 *
 * Records: `morpho_runs` (each deposit or withdrawal, with its transactions,
 * the APY then and the interest earned so far), `trading:morpho:principal`
 * (USDC put in minus USDC taken out). Interest = the position's value now −
 * that principal.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { jstDay, settings, USDC, DEFAULT_POOL, type Settings } from "./config";
import { contractExecution, waitForTransaction, type CircleCreds } from "./circle";
import { creds as circleCreds, wallet as baseWallet } from "./agent";
import { erc20Balance, poolPriceUsd, readReceipt, rpc } from "./chain";
import * as state from "./state";

export const MORPHO_RUNS_KEY = "morpho_runs";
const PRINCIPAL_KEY = "trading:morpho:principal";
const MORPHO_KEEP = 20_000;
/** Base gas of an approval + a deposit when no deposit has been recorded yet (USD). */
const DEFAULT_GAS_USD = 0.02;

export interface MorphoConfig {
  chainId: number;
  vault: { address: string; name: string; version: string; curator: string; asset: string };
  selected: { at: string; tvlUsd: number; netApy: number; why: string } & Record<string, unknown>;
  contracts: { bundler3: string; generalAdapter1: string };
}

let cached: { at: number; value: MorphoConfig | null } | null = null;
/** config/morpho.json (re-read at most once a minute); null when absent or unreadable. */
export function morphoConfig(): MorphoConfig | null {
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  let value: MorphoConfig | null = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(process.cwd(), "config", "morpho.json"), "utf8")) as MorphoConfig;
    value = /^0x[0-9a-fA-F]{40}$/.test(j?.vault?.address ?? "") && j.chainId === 8453 ? j : null;
  } catch {
    value = null;
  }
  cached = { at: Date.now(), value };
  return value;
}

/** What the CLI prepares (the fields AA reads). */
export interface Prepared {
  operation?: string;
  summary?: string;
  requirements?: Array<{ type: string; token?: string; spender?: string; amount?: string }>;
  transactions?: Array<{ to: string; data: string; value?: string; chainId?: string; description?: string }>;
  outcome?: unknown;
  simulation?: { transfers?: Array<{ token?: { address?: string; symbol?: string }; from?: string; to?: string; amount?: { value?: string } }> } & Record<string, unknown>;
  warnings?: Array<{ level?: string; code?: string; message?: string }>;
}

export interface MorphoTx {
  description: string;
  to: string;
  circleId: string | null;
  state: string | null;
  hash: string | null;
  ok: boolean;
  gasUsd: number | null;
  error?: string;
}

export interface MorphoRun {
  kind: "morpho";
  id: string;
  at: string;
  day: string;
  action: "deposit" | "withdraw";
  /** Why: after a select (idle USDC), before a buy, a top-up of the wallet, or a manual request. */
  reason: string;
  /** The select run it belongs to, when there is one. */
  runId: string | null;
  vault: { address: string; name: string };
  amountUsd: number;
  /** The vault's net APY and total assets when it ran (Morpho's MCP), null when not read. */
  apy: number | null;
  tvlUsd: number | null;
  summary: string | null;
  /** The CLI's simulation: whether it passed the checks, and if not why. */
  check: { ok: boolean; reason: string | null };
  txs: MorphoTx[];
  /** All transactions confirmed. */
  ok: boolean;
  /** USDC that left (deposit) or reached (withdraw) the wallet, from the receipts. */
  movedUsd: number | null;
  gasUsd: number;
  /** The position's value before and after, and the interest so far (value − principal). */
  assetsBeforeUsd: number | null;
  assetsAfterUsd: number | null;
  principalUsd: number | null;
  interestUsd: number | null;
  error: string | null;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const err = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);
const lower = (s: string | undefined | null) => String(s ?? "").toLowerCase();

/* ── outside world (replaced in tests) ─────────────────────────────────────── */

/** The CLI's bundle (node_modules/@morpho-org/cli/dist/bundle.js). */
function cliPath(): string {
  try {
    return path.join(path.dirname(require.resolve("@morpho-org/cli/package.json")), "dist", "bundle.js");
  } catch {
    return path.join(process.cwd(), "node_modules", "@morpho-org", "cli", "dist", "bundle.js");
  }
}

/** Run the CLI with no secret in its environment (only the proxy and CA settings pass through). */
function runCli(args: string[], timeoutMs = 120_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const keep = ["PATH", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cliPath(), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr });
    });
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: -1, stdout, stderr: String(e) });
    });
  });
}

/** One tool call on Morpho's hosted MCP (no key). */
async function mcpTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const r = await fetch("https://mcp.morpho.org/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
  if (msg.error || msg.result?.isError) throw new Error(`Morpho MCP ${name}: ${msg.error?.message ?? msg.result?.content?.[0]?.text?.slice(0, 200) ?? "error"}`);
  return JSON.parse(msg.result?.content?.[0]?.text ?? "null");
}

const SEL = { balanceOf: "0x70a08231", convertToAssets: "0x07a2d13a" };
const word = (hexAddr: string) => hexAddr.toLowerCase().replace(/^0x/, "").padStart(64, "0");

const outside = {
  cli: runCli,
  mcp: mcpTool,
  /** USDC (6 decimals) the position is worth now, read on chain. */
  positionUnits: async (rpcUrl: string, vault: string, owner: string): Promise<bigint> => {
    const shares = BigInt((await rpc<string>(rpcUrl, "eth_call", [{ to: vault, data: SEL.balanceOf + word(owner) }, "latest"])) || "0x0");
    if (shares === 0n) return 0n;
    return BigInt((await rpc<string>(rpcUrl, "eth_call", [{ to: vault, data: SEL.convertToAssets + shares.toString(16).padStart(64, "0") }, "latest"])) || "0x0");
  },
  usdcUnits: (rpcUrl: string, owner: string) => erc20Balance(rpcUrl, USDC, owner),
  /** Send one prepared transaction through Circle and wait for it. */
  send: async (c: CircleCreds, walletId: string, tx: { to: string; data: string; value?: string }) => {
    const sent = await contractExecution(c, { walletId, contractAddress: tx.to, callData: tx.data, valueWei: tx.value });
    const done = await waitForTransaction(c, sent.id, { timeoutMs: 240_000 });
    return { circleId: sent.id, state: done.state, hash: done.txHash ?? null, error: done.errorReason ?? done.errorDetails ?? null };
  },
  receipt: readReceipt,
  ethUsd: (rpcUrl: string) => poolPriceUsd(rpcUrl, DEFAULT_POOL),
  config: morphoConfig,
};
export function setMorphoDepsForTest(d: Partial<typeof outside>): void {
  Object.assign(outside, d);
}

/* ── the checks before anything is sent ─────────────────────────────────── */

/**
 * Why a prepared deposit or withdrawal must not be sent, or null when it may.
 * `amountUnits` is the USDC asked for (6 decimals).
 */
export function checkPrepared(p: Prepared, o: { op: "deposit" | "withdraw"; user: string; amountUnits: bigint; cfg: MorphoConfig }): string | null {
  const vault = lower(o.cfg.vault.address);
  const usdc = lower(o.cfg.vault.asset);
  const allowedTo = new Set([vault, lower(o.cfg.contracts.bundler3)]);
  const spenders = new Set([lower(o.cfg.contracts.generalAdapter1), vault]);
  const bad = (p.warnings ?? []).find((w) => lower(w.level) === "error");
  if (bad) return `simulation failed: ${bad.code ?? "error"} — ${String(bad.message ?? "").split("\n")[0].slice(0, 200)}`;
  if (!p.simulation) return "the answer has no simulation";
  const txs = p.transactions ?? [];
  if (!txs.length) return "no transaction prepared";
  for (const t of txs) {
    if (String(t.chainId ?? "8453") !== "8453") return `a transaction for chain ${t.chainId}, not Base`;
    if (t.value && BigInt(t.value) !== 0n) return "a transaction sends ETH";
    const to = lower(t.to);
    const data = lower(t.data);
    if (data.startsWith("0x095ea7b3")) {
      if (to !== usdc && to !== vault) return `an approval on ${t.to}, not USDC or the vault`;
      const spender = "0x" + data.slice(10 + 24, 10 + 64);
      const amount = BigInt("0x" + (data.slice(10 + 64, 10 + 128) || "0"));
      if (!spenders.has(spender)) return `an approval to ${spender}, not Morpho's GeneralAdapter1 or the vault`;
      if (to === usdc && amount > o.amountUnits) return `an approval of ${amount} USDC units, more than the ${o.amountUnits} to deposit`;
      continue;
    }
    if (!allowedTo.has(to)) return `a transaction to ${t.to}, not the vault or Morpho's Bundler3`;
  }
  const user = lower(o.user);
  const transfers = p.simulation.transfers ?? [];
  if (o.op === "deposit" && !transfers.some((x) => lower(x.token?.address) === vault && lower(x.to) === user)) return "the simulation shows no vault shares reaching the wallet";
  if (o.op === "withdraw") {
    const got = transfers.filter((x) => lower(x.token?.address) === usdc && lower(x.to) === user).reduce((a, x) => a + Number(x.amount?.value ?? 0), 0);
    if (!(got * 1e6 >= Number(o.amountUnits) * 0.999)) return `the simulation shows ${got} USDC reaching the wallet, less than asked`;
  }
  return null;
}

/* ── reads ───────────────────────────────────────────────────────────────── */

/** USD the Morpho position is worth now (null when Morpho is not configured or the read fails). */
export async function morphoAssetsUsd(cfg: Settings = settings()): Promise<number | null> {
  const m = outside.config();
  const w = baseWallet();
  if (!m || !w) return null;
  try {
    return Number(await outside.positionUnits(cfg.baseRpc, m.vault.address, w.address)) / 1e6;
  } catch {
    return null;
  }
}

/** The vault's net APY and total assets now (Morpho's MCP). */
export async function vaultFigures(): Promise<{ apy: number | null; tvlUsd: number | null }> {
  const m = outside.config();
  if (!m) return { apy: null, tvlUsd: null };
  try {
    const j = (await outside.mcp("morpho_query_vaults", { chain_ids: [m.chainId], search: m.vault.address, limit: 5 })) as { data?: Array<{ address?: string; net_apy?: number; total_assets_usd?: number }> };
    const v = (j.data ?? []).find((x) => lower(x.address) === lower(m.vault.address));
    return { apy: v?.net_apy ?? null, tvlUsd: v?.total_assets_usd ?? null };
  } catch {
    return { apy: null, tvlUsd: null };
  }
}

export const principalUsd = async (): Promise<number> => Number((await state.getString(PRINCIPAL_KEY)) ?? "0") || 0;

/* ── deposit / withdraw ──────────────────────────────────────────────────── */

let queue: Promise<unknown> = Promise.resolve();
/** One Morpho operation at a time. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Deposit or withdraw `usd` of USDC: prepare (CLI) → check → send each
 * transaction and wait for it → record. Returns the run (also published).
 */
export function morphoMove(action: "deposit" | "withdraw", usd: number, why: { reason: string; runId?: string | null }, cfg: Settings = settings()): Promise<MorphoRun> {
  return serial(() => move(action, usd, why, cfg));
}

async function move(action: "deposit" | "withdraw", usd: number, why: { reason: string; runId?: string | null }, cfg: Settings): Promise<MorphoRun> {
  const at = new Date();
  const m = outside.config();
  const w = baseWallet();
  const c = circleCreds();
  const amountUsd = Math.floor(usd * 100 + 1e-6) / 100;
  const r: MorphoRun = {
    kind: "morpho",
    id: `${at.toISOString()}-morpho-${action}`,
    at: at.toISOString(),
    day: jstDay(at),
    action,
    reason: why.reason,
    runId: why.runId ?? null,
    vault: { address: m?.vault.address ?? "", name: m?.vault.name ?? "" },
    amountUsd,
    apy: null,
    tvlUsd: null,
    summary: null,
    check: { ok: false, reason: null },
    txs: [],
    ok: false,
    movedUsd: null,
    gasUsd: 0,
    assetsBeforeUsd: null,
    assetsAfterUsd: null,
    principalUsd: null,
    interestUsd: null,
    error: null,
  };
  const done = async () => {
    await state.publish(MORPHO_RUNS_KEY, r, MORPHO_KEEP);
    console.log(`[MORPHO] ${action} $${amountUsd}: ${r.ok ? r.txs.map((t) => t.hash).join(", ") : r.check.reason ?? r.error}`);
    return r;
  };
  if (!m || !w || !c) {
    r.error = !m ? "config/morpho.json missing or not a Base vault" : "wallet or Circle credentials not configured";
    return done();
  }
  if (!(amountUsd >= 0.01)) {
    r.error = `amount $${usd} is below one cent`;
    return done();
  }
  const units = BigInt(Math.round(amountUsd * 1e6));
  const [figures, before] = await Promise.all([vaultFigures(), outside.positionUnits(cfg.baseRpc, m.vault.address, w.address).catch(() => null)]);
  r.apy = figures.apy;
  r.tvlUsd = figures.tvlUsd;
  r.assetsBeforeUsd = before === null ? null : Number(before) / 1e6;

  // 1. Prepare (Morpho's CLI simulates the transactions on Base).
  const cli = await outside.cli([`prepare-${action}`, "--chain", "base", "--vault-address", m.vault.address, "--user-address", w.address, "--amount", amountUsd.toFixed(2)]);
  let p: Prepared | null = null;
  try {
    p = JSON.parse(cli.stdout) as Prepared;
  } catch {
    p = null;
  }
  if (!p || cli.code !== 0) {
    let why = cli.stderr.trim();
    try {
      const e = JSON.parse(why) as { error?: string; message?: string };
      why = `${e.error ?? "error"}: ${e.message ?? ""}`;
    } catch {
      /* plain text */
    }
    r.check = { ok: false, reason: `prepare-${action} failed: ${why.slice(0, 240) || `exit ${cli.code}`}` };
    return done();
  }
  r.summary = p.summary ?? null;

  // 2. The checks: nothing is sent unless the simulation passed and every transaction goes where it should.
  const bad = checkPrepared(p, { op: action, user: w.address, amountUnits: units, cfg: m });
  r.check = { ok: !bad, reason: bad };
  if (bad) return done();

  // 3. Send each transaction through Circle, in order, each confirmed before the next.
  const usdcBefore = await outside.usdcUnits(cfg.baseRpc, w.address).catch(() => null);
  const ethUsd = await outside.ethUsd(cfg.baseRpc).catch(() => null);
  let moved = 0n;
  for (const t of p.transactions!) {
    const x: MorphoTx = { description: t.description ?? "", to: t.to, circleId: null, state: null, hash: null, ok: false, gasUsd: null };
    r.txs.push(x);
    try {
      const s = await outside.send(c, w.id, t);
      x.circleId = s.circleId;
      x.state = s.state;
      x.hash = s.hash;
      if (!s.hash || !["COMPLETE", "CONFIRMED"].includes(s.state)) {
        x.error = s.error ?? `Circle state ${s.state}`;
        break;
      }
      const rc = await outside.receipt(cfg.baseRpc, s.hash, w.address);
      x.ok = !!rc?.ok;
      if (rc) {
        x.gasUsd = ethUsd ? r6((Number(rc.gasWei) / 1e18) * ethUsd) : null;
        r.gasUsd = r6(r.gasUsd + (x.gasUsd ?? 0));
        moved += action === "deposit" ? rc.sent[lower(USDC)] ?? 0n : rc.received[lower(USDC)] ?? 0n;
      }
      if (!x.ok) {
        x.error = rc ? "reverted" : "no receipt";
        break;
      }
    } catch (e) {
      x.error = err(e);
      break;
    }
  }
  r.ok = r.txs.length === p.transactions!.length && r.txs.every((t) => t.ok);
  if (!r.ok) r.error = r.txs.find((t) => t.error)?.error ?? "not all transactions confirmed";
  // USDC moved: from the receipts, else the balance change.
  if (moved === 0n && usdcBefore !== null) {
    const after = await outside.usdcUnits(cfg.baseRpc, w.address).catch(() => null);
    if (after !== null) moved = action === "deposit" ? (usdcBefore > after ? usdcBefore - after : 0n) : after > usdcBefore ? after - usdcBefore : 0n;
  }
  r.movedUsd = Number(moved) / 1e6;
  const principal = r6((await principalUsd()) + (action === "deposit" ? 1 : -1) * r.movedUsd);
  if (moved > 0n) await state.setString(PRINCIPAL_KEY, String(principal));
  r.principalUsd = moved > 0n ? principal : await principalUsd();
  const after = await outside.positionUnits(cfg.baseRpc, m.vault.address, w.address).catch(() => null);
  r.assetsAfterUsd = after === null ? null : Number(after) / 1e6;
  r.interestUsd = r.assetsAfterUsd === null ? null : r6(r.assetsAfterUsd - r.principalUsd);
  return done();
}

/** The gas a deposit costs, from the last one recorded (else a default). */
async function depositGasUsd(): Promise<number> {
  const runs = await state.listRange<MorphoRun>(MORPHO_RUNS_KEY, 0, 49).catch(() => [] as MorphoRun[]);
  const last = runs.find((x) => x.action === "deposit" && x.ok && x.gasUsd > 0);
  return last ? last.gasUsd : DEFAULT_GAS_USD;
}

export interface MorphoPlan {
  action: "deposit" | "withdraw" | "none";
  amountUsd: number;
  /** How the amount was worked out. */
  basis: { usdc: number; reserveUsdc: number; dataLeftUsd: number; nextBuyUsd: number; morphoUsd: number | null; gasUsd: number; minUsd: number };
  reason: string;
}

/**
 * After a live Base select: what to deposit (or take back). The wallet keeps
 * the reserve, the day's unspent data budget and the next buy's cap; the rest
 * goes to Morpho. When the wallet is short of that by $1 or more and Morpho
 * holds USDC, the shortfall comes back.
 */
export function morphoPlan(b: MorphoPlan["basis"], enabled: boolean): MorphoPlan {
  const keep = b.reserveUsdc + b.dataLeftUsd + b.nextBuyUsd;
  const spare = Math.floor((b.usdc - keep) * 100 + 1e-6) / 100;
  const floor = Math.max(b.minUsd, b.gasUsd);
  if (spare < 0 && b.morphoUsd && -spare >= 1 && Math.min(-spare, b.morphoUsd) >= floor) {
    const amt = Math.min(Math.ceil(-spare * 100) / 100, Math.floor(b.morphoUsd * 100) / 100);
    return { action: "withdraw", amountUsd: amt, basis: b, reason: `the wallet is $${(-spare).toFixed(2)} short of the $${keep.toFixed(2)} it keeps (reserve, data left today, next buy)` };
  }
  if (!enabled) return { action: "none", amountUsd: 0, basis: b, reason: "deposits off (TRADING_MORPHO=false)" };
  if (spare < floor) return { action: "none", amountUsd: Math.max(0, spare), basis: b, reason: `$${Math.max(0, spare).toFixed(2)} to spare after the $${keep.toFixed(2)} kept: below $${floor.toFixed(2)} (the minimum, or the gas a deposit costs)` };
  return { action: "deposit", amountUsd: spare, basis: b, reason: `idle USDC: $${b.usdc.toFixed(2)} − reserve $${b.reserveUsdc} − data left today $${b.dataLeftUsd.toFixed(2)} − next buy $${b.nextBuyUsd.toFixed(2)}` };
}

/** After a live Base select cycle: deposit what is idle, or take back a shortfall. */
export async function morphoAfterSelect(o: { runId: string; dataLeftUsd: number; nextBuyUsd: number; cfg?: Settings }): Promise<{ plan: MorphoPlan; run: MorphoRun | null } | null> {
  const cfg = o.cfg ?? settings();
  const m = outside.config();
  const w = baseWallet();
  if (!m || !w) return null;
  const usdc = Number(await outside.usdcUnits(cfg.baseRpc, w.address)) / 1e6;
  const morphoUsd = await morphoAssetsUsd(cfg);
  const plan = morphoPlan({ usdc, reserveUsdc: cfg.reserveUsdc, dataLeftUsd: r6(o.dataLeftUsd), nextBuyUsd: r6(o.nextBuyUsd), morphoUsd, gasUsd: await depositGasUsd(), minUsd: cfg.morpho.minUsd }, cfg.morpho.enabled);
  if (plan.action === "none") return { plan, run: null };
  const run = await morphoMove(plan.action, plan.amountUsd, { reason: plan.action === "deposit" ? "idle USDC after the select" : "top-up of the wallet after the select", runId: o.runId }, cfg);
  return { plan, run };
}

/**
 * Before a live Base buy of `usd`: take that amount (or all Morpho holds, if less)
 * out first. The buy goes ahead only when this returns ok.
 */
export async function withdrawForBuy(usd: number, runId: string, symbol: string | null, cfg: Settings = settings()): Promise<{ ok: boolean; run: MorphoRun | null; note: string }> {
  const held = await morphoAssetsUsd(cfg);
  if (held === null) return { ok: true, run: null, note: "Morpho not configured or not readable: bought from the wallet" };
  if (held < Math.max(1, cfg.morpho.minUsd)) return { ok: true, run: null, note: held >= 0.01 ? `$${held.toFixed(2)} in Morpho, below $${Math.max(1, cfg.morpho.minUsd)}: left there, bought from the wallet` : "nothing in Morpho: bought from the wallet" };
  const amt = Math.min(Math.ceil(usd * 100 - 1e-6) / 100, Math.floor(held * 100) / 100);
  const run = await morphoMove("withdraw", amt, { reason: `before the buy of $${usd.toFixed(2)} of ${symbol ?? "the token"}`, runId }, cfg);
  return run.ok ? { ok: true, run, note: `$${amt.toFixed(2)} withdrawn from Morpho, confirmed` } : { ok: false, run, note: `withdrawal from Morpho not confirmed (${run.check.reason ?? run.error})` };
}

/** Morpho in the track record: what went in and out, gas, the value now and the interest. */
export function morphoTotals(runs: MorphoRun[], assetsNowUsd: number | null, since: string | null) {
  const ok = runs.filter((x) => x.movedUsd);
  const depositedUsd = r6(ok.filter((x) => x.action === "deposit").reduce((a, x) => a + (x.movedUsd ?? 0), 0));
  const withdrawnUsd = r6(ok.filter((x) => x.action === "withdraw").reduce((a, x) => a + (x.movedUsd ?? 0), 0));
  const inWindow = (at: string) => !since || at >= since;
  const gasUsd = r6(runs.filter((x) => inWindow(x.at)).reduce((a, x) => a + (x.gasUsd ?? 0), 0));
  const interestUsd = assetsNowUsd === null ? null : r6(assetsNowUsd - (depositedUsd - withdrawnUsd));
  const last = runs.find((x) => x.apy !== null) ?? null;
  return { vault: morphoConfig()?.vault ?? null, depositedUsd, withdrawnUsd, assetsUsd: assetsNowUsd, interestUsd, gasUsd, apy: last?.apy ?? null, apyAt: last?.at ?? null, moves: runs.length };
}
