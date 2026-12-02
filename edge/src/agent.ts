/**
 * SwapAgent — one fixed instance ("main") on Cloudflare Agents (a Durable
 * Object with SQLite). Woken by events, never by a daily cron:
 *
 *   accept(event)  dedupe by tx, cooldown, then schedule run() right away
 *   run(event)     research (x402) → decide (Claude) → swap (Uniswap, caps)
 *   review(runId)  1 hour after a swap: mark it to the pool price (P&L)
 *
 * Everything it does is kept in its own SQLite and appended to the Upstash
 * lists aa.x402jp.com reads (`event_runs`, `event_reviews`), apart from the
 * 06:00 purchase's records.
 */
import { Agent } from "agents";
import Anthropic from "@anthropic-ai/sdk";
import { loadSources } from "../../src/spbuy/select";
import { buildEvmPayingClient } from "../../src/probe/evm-client";
import { upstashCommand } from "../../src/store/upstash-rest";
import type { ProbeClient } from "../../src/probe/types";
import { jstDay, settings, type Env, type Settings } from "./config";
import type { SwapEvent } from "./alchemy";
import { research, researchTargets, type ResearchResult } from "./research";
import { decide, type LlmCall, type TriggerDecision } from "./decide";
import { executeSwap, type SwapRecord } from "./swap";
import { circleSigner, createSwapWallet, getWallet, type CircleCreds } from "./circle";
import { erc20Balance, poolPriceUsd } from "./chain";
import { USDC, WETH } from "./config";

export interface AgentState {
  lastTriggerAt: string | null;
  /** Swap wallet created by /admin/create-swap-wallet, when not set in vars. */
  swapWallet: { id: string; address: string } | null;
}

export interface RunOptions {
  manual?: boolean;
  /** Force a dry run even when DRY_RUN=false. A request cannot force a live run. */
  dryRun?: boolean;
  /** Skip the decision and swap this (still researched and recorded; caps apply). */
  force?: { side: "buy" | "sell"; usd: number } | null;
}

export interface EventRun {
  id: string;
  at: string;
  day: string;
  dryRun: boolean;
  trigger: SwapEvent & { manual: boolean };
  research: {
    considered: number;
    bought: Array<{
      key: string;
      host: string;
      path: string;
      method: string;
      verdict: string;
      reason: string;
      quotedUsd: number | null;
      amountUsd: number | null;
      tx: string | null;
      network: string | null;
      checks: Array<{ name: string; result: string; detail: string }> | null;
      /** Whether Claude's decision rested on it; how many decisions in a row did not. */
      usedByLlm?: boolean;
      unusedStreak?: number;
      unusedWhy?: string | null;
    }>;
    spentUsd: number;
    pendingUsd: number;
    skipped: ResearchResult["skipped"];
  };
  /** The decision; `llm` without its full input (kept in the agent's own SQLite, GET /admin/runs/:id). */
  decision: Omit<TriggerDecision, "llm"> & { llm: (Omit<LlmCall, "input"> & { inputChars: number; inputSha256: string }) | null };
  /** What was sent to the swap step, after the caps. */
  plan: { side: "buy" | "sell"; usd: number; proposedUsd: number; refused: string | null; forced: boolean } | null;
  /** The two wallets of the Autonomous Trading P&L. */
  wallets: { x402: string | null; swap: string | null };
  swap: SwapRecord | null;
  notes: string[];
  errors: string[];
}

export interface Review {
  runId: string;
  at: string;
  dryRun: boolean;
  side: "buy" | "sell";
  priceThen: number | null;
  priceNow: number;
  usdIn: number;
  /** Mark-to-market P&L at the pool price, gas included (paper P&L for a dry run, from the quote). */
  pnlUsd: number | null;
}

const RUNS_KEY = "event_runs";
const REVIEWS_KEY = "event_reviews";
const PER_CALL_DATA_CAP_USD = 0.01;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class SwapAgent extends Agent<Env, AgentState> {
  initialState: AgentState = { lastTriggerAt: null, swapWallet: null };
  private sources: { at: number; value: Awaited<ReturnType<typeof loadSources>> } | null = null;

  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, at TEXT, day TEXT, json TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS reviews (run_id TEXT PRIMARY KEY, at TEXT, json TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS seen (tx TEXT PRIMARY KEY, at TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, data_usd REAL, swap_usd REAL, triggers INTEGER, swaps INTEGER)`;
    this.sql`CREATE TABLE IF NOT EXISTS llm_io (run_id TEXT PRIMARY KEY, at TEXT, json TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS data_unused (key TEXT PRIMARY KEY, streak INTEGER, at TEXT)`;
  }

  private cfg(): Settings {
    return settings(this.env);
  }

  private creds(): CircleCreds | null {
    const { CIRCLE_API_KEY: apiKey, CIRCLE_ENTITY_SECRET: entitySecret } = this.env;
    return apiKey && entitySecret ? { apiKey, entitySecret } : null;
  }

  private swapWallet(): { id: string; address: string } | null {
    if (this.env.SWAP_WALLET_ID && this.env.SWAP_WALLET_ADDRESS) return { id: this.env.SWAP_WALLET_ID, address: this.env.SWAP_WALLET_ADDRESS };
    return this.state.swapWallet;
  }

  private today(day: string) {
    const r = this.sql<{ data_usd: number; swap_usd: number; triggers: number; swaps: number }>`SELECT data_usd, swap_usd, triggers, swaps FROM daily WHERE day = ${day}`;
    return r[0] ?? { data_usd: 0, swap_usd: 0, triggers: 0, swaps: 0 };
  }

  private addToday(day: string, add: { data?: number; swap?: number; triggers?: number; swaps?: number }) {
    const t = this.today(day);
    this.sql`INSERT OR REPLACE INTO daily (day, data_usd, swap_usd, triggers, swaps) VALUES (${day}, ${t.data_usd + (add.data ?? 0)}, ${t.swap_usd + (add.swap ?? 0)}, ${t.triggers + (add.triggers ?? 0)}, ${t.swaps + (add.swaps ?? 0)})`;
  }

  private upstash() {
    const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token } = this.env;
    return url && token ? { url, token } : null;
  }

  private async publish(key: string, value: unknown) {
    const u = this.upstash();
    if (!u) return;
    try {
      await upstashCommand(["LPUSH", key, JSON.stringify(value)], u);
      await upstashCommand(["LTRIM", key, 0, 999], u);
    } catch (err) {
      console.warn(`[EDGE] upstash ${key}: ${String(err)}`);
    }
  }

  /** Dedupe and cooldown; then the run is scheduled (or run inline when `wait`). */
  async accept(event: SwapEvent, opts: RunOptions & { wait?: boolean } = {}): Promise<{ accepted: boolean; reason: string; run?: EventRun }> {
    const cfg = this.cfg();
    const now = Date.now();
    if (event.tx && this.sql`SELECT tx FROM seen WHERE tx = ${event.tx}`.length) return { accepted: false, reason: `already seen ${event.tx}` };
    if (!opts.manual && this.state.lastTriggerAt && now - Date.parse(this.state.lastTriggerAt) < cfg.cooldownMs) {
      return { accepted: false, reason: `cooldown: last trigger ${this.state.lastTriggerAt}, ${cfg.cooldownMs / 60_000} min` };
    }
    if (event.tx) this.sql`INSERT OR IGNORE INTO seen (tx, at) VALUES (${event.tx}, ${new Date(now).toISOString()})`;
    // A manual test run neither waits for nor starts the webhook cooldown.
    if (!opts.manual) this.setState({ ...this.state, lastTriggerAt: new Date(now).toISOString() });
    if (opts.wait) return { accepted: true, reason: "ran", run: await this.run({ event, opts }) };
    await this.schedule(1, "runScheduled", { event, opts });
    return { accepted: true, reason: "scheduled" };
  }

  async runScheduled(payload: { event: SwapEvent; opts: RunOptions }) {
    await this.run(payload);
  }

  /** Seller Probe's curated.json and x402 Endpoint lookups, cached 3 hours (SP_BUY_CURATED_URL from vars, as on Railway). */
  private async curated() {
    if (!this.sources || Date.now() - this.sources.at > 3 * 3_600_000) this.sources = { at: Date.now(), value: await loadSources() };
    return this.sources.value;
  }

  private x402Client(cfg: Settings, capUsd: number): ProbeClient | null {
    const creds = this.creds();
    const id = this.env.X402_WALLET_ID;
    const address = this.env.X402_WALLET_ADDRESS;
    if (!creds || !id || !address) return null;
    const paying = buildEvmPayingClient({
      signer: circleSigner(creds, id, address),
      allow: (price) => price <= PER_CALL_DATA_CAP_USD && price <= capUsd + 1e-9,
    });
    return { fetch: paying.fetch, lastPaymentHeader: paying.lastPaymentHeader, takeChallenge: () => undefined, walletAddress: address, networks: ["eip155:8453"] };
  }

  async run({ event, opts }: { event: SwapEvent; opts: RunOptions }): Promise<EventRun> {
    const cfg = this.cfg();
    const at = new Date();
    const day = jstDay(at);
    const dryRun = cfg.dryRun || opts.dryRun === true;
    const run: EventRun = {
      id: `${at.toISOString()}-${(event.tx || "manual").slice(0, 10)}`,
      at: at.toISOString(),
      day,
      dryRun,
      trigger: { ...event, manual: !!opts.manual },
      research: { considered: 0, bought: [], spentUsd: 0, pendingUsd: 0, skipped: [] },
      decision: { action: "hold", reason: "not decided", sizeUsd: 0, usedData: [], unusedData: [], market: { priceUsd: null, priceFrom: null }, llm: null },
      plan: null,
      wallets: { x402: this.env.X402_WALLET_ADDRESS ?? null, swap: this.swapWallet()?.address ?? null },
      swap: null,
      notes: [],
      errors: [],
    };
    this.addToday(day, { triggers: 1 });
    const pool = event.pool || cfg.pools[0];

    // 1. Research.
    let bought: Awaited<ReturnType<typeof research>>["bought"] = [];
    try {
      const src = await this.curated();
      const { targets, considered } = researchTargets(src.items, src.catalog, at);
      run.research.considered = considered;
      const dailyLeft = Math.max(0, cfg.dataDailyUsd - this.today(day).data_usd);
      const client = this.x402Client(cfg, Math.min(cfg.dataPerTriggerUsd, dailyLeft));
      if (!client) run.notes.push("x402 wallet or Circle credentials not configured: data not paid");
      const r = await research(targets, { client, perTriggerUsd: cfg.dataPerTriggerUsd, dailyLeftUsd: dailyLeft });
      bought = r.bought;
      run.research.spentUsd = r.spentUsd;
      run.research.pendingUsd = r.pendingUsd;
      run.research.skipped = r.skipped;
      run.research.bought = r.bought.map((b) => ({
        key: b.key,
        host: b.record.host,
        path: new URL(b.record.request.url).pathname,
        method: b.record.request.method,
        verdict: b.record.verdict,
        reason: b.record.verdict_reason,
        quotedUsd: b.record.quoted_usd,
        amountUsd: b.record.amount_usd,
        tx: b.record.tx,
        network: b.record.network,
        checks: b.record.checks,
      }));
      this.addToday(day, { data: r.spentUsd + r.pendingUsd });
    } catch (err) {
      run.errors.push(`research: ${String(err).slice(0, 300)}`);
    }

    // 2. Decide: Claude reads the trigger and the bought data (code-side guards in decide.ts).
    try {
      const wallet = this.swapWallet();
      const balances = wallet
        ? await Promise.all([erc20Balance(cfg.baseRpc, USDC, wallet.address), erc20Balance(cfg.baseRpc, WETH, wallet.address)])
            .then(([u, w]) => ({ usdc: Number(u) / 1e6, weth: Number(w) / 1e18 }))
            .catch(() => null)
        : null;
      const leftToday = Math.max(0, cfg.swapDailyMaxUsd - this.today(day).swap_usd);
      const d = this.env.ANTHROPIC_API_KEY
        ? await decide(event, bought, pool, {
            client: new Anthropic({ apiKey: this.env.ANTHROPIC_API_KEY }),
            model: cfg.llmModel,
            effort: cfg.llmEffort,
            caps: { swapMaxUsd: cfg.swapMaxUsd, swapLeftTodayUsd: leftToday, slippagePct: cfg.slippagePct },
            balances,
          })
        : null;
      if (!d) {
        run.decision = { ...run.decision, reason: "Claude API key not configured: no decision" };
      } else {
        const { llm, ...rest } = d;
        let summary: EventRun["decision"]["llm"] = null;
        if (llm) {
          const raw = JSON.stringify(llm.input);
          const { input: _input, ...kept } = llm;
          summary = { ...kept, inputChars: raw.length, inputSha256: await sha256Hex(raw) };
          this.sql`INSERT OR REPLACE INTO llm_io (run_id, at, json) VALUES (${run.id}, ${run.at}, ${JSON.stringify(llm)})`;
        }
        run.decision = { ...rest, llm: summary };
        // Which bought data Claude used; a run of "not used" per key shows in the record.
        if (llm && llm.output && !llm.error) {
          for (const b of run.research.bought) {
            const used = d.usedData.includes(b.key);
            const prev = this.sql<{ streak: number }>`SELECT streak FROM data_unused WHERE key = ${b.key}`[0]?.streak ?? 0;
            const streak = used ? 0 : prev + 1;
            this.sql`INSERT OR REPLACE INTO data_unused (key, streak, at) VALUES (${b.key}, ${streak}, ${run.at})`;
            b.usedByLlm = used;
            b.unusedStreak = streak;
            b.unusedWhy = d.unusedData.find((u) => u.key === b.key)?.why ?? null;
          }
        }
      }
    } catch (err) {
      run.errors.push(`decide: ${String(err).slice(0, 300)}`);
    }

    // 3. Swap, within the caps.
    const side = opts.force?.side ?? (run.decision.action === "hold" ? null : run.decision.action);
    if (side) {
      const proposed = opts.force?.usd ?? run.decision.sizeUsd;
      const leftToday = Math.max(0, cfg.swapDailyMaxUsd - this.today(day).swap_usd);
      // Over a cap: not sent (as instructed), never cut down to fit.
      const usd = proposed;
      const refused =
        proposed > cfg.swapMaxUsd + 1e-9
          ? `over the per-swap cap $${cfg.swapMaxUsd}`
          : proposed > leftToday + 1e-9
            ? `over the daily cap $${cfg.swapDailyMaxUsd} (left $${leftToday.toFixed(2)})`
            : null;
      run.plan = { side, usd, proposedUsd: proposed, refused, forced: !!opts.force };
      const wallet = this.swapWallet();
      const creds = this.creds();
      const price = run.decision.market.priceUsd ?? (await poolPriceUsd(cfg.baseRpc, pool).catch(() => null));
      if (refused) run.notes.push(`swap not sent: $${proposed.toFixed(2)} is ${refused}`);
      else if (usd < 0.5) run.notes.push(`swap not sent: $${usd.toFixed(2)} is below $0.50`);
      else if (!wallet || !creds || !this.env.UNISWAP_API_KEY) run.notes.push("swap wallet, Circle credentials or Uniswap API key not configured: swap not attempted");
      else if (side === "sell" && !price) run.notes.push("no WETH price to size a sell");
      else {
        run.swap = await executeSwap(
          { side, usd, priceUsd: price ?? 0 },
          {
            creds,
            walletId: wallet.id,
            wallet: wallet.address,
            signer: circleSigner(creds, wallet.id, wallet.address),
            uniswapKey: this.env.UNISWAP_API_KEY,
            rpcUrl: cfg.baseRpc,
            slippagePct: cfg.slippagePct,
            quoteMaxAgeMs: cfg.quoteMaxAgeMs,
            dryRun,
          }
        );
        if (!dryRun && run.swap.receipt?.ok) this.addToday(day, { swap: usd, swaps: 1 });
        if (run.swap.quote || run.swap.receipt) await this.schedule(cfg.reviewAfterSec, "review", { runId: run.id });
      }
    }

    this.sql`INSERT OR REPLACE INTO runs (id, at, day, json) VALUES (${run.id}, ${run.at}, ${day}, ${JSON.stringify(run)})`;
    await this.publish(RUNS_KEY, run);
    console.log(`[EDGE] ${run.id} ${run.decision.action}${run.swap ? ` swap ${run.swap.side} $${run.swap.usd} ${run.swap.error ?? run.swap.circle?.txHash ?? "dry"}` : ""}`);
    return run;
  }

  /** Mark a swap to the pool price an hour later. A dry run is marked from its quote (paper). */
  async review({ runId }: { runId: string }): Promise<Review | null> {
    const row = this.sql<{ json: string }>`SELECT json FROM runs WHERE id = ${runId}`[0];
    if (!row) return null;
    const run = JSON.parse(row.json) as EventRun;
    const s = run.swap;
    if (!s) return null;
    const cfg = this.cfg();
    const priceNow = await poolPriceUsd(cfg.baseRpc, run.trigger.pool || cfg.pools[0]);
    const buy = s.side === "buy";
    let pnl: number | null = null;
    if (s.receipt?.ok) {
      const weth = Number(BigInt(buy ? s.receipt.amountOut : s.receipt.amountIn)) / 1e18;
      const usdc = Number(BigInt(buy ? s.receipt.amountIn : s.receipt.amountOut)) / 1e6;
      pnl = (buy ? weth * priceNow - usdc : usdc - weth * priceNow) - s.receipt.gasEth * priceNow;
    } else if (s.quote?.amountOut) {
      const out = Number(BigInt(s.quote.amountOut));
      const inn = Number(BigInt(s.amountIn));
      pnl = buy ? (out / 1e18) * priceNow - inn / 1e6 : out / 1e6 - (inn / 1e18) * priceNow;
    }
    const review: Review = {
      runId,
      at: new Date().toISOString(),
      dryRun: run.dryRun,
      side: s.side,
      priceThen: s.fillPriceUsd ?? run.decision.market.priceUsd,
      priceNow,
      usdIn: s.usd,
      pnlUsd: pnl === null ? null : Math.round(pnl * 1e4) / 1e4,
    };
    this.sql`INSERT OR REPLACE INTO reviews (run_id, at, json) VALUES (${runId}, ${review.at}, ${JSON.stringify(review)})`;
    await this.publish(REVIEWS_KEY, review);
    return review;
  }

  /** The full Claude input and output of one run. */
  async llmIo(runId: string) {
    const row = this.sql<{ json: string }>`SELECT json FROM llm_io WHERE run_id = ${runId}`[0];
    return row ? JSON.parse(row.json) : null;
  }

  async status() {
    const cfg = this.cfg();
    const day = jstDay();
    const runs = this.sql<{ json: string }>`SELECT json FROM runs ORDER BY at DESC LIMIT 20`.map((r) => JSON.parse(r.json) as EventRun);
    const reviews = this.sql<{ json: string }>`SELECT json FROM reviews ORDER BY at DESC LIMIT 50`.map((r) => JSON.parse(r.json) as Review);
    return {
      dryRun: cfg.dryRun,
      pools: cfg.pools,
      caps: { minEventUsd: cfg.minEventUsd, cooldownMin: cfg.cooldownMs / 60_000, dataPerTriggerUsd: cfg.dataPerTriggerUsd, dataDailyUsd: cfg.dataDailyUsd, swapMaxUsd: cfg.swapMaxUsd, swapDailyMaxUsd: cfg.swapDailyMaxUsd, slippagePct: cfg.slippagePct, quoteMaxAgeSec: cfg.quoteMaxAgeMs / 1000, reviewAfterSec: cfg.reviewAfterSec },
      today: { day, ...this.today(day) },
      lastTriggerAt: this.state.lastTriggerAt,
      wallets: { x402: this.env.X402_WALLET_ADDRESS ?? null, swap: this.swapWallet()?.address ?? null },
      dataUnused: this.sql<{ key: string; streak: number; at: string }>`SELECT key, streak, at FROM data_unused ORDER BY streak DESC`,
      llm: { model: cfg.llmModel, effort: cfg.llmEffort },
      configured: {
        claude: !!this.env.ANTHROPIC_API_KEY,
        circle: !!this.creds(),
        uniswap: !!this.env.UNISWAP_API_KEY,
        alchemy: !!this.env.ALCHEMY_SIGNING_KEY,
        upstash: !!this.upstash(),
      },
      runs,
      reviews,
    };
  }

  /** Circle facts for the report: the account type of each wallet. */
  async walletInfo() {
    const creds = this.creds();
    if (!creds) return { error: "Circle credentials not configured" };
    const out: Record<string, unknown> = {};
    for (const [name, id] of [["x402", this.env.X402_WALLET_ID], ["swap", this.swapWallet()?.id]] as const) {
      if (!id) continue;
      try {
        const w = await getWallet(creds, id);
        out[name] = { address: w.address, blockchain: w.blockchain, accountType: w.accountType, state: w.state, walletSetId: w.walletSetId };
      } catch (err) {
        out[name] = { error: String(err).slice(0, 200) };
      }
    }
    return out;
  }

  /** Create the swap wallet once (EOA on Base, same wallet set as the x402 wallet). */
  async createSwapWallet(): Promise<{ id: string; address: string; created: boolean } | { error: string }> {
    const have = this.swapWallet();
    if (have) return { ...have, created: false };
    const creds = this.creds();
    if (!creds) return { error: "Circle credentials not configured" };
    let setId = this.env.CIRCLE_WALLET_SET_ID;
    if (!setId && this.env.X402_WALLET_ID) setId = (await getWallet(creds, this.env.X402_WALLET_ID)).walletSetId;
    if (!setId) return { error: "no wallet set: set CIRCLE_WALLET_SET_ID or X402_WALLET_ID" };
    const w = await createSwapWallet(creds, setId);
    this.setState({ ...this.state, swapWallet: { id: w.id, address: w.address } });
    return { id: w.id, address: w.address, created: true };
  }
}
