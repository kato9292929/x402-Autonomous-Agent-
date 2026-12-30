import "dotenv/config";
import cron from "node-cron";
import { initX402Fetch, getSolanaPayerAddress } from "./x402";
import { logBalances } from "./balance-guard";
import { setBalanceWarnings } from "./notify";
import { runModeA } from "./modes/modeA";
import { runModeB } from "./modes/modeB";
import { runModeC, queueModeC } from "./modes/modeC";
import { runModeD } from "./modes/modeD";
import { runOsdConsumption } from "./jobs/osd-consumption";
import { runSpBuy, spBuyEnabled } from "./spbuy/run";
import { runExternalProbe } from "./jobs/external-probe";
import { runCatalystSweep, runEdinetSweep } from "./jobs/catalyst-sweep";
import { runCatalystAutopilot, runEdinetAutopilot } from "./jobs/catalyst-autopilot";
import { runMxeJob } from "./jobs/mxe-trades";
import { mxeJobEnabled } from "./mxe/flags";
import { startHttpServer } from "./server";
import { scheduledBuysOn, STOPPED_AT } from "./scheduled-buys";
import { accept as acceptTrade, reviewDue as reviewDueTrades } from "./trading/agent";
import { watchOnce } from "./trading/watch";
import { setAfterLive, tick as selectTick } from "./trading/select";
import { afterSelect as paperAfterSelect, review as paperReview } from "./trading/paper/engine";
import { settings as tradingSettings } from "./trading/config";

async function dailyRun(): Promise<void> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`[AGENT] Daily run — ${new Date().toISOString()}`);
  console.log(`${"=".repeat(60)}`);
  // Advisory: says the wallet balances out loud before spending. Never blocks
  // the run — not knowing the balance is not a reason to skip the day's work.
  const balanceWarnings = await logBalances(getSolanaPayerAddress()).catch(
    (err: unknown) => {
      console.warn(`[BALANCE] check failed: ${String(err)}`);
      return [] as string[];
    }
  );
  setBalanceWarnings(balanceWarnings);
  const modeBLog = await runModeB();
  await runModeA(modeBLog);
  await runModeD();
  await runOsdConsumption();
  // External endpoints Seller Probe found 説明どおり, bought the way it bought them.
  if (spBuyEnabled()) {
    await runSpBuy().catch((err: unknown) => console.error(`[SP-BUY] run failed: ${String(err)}`));
  }
}

async function weeklyRun(): Promise<void> {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`[AGENT] Weekly run — ${new Date().toISOString()}`);
  console.log(`${"=".repeat(60)}`);
  await queueModeC();
}

/**
 * CLI flags that make the process a one-shot command rather than the long-running
 * agent. When any is present we run just that command and exit — no HTTP server,
 * no cron, no autopilots. Running them inside the full agent would bind :8080
 * alongside the deployed service (EADDRINUSE) and arm a second set of schedulers.
 */
const ONE_SHOT_FLAGS = [
  "--run-now",
  "--run-weekly",
  "--run-osd",
  "--run-mode-d",
  "--probe-run0",
  "--probe-sweep",
  "--catalyst-run0",
  "--catalyst-sweep",
  "--edinet-run0",
  "--edinet-sweep",
  "--mxe-run",
];

/** Dispatch the requested one-shot command(s). Paid ones need paymentsReady. */
async function runOneShots(paymentsReady: boolean): Promise<void> {
  const requirePayments = (flag: string): boolean => {
    if (paymentsReady) return true;
    console.error(`[AGENT] ${flag} skipped — x402 payment layer is not initialised`);
    return false;
  };

  if (process.argv.includes("--run-now") && requirePayments("--run-now")) {
    console.log("\n[AGENT] Manual run triggered");
    await dailyRun();
  }
  if (process.argv.includes("--run-weekly") && requirePayments("--run-weekly")) {
    console.log("\n[AGENT] Manual weekly run triggered (queuing for approval)");
    await weeklyRun();
  }
  if (process.argv.includes("--run-osd") && requirePayments("--run-osd")) {
    console.log("\n[AGENT] Manual osd-consumption run triggered");
    await runOsdConsumption();
  }
  // run 0: 課金ゼロ。支払い層が無くても走れる(素の fetch のみ)。
  if (process.argv.includes("--probe-run0")) {
    console.log("\n[AGENT] External probe — run 0 (discovery only, no payments)");
    await runExternalProbe({ mode: "discovery" });
  }
  if (process.argv.includes("--probe-sweep") && requirePayments("--probe-sweep")) {
    console.log("\n[AGENT] External probe — weekly sweep (paid)");
    await runExternalProbe({ mode: "sweep" });
  }
  if (process.argv.includes("--catalyst-run0")) {
    console.log("\n[AGENT] Catalyst sweep — run 0 (discovery only, no payments)");
    await runCatalystSweep({ mode: "discovery" });
  }
  if (process.argv.includes("--catalyst-sweep") && requirePayments("--catalyst-sweep")) {
    console.log("\n[AGENT] Catalyst sweep — weekly (paid, Solana)");
    await runCatalystSweep({ mode: "sweep" });
  }
  if (process.argv.includes("--edinet-run0")) {
    console.log("\n[AGENT] EDINET sweep — run 0 (discovery only, no payments)");
    await runEdinetSweep({ mode: "discovery" });
  }
  if (process.argv.includes("--edinet-sweep") && requirePayments("--edinet-sweep")) {
    console.log("\n[AGENT] EDINET sweep — weekly (paid, Solana)");
    await runEdinetSweep({ mode: "sweep" });
  }
  // The MXE job builds its own signers (devnet queuer, internal agent wallets),
  // so it does not wait on the daily run's payment layer.
  if (process.argv.includes("--mxe-run")) {
    console.log("\n[AGENT] MXE job — functions enabled by MXE_F1…F5_ENABLED");
    await runMxeJob();
  }
  if (process.argv.includes("--run-mode-d") && requirePayments("--run-mode-d")) {
    console.log("\n[AGENT] Manual Mode D (osd alpha consumption) run triggered");
    await runModeD();
  }
}

async function main(): Promise<void> {
  // One-shot CLI invocation: run the command and exit. Do NOT start the HTTP
  // server, cron, or autopilots — those belong only to the deployed service, and
  // starting them here would collide with it (EADDRINUSE on :8080).
  if (ONE_SHOT_FLAGS.some((f) => process.argv.includes(f))) {
    let ready = false;
    try {
      await initX402Fetch();
      ready = true;
    } catch (err) {
      console.error("[AGENT] x402 payment init failed (unpaid commands still run):", err);
    }
    await runOneShots(ready);
    return;
  }

  // The HTTP server (dashboard + API) is read-only and does not need the
  // payment layer. Bring it up first and keep it up.
  startHttpServer();

  // Autonomous Trading, checked once a minute:
  //   V2 (default): the trending select cycle (hourly) and the exit review of
  //   open positions (every 5 min); TRADING_SELECT=false stops the select.
  //   V1: the WETH pool's Swap-log watcher, only with TRADING_WATCH=true; its
  //   swaps are reviewed an hour later (Upstash holds what is due).
  // The paper strategies follow each live cycle and review (src/trading/paper; TRADING_PAPER_STRATEGIES=false stops them).
  setAfterLive({ select: paperAfterSelect, review: paperReview });
  setInterval(() => {
    if (tradingSettings().watch) void watchOnce((e) => acceptTrade(e, {}));
    reviewDueTrades().catch((err) => console.warn(`[TRADING] review loop: ${String(err)}`));
    void selectTick().catch((err) => console.warn(`[TRADING] select loop: ${String(err)}`));
  }, 60_000).unref();

  // Initialising the payment layer touches the Circle API (fetches the entity
  // public key, prepares the signers). A blip there must NOT take down the
  // process: doing so kills the HTTP server that is already listening, Railway
  // restart-loops, and the domain reads "server not found" — a payment problem
  // presenting as a total outage. So a failure here is logged loudly and the
  // service keeps serving; the day's runs then fail per-run (fetchWithPayment
  // throws "not initialized", caught by each cron handler) instead of crashing
  // the whole container.
  let paymentsReady = false;
  try {
    await initX402Fetch();
    paymentsReady = true;
  } catch (err) {
    console.error(
      "[AGENT] x402 payment init FAILED — dashboard stays up, but paid runs " +
        "will be skipped until the next successful deploy/restart:",
      err
    );
  }

  // Every scheduled purchase below hangs on this one switch (scheduled-buys.ts).
  // The trading loop above has its own switches and is not affected.
  const buysOn = scheduledBuysOn();

  // Mode A + B + osd-consumption: every day at 06:00 JST (21:00 UTC)
  if (buysOn) cron.schedule("0 21 * * *", async () => {
    if (!paymentsReady) {
      console.error("[AGENT] Daily run skipped — x402 payment layer is not initialised");
      return;
    }
    try {
      await dailyRun();
    } catch (err) {
      console.error("[AGENT] Daily run failed:", err);
    }
  });

  // Mode C: every Monday at 06:00 JST (21:00 UTC) — queues for human approval
  cron.schedule("0 21 * * 1", async () => {
    if (!paymentsReady) {
      console.error("[AGENT] Weekly run skipped — x402 payment layer is not initialised");
      return;
    }
    try {
      await weeklyRun();
    } catch (err) {
      console.error("[AGENT] Weekly run failed:", err);
    }
  });

  // External probe: every Monday at 09:00 JST (00:00 UTC). Off unless enabled,
  // so it cannot start spending on third parties by merely being deployed.
  if (buysOn && process.env.PROBE_ENABLED === "true") {
    cron.schedule("0 0 * * 1", async () => {
      if (!paymentsReady) {
        console.error("[PROBE] Weekly sweep skipped — x402 payment layer is not initialised");
        return;
      }
      try {
        await runExternalProbe({ mode: "sweep" });
      } catch (err) {
        console.error("[PROBE] Weekly sweep failed:", err);
      }
    });
  }

  // Catalyst sweep: every Wednesday at 09:00 JST (00:00 UTC) — a slot that does
  // not collide with the daily run (21:00 UTC) or Mode C / probe (Mon).
  // Scheduled at most once, by whichever path enabled it (autopilot on success,
  // or the manual CATALYST_SWEEP_ENABLED flag).
  let catalystScheduled = false;
  const scheduleCatalystWeekly = (): void => {
    if (catalystScheduled) return;
    catalystScheduled = true;
    cron.schedule("0 0 * * 3", async () => {
      if (!paymentsReady) {
        console.error("[CATALYST] Weekly sweep skipped — x402 payment layer is not initialised");
        return;
      }
      try {
        await runCatalystSweep({ mode: "sweep" });
      } catch (err) {
        console.error("[CATALYST] Weekly sweep failed:", err);
      }
    });
    console.log("[CATALYST] Weekly sweep scheduled — Weds 09:00 JST (00:00 UTC)");
  };

  // Autopilot: the agent onboards itself (run0 → 1-ticker mainnet smoke → live)
  // and schedules the weekly sweep on success. Off unless CATALYST_AUTOPILOT=true
  // and payments initialised, so a deploy alone never starts paying. Runs in the
  // background so a slow/paid onboarding never blocks the HTTP server or crons.
  if (buysOn && process.env.CATALYST_AUTOPILOT === "true" && paymentsReady) {
    console.log("[CATALYST-AUTOPILOT] armed — self-onboarding in the background");
    void runCatalystAutopilot({ onLive: scheduleCatalystWeekly }).catch((err) =>
      console.error("[CATALYST-AUTOPILOT] failed:", err)
    );
  } else if (buysOn && process.env.CATALYST_SWEEP_ENABLED === "true") {
    // Manual gate: a human confirmed the wiring and just wants the schedule.
    scheduleCatalystWeekly();
  }

  // EDINET sweep: every Thursday at 09:00 JST (00:00 UTC) — its own slot, clear
  // of catalyst (Weds). Same autopilot / manual-gate shape as catalyst.
  let edinetScheduled = false;
  const scheduleEdinetWeekly = (): void => {
    if (edinetScheduled) return;
    edinetScheduled = true;
    cron.schedule("0 0 * * 4", async () => {
      if (!paymentsReady) {
        console.error("[EDINET] Weekly sweep skipped — x402 payment layer is not initialised");
        return;
      }
      try {
        await runEdinetSweep({ mode: "sweep" });
      } catch (err) {
        console.error("[EDINET] Weekly sweep failed:", err);
      }
    });
    console.log("[EDINET] Weekly sweep scheduled — Thu 09:00 JST (00:00 UTC)");
  };

  if (buysOn && process.env.EDINET_AUTOPILOT === "true" && paymentsReady) {
    console.log("[EDINET-AUTOPILOT] armed — self-onboarding in the background");
    void runEdinetAutopilot({ onLive: scheduleEdinetWeekly }).catch((err) =>
      console.error("[EDINET-AUTOPILOT] failed:", err)
    );
  } else if (buysOn && process.env.EDINET_SWEEP_ENABLED === "true") {
    scheduleEdinetWeekly();
  }

  // MXE job: daily at 07:30 JST (22:30 UTC), after the 06:00 run and apart
  // from it. Off unless MXE_ENABLED=true; each function has its own flag.
  if (mxeJobEnabled()) {
    cron.schedule("30 22 * * *", async () => {
      try {
        await runMxeJob();
      } catch (err) {
        console.error("[MXE] job failed:", err);
      }
    });
  }

  console.log("x402 Autonomous Agent started");
  if (!buysOn) console.log(`  Scheduled purchases:       STOPPED since ${STOPPED_AT} (SCHEDULED_BUYS=true starts them): daily run, external probe, catalyst and EDINET sweeps`);
  console.log("  Mode A + B + D + osd:      daily   at 06:00 JST (21:00 UTC)");
  console.log("  Mode C:                    Mondays at 06:00 JST (21:00 UTC)");
  console.log(
    `  External probe:            Mondays at 09:00 JST (00:00 UTC) — ${
      process.env.PROBE_ENABLED === "true" ? "enabled" : "disabled (PROBE_ENABLED)"
    }`
  );
  console.log(
    `  MXE (Arcium):              daily   at 07:30 JST (22:30 UTC) — ${
      mxeJobEnabled() ? "enabled" : "disabled (MXE_ENABLED)"
    }`
  );
  console.log(
    `  Catalyst sweep (Solana):   Weds    at 09:00 JST (00:00 UTC) — ${
      process.env.CATALYST_AUTOPILOT === "true"
        ? "autopilot (self-onboarding)"
        : process.env.CATALYST_SWEEP_ENABLED === "true"
          ? "enabled (manual)"
          : "disabled (CATALYST_AUTOPILOT / CATALYST_SWEEP_ENABLED)"
    }`
  );
  console.log(
    `  EDINET sweep (Solana):     Thu     at 09:00 JST (00:00 UTC) — ${
      process.env.EDINET_AUTOPILOT === "true"
        ? "autopilot (self-onboarding)"
        : process.env.EDINET_SWEEP_ENABLED === "true"
          ? "enabled (manual)"
          : "disabled (EDINET_AUTOPILOT / EDINET_SWEEP_ENABLED)"
    }`
  );

}

main().catch((err) => {
  console.error("[AGENT] Fatal startup error:", err);
  process.exit(1);
});
