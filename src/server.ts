import { baseWallets } from "./store/base-wallets";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import QRCode from "qrcode";
import { IDKit, proofOfHuman, type IDKitRequest } from "@worldcoin/idkit-core";
import { signRequest } from "@worldcoin/idkit-core/signing";
import { IDENTITY_REGISTRY, AGENT_REGISTRY_ID } from "./erc8004/contract";
import { findPendingItem, markApproved, listItems } from "./world-id/queue";
import { claimNullifier } from "./world-id/nullifier-store";
import { storeSession, getSession, deleteSession } from "./world-id/idkit-sessions";
import { runModeC } from "./modes/modeC";
import { cachedList, memo } from "./store/list-cache";
import { upstashConfigured } from "./store/upstash-rest";
import { loadRuns } from "./store/run-store";
import { backfillContent } from "./content-check";
import { ENDPOINTS_MODE_B, ENDPOINTS_MODE_C, ENDPOINTS_MODE_D, stoppedEndpoints } from "./config";
import { modeAInputStopped } from "./modes/modeA";
import { buildSamples } from "./store/samples";
import { loadDecisions } from "./store/decision-store";
import { loadSweepSummaries } from "./store/sweep-summary";
import { EDINET_SURFACE, osdBase } from "./paycall/surface";
import { loadSweepItems } from "./store/sweep-items";
import { loadProbeRuns } from "./store/probe-store";
import { buildPaidList } from "./paid-apis";
import { scheduledBuysStopped } from "./scheduled-buys";
import { isSiteAsset as siteAsset, isPicture } from "./site-assets";
import { articlePage, articles, LATEST_MARK, latestCards, listPage } from "./updates";
import { publicRuns } from "./store/nansen-labels";
import { loadEventReviews, loadEventRuns, loadExitRuns, loadPerformanceRuns, loadPositions, loadSelectRuns, poolPriceUsd, summarizeEvents, walletHoldings } from "./store/event-store";
import { buildPerformance } from "./store/performance";
import { ATTRIBUTION, buildLog, dayPage, daysOf, indexPage, jsonFeed, rssFeed, type LogEntry } from "./store/decision-log";
import * as morpho from "./trading/morpho";
import * as tradingState from "./trading/state";
import { buildLedger, buildTokenLedger } from "./store/event-ledger";
import * as trading from "./trading/agent";
import * as tradingSelect from "./trading/select";
import { clean, deployCheck } from "./trading/deploy-check";
import { paperReport } from "./trading/paper/report";
import * as tradingChains from "./trading/chains";
import type { SwapEvent } from "./trading/swaps";
import { settings as tradingSettings } from "./trading/config";
import { loadSpBuyRuns, loadReconciliations, VERDICT_LABELS, DAILY_CAP_USD, spBuyEnabled } from "./spbuy/run";
import { applyReconciled, RECONCILED } from "./spbuy/reconciled";
import { PROBE_TARGETS } from "./probe/targets";
import { buildDashboardPage } from "./dashboard";
import { handleMxeApi } from "./mxe/api";
import type { WorldIdVerifyResponse } from "./world-id/types";
import type { IDKitResult } from "@worldcoin/idkit-core";
// Re-export IDKitRequest in idkit-sessions.ts uses this type too

interface ExternalDataResponse {
  fetched_at: string | null;
  jin_latest: Record<string, unknown>;
  jin_movers: Record<string, unknown>;
}

function findLatestFile(dir: string, prefix: string): string | null {
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
      .sort()
      .reverse();
    return files[0] ? path.join(dir, files[0]) : null;
  } catch {
    return null;
  }
}

function buildAgentCard(): Record<string, unknown> {
  const baseUrl =
    process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : "https://x402-autonomous-agent-production.up.railway.app";

  const agentIdStr = process.env.ERC8004_AGENT_ID;

  const card: Record<string, unknown> = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "x402 Autonomous Agent",
    description:
      "Autonomous agent that consumes paid data endpoints daily via the x402 payment protocol on Base (EVM) and Solana.",
    services: [
      { name: "web", endpoint: baseUrl },
    ],
    x402Support: true,
    active: true,
    supportedTrust: ["crypto-economic"],
  };

  if (agentIdStr) {
    card.registrations = [
      {
        agentRegistry: AGENT_REGISTRY_ID,
        agentId: agentIdStr,
      },
    ];
  }

  return card;
}

function loadExternalData(): ExternalDataResponse {
  const externalDir = path.join(process.cwd(), "data", "external");
  const empty: ExternalDataResponse = { fetched_at: null, jin_latest: {}, jin_movers: {} };

  const jinLatestPath = findLatestFile(externalDir, "jin-latest-");
  const jinMoversPath = findLatestFile(externalDir, "jin-movers-");

  if (!jinLatestPath && !jinMoversPath) return empty;

  let jin_latest: Record<string, unknown> = {};
  let jin_movers: Record<string, unknown> = {};
  let fetchedAt: string | null = null;

  if (jinLatestPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jinLatestPath, "utf-8")) as {
        fetched_at?: string;
        data?: Record<string, unknown>;
      };
      jin_latest = parsed.data ?? {};
      fetchedAt = parsed.fetched_at ?? null;
    } catch {
      // unreadable — leave empty
    }
  }

  if (jinMoversPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jinMoversPath, "utf-8")) as {
        fetched_at?: string;
        data?: Record<string, unknown>;
      };
      jin_movers = parsed.data ?? {};
      if (!fetchedAt) fetchedAt = parsed.fetched_at ?? null;
    } catch {
      // unreadable — leave empty
    }
  }

  return { fetched_at: fetchedAt, jin_latest, jin_movers };
}

function getRequiredEnv(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env: ${key}`);
  return val;
}

/** The request body as bytes, decoded once, with a size limit. */
function readRawBody(req: http.IncomingMessage, limit = 2_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Constant-time Bearer check against TRADING_TRIGGER_TOKEN. */
function tradingAuthorized(req: http.IncomingMessage): boolean {
  const want = process.env.TRADING_TRIGGER_TOKEN;
  const got = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!want || got.length !== want.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/** Pool price and wallet holdings for /api/events, refreshed at most once a minute. */
let eventsMarket: { at: number; priceNow: number | null; holdings: Record<string, unknown> } | null = null;


/** Morpho's runs and the position's value now (read on chain, kept a minute). */
let morphoCache: { at: number; value: { runs: morpho.MorphoRun[]; assetsUsd: number | null } } | null = null;
const morphoRuns = (): Promise<morpho.MorphoRun[]> => (upstashConfigured() ? cachedList<morpho.MorphoRun>(morpho.MORPHO_RUNS_KEY) : tradingState.listRange<morpho.MorphoRun>(morpho.MORPHO_RUNS_KEY));
/** Stores other jobs write once a day or less: read at most every five minutes, however many visitors. */
const FIVE_MIN = 300_000;
const runsFor = (n: number) => memo(`runs:${n}`, FIVE_MIN, () => loadRuns(n));
const spBuysFor = (n: number) => memo(`spbuy:${n}`, FIVE_MIN, () => loadSpBuyRuns(n));
const reconciliations = () => memo("recon", FIVE_MIN, loadReconciliations);
const probesFor = (n: number) => memo(`probes:${n}`, FIVE_MIN, () => loadProbeRuns(n));
const sweeps = () => memo("sweeps", FIVE_MIN, () => loadSweepSummaries());
async function morphoNow(): Promise<{ runs: morpho.MorphoRun[]; assetsUsd: number | null }> {
  if (morphoCache && Date.now() - morphoCache.at < 60_000) return morphoCache.value;
  const runs = await morphoRuns().catch(() => [] as morpho.MorphoRun[]);
  const assetsUsd = runs.length ? await morpho.morphoAssetsUsd(tradingSettings()) : null;
  morphoCache = { at: Date.now(), value: { runs, assetsUsd } };
  return morphoCache.value;
}

/** The decision log's entries (rebuilt at most every 20 seconds). */
let logCache: { at: number; value: LogEntry[] } | null = null;
async function decisionLog(): Promise<LogEntry[]> {
  if (logCache && Date.now() - logCache.at < 20_000) return logCache.value;
  const [{ selects, exits }, runs] = await Promise.all([loadPerformanceRuns(), morphoRuns().catch(() => [] as morpho.MorphoRun[])]);
  logCache = { at: Date.now(), value: buildLog({ selects: await publicRuns(selects), exits, morpho: runs }) };
  return logCache.value;
}

/** The public JSON shows the trades' P&L and the costs of the trial side by side, never one netted
 *  against the other: the ledgers' `netUsd` stays internal and is left out of every response. */
const publicJson = (data: unknown) => JSON.stringify(data, (k, v) => (k === "netUsd" ? undefined : v));

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = publicJson(data);
  res.setHeader("Content-Type", "application/json");
  res.writeHead(status);
  res.end(body);
}

function getActionForQueue(queueId: string): string {
  return `approve-mode-c-${queueId}`;
}

function isValidQueueAction(action: string): boolean {
  return /^approve-mode-c-[0-9]{8}-[0-9a-f]{8}$/.test(action);
}

function buildApprovePage(queueId: string, qrDataUrl: string, connectorURI: string, requestId: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>x402 Agent — Approve Mode C</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 40px auto; padding: 0 16px; }
    h1 { font-size: 1.25rem; }
    .card { background: #f5f5f5; border-radius: 8px; padding: 16px; margin: 16px 0; }
    img { display: block; margin: 16px auto; width: 240px; height: 240px; }
    a.link { word-break: break-all; font-size: 0.85rem; color: #0070f3; }
    #status { margin-top: 16px; font-weight: bold; }
    .ok { color: green; } .err { color: red; }
  </style>
</head>
<body>
  <h1>x402 Agent — Approve Mode C Run</h1>
  <div class="card">
    <p><strong>Queue ID:</strong> ${queueId}</p>
    <p>Scan with World App to authorize the weekly Mode C data run.</p>
    <img src="${qrDataUrl}" alt="World ID QR code">
    <p>On mobile: <a class="link" href="${connectorURI}">tap here to open World App</a></p>
  </div>
  <div id="status">Waiting for World App scan…</div>
  <script>
    const requestId = ${JSON.stringify(requestId)};
    const queueId = ${JSON.stringify(queueId)};
    const statusEl = document.getElementById('status');

    async function poll() {
      try {
        const res = await fetch('/api/world-id/poll?requestId=' + encodeURIComponent(requestId) + '&queueId=' + encodeURIComponent(queueId));
        const data = await res.json();
        if (data.type === 'confirmed') {
          statusEl.textContent = '✓ Verified! Executing Mode C…';
          statusEl.className = 'ok';
          const execRes = await fetch('/api/world-id/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ proof: data.result, queueId })
          });
          const execData = await execRes.json();
          if (execRes.ok) {
            statusEl.textContent = '✓ Mode C execution started. Check Railway logs.';
          } else {
            statusEl.textContent = '✗ Error: ' + (execData.error || 'unknown');
            statusEl.className = 'err';
          }
          return;
        }
        if (data.type === 'failed') {
          statusEl.textContent = '✗ Verification failed: ' + data.error;
          statusEl.className = 'err';
          return;
        }
        setTimeout(poll, 2000);
      } catch (e) {
        setTimeout(poll, 3000);
      }
    }

    setTimeout(poll, 2000);
  </script>
</body>
</html>`;
}

async function handleApproveGet(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const queueId = url.searchParams.get("id");

  if (!queueId) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Missing ?id= parameter");
    return;
  }

  const item = await findPendingItem(queueId);
  if (!item) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Queue item not found or already approved");
    return;
  }

  const appId = getRequiredEnv("WLD_APP_ID") as `app_${string}`;
  const rpId = getRequiredEnv("WLD_RP_ID");
  const signingKeyHex = getRequiredEnv("WLD_SIGNING_KEY");
  const action = getActionForQueue(queueId);

  const { sig, nonce, createdAt, expiresAt } = signRequest({ signingKeyHex, action });
  const rpContext = { rp_id: rpId, nonce, created_at: createdAt, expires_at: expiresAt, signature: sig };

  const idkitReq = await IDKit.request({
    app_id: appId,
    action,
    rp_context: rpContext,
    allow_legacy_proofs: false,
  }).preset(proofOfHuman());

  storeSession(idkitReq.requestId, idkitReq);

  const qrDataUrl = await QRCode.toDataURL(idkitReq.connectorURI);

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(buildApprovePage(queueId, qrDataUrl, idkitReq.connectorURI, idkitReq.requestId));
}

async function handlePoll(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const requestId = url.searchParams.get("requestId");

  if (!requestId) {
    sendJson(res, 400, { error: "Missing requestId" });
    return;
  }

  const session = getSession(requestId);
  if (!session) {
    sendJson(res, 404, { error: "Session not found" });
    return;
  }

  const status = await session.pollOnce();

  if (status.type === "confirmed") {
    deleteSession(requestId);
    sendJson(res, 200, { type: "confirmed", result: status.result });
    return;
  }
  if (status.type === "failed") {
    deleteSession(requestId);
    sendJson(res, 200, { type: "failed", error: status.error });
    return;
  }
  sendJson(res, 200, { type: status.type });
}

async function handleVerify(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let body: { proof?: IDKitResult; queueId?: string };
  try {
    body = JSON.parse(await readBody(req)) as typeof body;
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" });
    return;
  }

  const { proof, queueId } = body;
  if (!proof || !queueId) {
    sendJson(res, 400, { error: "Missing proof or queueId" });
    return;
  }

  const item = await findPendingItem(queueId);
  if (!item) {
    sendJson(res, 409, { error: "Queue item not found or already approved" });
    return;
  }

  const expectedAction = getActionForQueue(queueId);

  // For uniqueness proofs (v4), action is on the result
  const resultAction = "action" in proof ? (proof as IDKitResultV4Shape).action : undefined;
  if (resultAction !== undefined && resultAction !== expectedAction) {
    sendJson(res, 400, { error: "Action mismatch" });
    return;
  }

  const rpId = getRequiredEnv("WLD_RP_ID");
  const verifyUrl = `https://developer.world.org/api/v4/verify/${encodeURIComponent(rpId)}`;

  let worldRes: Response;
  try {
    worldRes = await fetch(verifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(proof),
    });
  } catch (err) {
    sendJson(res, 502, { error: `World ID verify request failed: ${String(err)}` });
    return;
  }

  if (!worldRes.ok) {
    const text = await worldRes.text().catch(() => "(no body)");
    sendJson(res, 400, { error: `World ID verification failed: HTTP ${worldRes.status} — ${text.slice(0, 300)}` });
    return;
  }

  const worldData = (await worldRes.json()) as WorldIdVerifyResponse;
  const nullifier = worldData.nullifier ?? worldData.results?.[0]?.nullifier;

  if (!nullifier) {
    sendJson(res, 502, { error: "World ID response missing nullifier" });
    return;
  }

  // Atomic claim (SET NX): rejects a replayed / double (nullifier, action).
  const claimed = await claimNullifier(nullifier, expectedAction);
  if (!claimed) {
    sendJson(res, 409, { error: "Nullifier already used for this action" });
    return;
  }

  await markApproved(queueId);

  console.log(`[WORLD-ID] Verified — queueId=${queueId}, nullifier=${nullifier.slice(0, 16)}…`);

  // Fire Mode C in background (don't await — returns 200 immediately)
  runModeC().catch((err: unknown) => {
    console.error("[WORLD-ID] Mode C execution error:", err);
  });

  sendJson(res, 200, { ok: true, message: "Mode C execution started" });
}

// Minimal shape for checking action field on IDKitResultV4
interface IDKitResultV4Shape { action: string }

async function handleRpSig(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let body: { action?: string };
  try {
    body = JSON.parse(await readBody(req)) as typeof body;
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" });
    return;
  }

  const { action } = body;
  if (!action || !isValidQueueAction(action)) {
    sendJson(res, 400, { error: "Invalid or missing action" });
    return;
  }

  const signingKeyHex = getRequiredEnv("WLD_SIGNING_KEY");
  const rpId = getRequiredEnv("WLD_RP_ID");

  const { sig, nonce, createdAt, expiresAt } = signRequest({ signingKeyHex, action });
  sendJson(res, 200, {
    rp_id: rpId,
    nonce,
    created_at: createdAt,
    expires_at: expiresAt,
    signature: sig,
  });
}

export function startHttpServer(): void {
  const port = parseInt(process.env.PORT ?? "3000", 10);

  const server = http.createServer((req, res) => {
    const urlPath = req.url?.split("?")[0] ?? "/";

    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.writeHead(204);
      res.end();
      return;
    }

    // Static routes
    if (urlPath === "/api/latest-external-data" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.writeHead(200);
      res.end(JSON.stringify(loadExternalData()));
      return;
    }

    if (urlPath === "/.well-known/agent-card.json" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.writeHead(200);
      res.end(JSON.stringify(buildAgentCard(), null, 2));
      return;
    }

    if (urlPath === "/health" && req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.writeHead(200);
      res.end(JSON.stringify({ status: "ok", ts: new Date().toISOString() }));
      return;
    }

    // Static preview of the new hero design (site/). Railway gives no PR preview
    // URLs, so the agent serves the candidate design itself at /preview.
    // Landing page (site/) at "/", plus its assets. /preview/ is kept as an
    // alias. The daily-records dashboard moves to /dashboard.
    const isSiteAsset = siteAsset(urlPath);
    if (
      req.method === "GET" &&
      (urlPath === "/" || isSiteAsset || urlPath.startsWith("/preview"))
    ) {
      // Without the trailing slash the browser resolves the page's relative
      // "./styles.css" against /, not /preview/, and every asset 404s.
      if (urlPath === "/preview") {
        res.writeHead(301, { Location: "/preview/" });
        res.end();
        return;
      }
      const rel =
        urlPath === "/" || urlPath === "/preview/"
          ? "index.html"
          : isSiteAsset
            ? urlPath.slice(1)
            : urlPath.slice("/preview/".length);
      const root = path.join(process.cwd(), "site");
      const filePath = path.normalize(path.join(root, rel));
      if (!filePath.startsWith(root)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const types: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".svg": "image/svg+xml",
        ".json": "application/json; charset=utf-8",
        ".png": "image/png",
        ".ico": "image/x-icon",
        ".webp": "image/webp",
        ".jpg": "image/jpeg",
      };
      try {
        const file = fs.readFileSync(filePath);
        const body = rel === "index.html" ? file.toString("utf8").replace(LATEST_MARK, () => latestCards(articles())) : file;
        res.setHeader("Content-Type", types[path.extname(filePath)] ?? "application/octet-stream");
        // The operators' logos (site/logos) come from other sites: an SVG opened on its own runs no script.
        if (path.extname(filePath) === ".svg") res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
        // The hero's and the updates' pictures do not change under the same name; everything else is read fresh.
        res.setHeader("Cache-Control", isPicture(urlPath) ? "public, max-age=86400" : "no-store");
        res.writeHead(200);
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end("not found");
      }
      return;
    }

    // The update articles: a list and one page per file in site/updates (updates.ts).
    const update = urlPath.match(/^\/updates(?:\/([a-z0-9][a-z0-9-]*)?)?$/);
    if (update && req.method === "GET") {
      const list = articles();
      const one = update[1] ? list.find((a) => a.slug === update[1]) : null;
      if (update[1] && !one) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" });
      res.end(one ? articlePage(one) : listPage(list));
      return;
    }

    // Daily-records dashboard (served by the agent itself) + its data endpoints
    if (urlPath === "/dashboard" && req.method === "GET") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.writeHead(200);
      res.end(buildDashboardPage());
      return;
    }

    if (urlPath === "/api/runs" && req.method === "GET") {
      const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("limit");
      const limit = Math.min(200, Math.max(1, parseInt(q ?? "60", 10) || 60));
      const idByUrl = new Map([...ENDPOINTS_MODE_B, ...ENDPOINTS_MODE_C, ...ENDPOINTS_MODE_D].map((e) => [e.url, e.id]));
      runsFor(limit)
        .then((runs) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Runs from before content-check.ts are judged from the body they kept.
          const judged = runs.map((r) => ({ ...r, results: r.results.map((x) => backfillContent(x, (u) => idByUrl.get(u))) }));
          sendJson(res, 200, { runs: judged, stopped: stoppedEndpoints(), modeA: { stopped: modeAInputStopped() ?? null } });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/runs error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // Latest weekly sweep per surface (catalyst / EDINET), newest first —
    // the "毎週N社 per-call 決済" evidence shown at the top of the card.
    if (urlPath === "/api/sweeps" && req.method === "GET") {
      sweeps()
        .then((sweeps) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Sweeps recorded before the summary carried its route and unit get
          // them from the surface config (same route and price since W37).
          const filled = sweeps.map((sw) => {
            const surf = sw.surface === EDINET_SURFACE.id ? EDINET_SURFACE : undefined;
            if (!surf || sw.endpoint) return sw;
            return { ...sw, endpoint: surf.describe?.endpoint, unit: surf.describe?.unit, unitUsd: surf.priceUsd };
          });
          sendJson(res, 200, { sweeps: filled, osdBase: osdBase() });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/sweeps error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // External x402 probe runs, newest first — what third-party sellers were
    // paid, what they quoted, and what they actually returned. Separate from
    // /api/sweeps, which is our own surfaces (EDINET / catalyst).
    // The daily Seller Probe-driven external purchase (src/spbuy), newest first.
    if (urlPath === "/api/spbuy" && req.method === "GET") {
      const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("limit");
      const limit = Math.min(60, Math.max(1, parseInt(q ?? "7", 10) || 7));
      Promise.all([spBuysFor(limit), reconciliations()])
        .then(([runs, stored]) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Transfers found on chain after a run are laid over it (reconciled.ts).
          const list = [...RECONCILED, ...stored];
          sendJson(res, 200, { runs: runs.map((r) => applyReconciled(r, list)), labels: VERDICT_LABELS, dailyCapUsd: DAILY_CAP_USD(), enabled: spBuyEnabled() });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/spbuy error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // ── Autonomous Trading (src/trading): woken by on-chain swaps (watch.ts) ─
    if (urlPath === "/api/trading/trigger" && req.method === "POST") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      readRawBody(req)
        .then(async (raw) => {
          const b = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
          const cfg = tradingSettings();
          const event: SwapEvent = {
            source: "manual",
            pool: String(b.pool ?? cfg.pools[0]).toLowerCase(),
            tx: String(b.tx ?? `manual-${Date.now()}`),
            usd: Number(b.usd ?? cfg.minEventUsd),
            direction: Number(b.direction) < 0 ? -1 : 1,
            block: null,
          };
          const force =
            b.force && (b.force.side === "buy" || b.force.side === "sell") && Number(b.force.usd) > 0
              ? { side: b.force.side as "buy" | "sell", usd: Number(b.force.usd) }
              : null;
          const r = await trading.accept(event, { manual: true, dryRun: b.dryRun !== false, force, wait: b.wait !== false });
          sendJson(res, 200, { ok: true, ...r });
        })
        .catch((err: unknown) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err) });
        });
      return;
    }

    // V2: run one select cycle now (Bearer). Body: { chain: "base"|"solana", dryRun, maxBuyUsd, force: { token, usd } }.
    if (urlPath === "/api/trading/select" && req.method === "POST") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      readRawBody(req)
        .then(async (raw) => {
          const b = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
          const force = b.force && typeof b.force.token === "string" && Number(b.force.usd) > 0 ? { token: String(b.force.token), usd: Number(b.force.usd), symbol: typeof b.force.symbol === "string" ? b.force.symbol : undefined } : null;
          const chain = b.chain === "solana" ? "solana" : "base";
          const r = await tradingSelect.selectCycle({ chain, manual: true, dryRun: b.dryRun !== false, maxBuyUsd: Number(b.maxBuyUsd) || undefined, force });
          sendJson(res, r ? 200 : 409, r ? { ok: true, run: r } : { ok: false, error: "a select cycle is already running" });
        })
        .catch((err: unknown) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err) });
        });
      return;
    }

    // Morpho by hand (Bearer): { action: "deposit"|"withdraw", usd }. The same CLI simulation and checks;
    // a deposit may not take the wallet below the reserve.
    if (urlPath === "/api/trading/morpho" && req.method === "POST") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      readRawBody(req)
        .then(async (raw) => {
          const b = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
          const action = b.action === "withdraw" ? "withdraw" : b.action === "deposit" ? "deposit" : null;
          const amount = Number(b.usd);
          if (!action || !(amount > 0)) return sendJson(res, 400, { ok: false, error: 'body: { action: "deposit"|"withdraw", usd: number }' });
          const cfg = tradingSettings();
          if (action === "deposit") {
            const bal = await tradingChains.chainOps("base", cfg).usdcBalance();
            if (bal === null || bal - amount < cfg.reserveUsdc - 1e-9) return sendJson(res, 409, { ok: false, error: `the wallet holds USDC ${bal?.toFixed(2) ?? "?"}: a $${amount} deposit would take it below the $${cfg.reserveUsdc} reserve` });
          }
          const run = await morpho.morphoMove(action, amount, { reason: "manual request" }, cfg);
          logCache = null;
          sendJson(res, 200, { ok: run.ok, run });
        })
        .catch((err: unknown) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err) });
        });
      return;
    }

    // The public decision log: one page per JST day, a JSON Feed and an RSS feed (store/decision-log.ts).
    if ((urlPath === "/decisions" || urlPath === "/decisions/" || /^\/decisions\/(\d{4}-\d{2}-\d{2}|feed\.json|feed\.xml)$/.test(urlPath) || urlPath === "/api/decisions") && req.method === "GET") {
      decisionLog()
        .then((entries) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Cache-Control", "public, max-age=30");
          const day = urlPath.match(/^\/decisions\/(\d{4}-\d{2}-\d{2})$/)?.[1];
          if (urlPath === "/decisions/feed.json") {
            res.writeHead(200, { "Content-Type": "application/feed+json; charset=utf-8" });
            res.end(JSON.stringify(jsonFeed(entries)));
          } else if (urlPath === "/decisions/feed.xml") {
            res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" });
            res.end(rssFeed(entries));
          } else if (urlPath === "/api/decisions") {
            const q = new URL(req.url ?? "/", "http://x").searchParams.get("day");
            sendJson(res, 200, { attribution: ATTRIBUTION, days: daysOf(entries), entries: q ? entries.filter((e) => e.day === q) : entries.slice(0, 100) });
          } else {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(day ? dayPage(day, entries, daysOf(entries)) : indexPage(entries));
          }
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /decisions error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: "could not build the decision log" });
        });
      return;
    }

    // The paper strategies' results (Bearer). Never public: Nansen's netflow may not be redistributed.
    if (urlPath === "/api/trading/paper" && req.method === "GET") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      paperReport(Math.min(200, Math.max(0, Number(new URL(req.url ?? "/", "http://x").searchParams.get("runs") ?? 10) || 0)))
        .then((r) => sendJson(res, 200, r))
        .catch((err: unknown) => sendJson(res, 500, { ok: false, error: String(err).slice(0, 200) }));
      return;
    }

    // V2: sell one position back to USDC now (Bearer). Body: { chain, token, dryRun } (dryRun picks the paper position).
    if (urlPath === "/api/trading/sell" && req.method === "POST") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      readRawBody(req)
        .then(async (raw) => {
          const b = (raw ? JSON.parse(raw) : {}) as Record<string, any>;
          const x = await tradingSelect.exitPosition(String(b.token ?? ""), "manual", { dryRun: b.dryRun === true, chain: b.chain === "solana" ? "solana" : "base" });
          sendJson(res, x ? 200 : 404, x ? { ok: true, exit: x } : { ok: false, error: "no such position" });
        })
        .catch((err: unknown) => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err) });
        });
      return;
    }

    // After a deploy that changes the payment, signing or trading packages (Bearer): once, trading/deploy-check.ts.
    if (urlPath === "/api/trading/deploy-check" && req.method === "POST") {
      if (!tradingAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      deployCheck()
        .then((r) => sendJson(res, r.status, r.body))
        .catch((err: unknown) => sendJson(res, 500, { ok: false, error: clean(err) }));
      return;
    }

    // For the watch outside (.github/workflows/trading-watch.yml): from memory, so it answers while Upstash does not.
    if (urlPath === "/api/trading/health" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      const h = tradingSelect.tradingHealth();
      sendJson(res, h.ok ? 200 : 503, h);
      return;
    }

    if (urlPath === "/api/trading/status" && req.method === "GET") {
      Promise.all([trading.status(), tradingSelect.selectStatus()])
        .then(([v1, select]) => ({ ...v1, select }))
        .then((s) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, s);
        })
        .catch((err: unknown) => sendJson(res, 500, { error: String(err) }));
      return;
    }

    // What Nansen's tracked traders and netflow put forward, from the kept select runs (the last 1,000).
    if (urlPath === "/api/trading/smart-money-stats" && req.method === "GET") {
      loadSelectRuns(1000)
        .then((runs) => {
          const out = { cycles: 0, live: 0, from: null as string | null, to: null as string | null, trackedBuys: 0, added: { tracked: 0, netflow: 0 }, candidates: { tracked: 0, netflow: 0 }, stockCandidates: { tracked: 0, netflow: 0 }, examples: [] as unknown[] };
          const stockSymbol = (chain: string | undefined, sym: string | null) => !!sym && ((chain ?? "base") === "base" ? /^[A-Z0-9]{1,8}c$/.test(sym) : /^[A-Z0-9]{1,8}x$/.test(sym));
          for (const r of runs) {
            const sm = r.smartMoney;
            if (!sm) continue;
            out.cycles++;
            if (!r.dryRun) out.live++;
            out.from = !out.from || r.at < out.from ? r.at : out.from;
            out.to = !out.to || r.at > out.to ? r.at : out.to;
            out.trackedBuys += sm.trackedBuys?.length ?? 0;
            for (const a of sm.added ?? []) {
              if (a.source !== "tracked" && a.source !== "netflow") continue;
              out.added[a.source]++;
              if (a.result !== "candidate") continue;
              out.candidates[a.source]++;
              if (a.stock ?? stockSymbol(r.chain, a.symbol)) out.stockCandidates[a.source]++;
              if (out.examples.length < 10) out.examples.push({ at: r.at, chain: r.chain ?? "base", symbol: a.symbol, source: a.source });
            }
          }
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, out);
        })
        .catch((err: unknown) => sendJson(res, 500, { error: String(err).slice(0, 200) }));
      return;
    }

    // The track record since the $50 / $100 caps went live (store/performance.ts): public facts only.
    if (urlPath === "/api/trading/performance" && req.method === "GET") {
      Promise.all([loadPerformanceRuns(), loadPositions(), tradingSelect.ensurePerformanceSince(), morphoNow()])
        .then(async ([{ selects: kept, exits }, positions, since, mo]) => {
          const selects = await publicRuns(kept);
          const cfg = tradingSettings();
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, buildPerformance({ selects, exits, positions, since, caps: { buyMaxUsd: cfg.buyMaxUsd, heldMaxUsd: cfg.heldMaxUsd, maxTokens: cfg.maxTokens }, morpho: mo.runs.length ? morpho.morphoTotals(mo.runs, mo.assetsUsd, since) : null }));
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/trading/performance error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: "could not build the track record" });
        });
      return;
    }

    {
      const m = urlPath.match(/^\/api\/trading\/runs\/(.+)\/llm$/);
      if (m && req.method === "GET") {
        if (!tradingAuthorized(req)) {
          sendJson(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        trading
          .llmIo(decodeURIComponent(m[1]))
          .then((v) => sendJson(res, v ? 200 : 404, v ?? { error: "not found" }))
          .catch((err: unknown) => sendJson(res, 500, { error: String(err) }));
        return;
      }
    }

    // Autonomous Trading's runs, reviews and P&L (written by src/trading/agent.ts).
    if (urlPath === "/api/events" && req.method === "GET") {
      Promise.all([loadEventRuns(1000), loadEventReviews(1000), loadSelectRuns(1000), loadExitRuns(1000), loadPositions()])
        .then(async ([runs, reviews, selects, exits, positions]) => {
          const byRun = new Map(reviews.map((v) => [v.runId, v]));
          // Autonomous Trading: one P&L for the wallet that pays for the data and trades.
          const rpc = process.env.BASE_RPC_URL || "https://base-rpc.publicnode.com";
          const pool = runs[0]?.trigger.pool || "0x6c561b446416e1a00e8e93e221854d6ea4171372";
          // Base's wallet: from a Base select (a Solana select's wallets are the Solana wallet's) or V1's runs.
          const wallets = baseWallets(selects, runs);
          const now = Date.now();
          if (!eventsMarket || now - eventsMarket.at > 60_000) {
            const [priceNow, x402, swap] = await Promise.all([
              poolPriceUsd(rpc, pool),
              wallets?.x402 ? walletHoldings(rpc, wallets.x402) : Promise.resolve(null),
              wallets?.swap && wallets.swap !== wallets.x402 ? walletHoldings(rpc, wallets.swap) : Promise.resolve(null),
            ]);
            // Solana: AA's Circle Solana wallet (7PVT…), USDC and SOL (the RPC URL is never echoed).
            const solOps = tradingChains.solanaOps(tradingSettings());
            const solana = solOps.wallet() ? { usdc: await solOps.usdcBalance(), sol: await solOps.nativeBalance() } : null;
            eventsMarket = { at: now, priceNow, holdings: { x402, swap, solana } };
          }
          const ledger = buildLedger(runs, eventsMarket.priceNow);
          const tokens = buildTokenLedger(selects, exits, positions, "base");
          const sol = buildTokenLedger(selects, exits, positions, "solana");
          // One P&L per chain and in total. Base: V1 (USDC ⇄ WETH on a large swap) + V2; Solana: V2.
          type Part = { dataUsd: number; gasUsd: number; claudeUsd: number; tradeUsd: number | null; netUsd: number | null; dataBySellerUsd?: Record<string, number> };
          const add = (...xs: Part[]) => ({
            dataUsd: xs.reduce((a, x) => a + x.dataUsd, 0),
            // V2's data per seller (CoinGecko, Nansen); V1's research is not split.
            dataBySellerUsd: xs.reduce((a: Record<string, number>, x) => {
              for (const [k, v] of Object.entries(x.dataBySellerUsd ?? {})) a[k] = Math.round(((a[k] ?? 0) + v) * 1e6) / 1e6;
              return a;
            }, {}),
            gasUsd: xs.reduce((a, x) => a + x.gasUsd, 0),
            claudeUsd: xs.reduce((a, x) => a + x.claudeUsd, 0),
            tradeUsd: xs.some((x) => x.tradeUsd === null) ? null : xs.reduce((a, x) => a + (x.tradeUsd ?? 0), 0),
            netUsd: xs.some((x) => x.netUsd === null) ? null : xs.reduce((a, x) => a + (x.netUsd ?? 0), 0),
          });
          const total = (v1: Part, v2: Part) => add(v1, v2);
          const byAcc = new Map(ledger.runs.map((a) => [a.runId, a]));
          // Without Nansen's wallet labels and the tracked wallets' trades (store/nansen-labels.ts).
          const shownSelects = await publicRuns(selects.slice(0, 40));
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, {
            summary: summarizeEvents(runs, reviews),
            pnl: { live: ledger.live, paper: ledger.paper, priceNow: eventsMarket.priceNow, priceAt: new Date(eventsMarket.at).toISOString(), pool },
            tokens: {
              // Base (kept as before for the card) and per chain.
              pnl: tokens,
              total: { live: total(ledger.live, tokens.live), paper: total(ledger.paper, tokens.paper) },
              chains: {
                base: { pnl: tokens, total: { live: total(ledger.live, tokens.live), paper: total(ledger.paper, tokens.paper) } },
                solana: { pnl: sol, total: { live: add(sol.live), paper: add(sol.paper) } },
              },
              all: { live: add(ledger.live, tokens.live, sol.live), paper: add(ledger.paper, tokens.paper, sol.paper) },
              positions,
              selects: shownSelects,
              exits: exits.slice(0, 50),
              attribution: ATTRIBUTION,
            },
            wallets: wallets ? { ...wallets, solana: process.env.CIRCLE_SOLANA_WALLET_ADDRESS ?? selects.find((r) => r.chain === "solana")?.wallets?.x402 ?? null, holdings: eventsMarket.holdings } : null,
            runs: runs.slice(0, 50).map((r) => ({ ...r, review: byRun.get(r.id) ?? null, accounting: byAcc.get(r.id) ?? null })),
            agent: process.env.EDGE_AGENT_URL ?? null,
          });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/events error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // Every API this agent paid for in the window, from its own records (paid-apis.ts).
    if (urlPath === "/api/paid-apis" && req.method === "GET") {
      const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("days");
      const days = Math.min(30, Math.max(1, parseInt(q ?? "7", 10) || 7));
      Promise.all([runsFor(days * 4 + 4), spBuysFor(days + 1), reconciliations(), probesFor(Math.ceil(days / 7) + 2), sweeps(), loadEventRuns(500), loadSelectRuns(500)]   /* a store that cannot be read is an error, not "0 paid" */)
        .then(([runs, spbuy, stored, probes, sweeps, eventRuns, selectRuns]) => {
          const list = [...RECONCILED, ...stored];
          const stopped = scheduledBuysStopped();
          const out = buildPaidList({
            runs,
            spbuyRuns: spbuy.map((r) => applyReconciled(r, list)),
            probeRuns: probes,
            sweeps,
            endpoints: [...ENDPOINTS_MODE_B, ...ENDPOINTS_MODE_C, ...ENDPOINTS_MODE_D],
            probeNames: Object.fromEntries(PROBE_TARGETS.map((t) => [t.id, t.name])),
            probeHosts: Object.fromEntries(PROBE_TARGETS.map((t) => [t.id, t.host])),
            osdBase: osdBase(),
            days,
            // V2 select cycles carry the same research shape.
            eventRuns: [...eventRuns, ...(selectRuns as unknown as typeof eventRuns)],
          }, stopped?.at ?? null);
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, {
            days,
            ...out,
            /** The scheduled purchases: null while they run, else the JST day they stopped. */
            stopped: stopped ? { since: stopped.since } : null,
            wallets: {
              base: process.env.CIRCLE_EVM_WALLET_ADDRESS ?? null,
              solana: process.env.CIRCLE_SOLANA_WALLET_ADDRESS ?? null,
            },
          });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/paid-apis error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    if (urlPath === "/api/probes" && req.method === "GET") {
      const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("limit");
      const limit = Math.min(60, Math.max(1, parseInt(q ?? "12", 10) || 12));
      probesFor(limit)
        .then((probes) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Records carry the seller id only. Ship the id→name map with them so
          // the dashboard never has to keep its own copy: a hardcoded one drifts
          // the moment a seller is added, which is how Exa first rendered as
          // "exa". Suspended sellers are named too — their rows are still shown.
          const targets = Object.fromEntries(
            PROBE_TARGETS.map((t) => [t.id, t.name])
          );
          // Suspended sellers are out of the sweep; the card lists them apart,
          // with since/reason, and leaves their rows in older runs out.
          const suspended = PROBE_TARGETS.filter((t) => t.suspended).map((t) => ({
            id: t.id,
            name: t.name,
            since: t.suspended!.since,
            reason: t.suspended!.reason,
          }));
          sendJson(res, 200, { probes, targets, suspended });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/probes error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // Full per-company settlement list of one sweep (paged):
    //   GET /api/sweeps/{surface}/{week}/items?offset=&limit=
    if (req.method === "GET" && /^\/api\/sweeps\/[^/]+\/[^/]+\/items$/.test(urlPath)) {
      const parts = urlPath.split("/"); // ["", "api", "sweeps", surface, week, "items"]
      const surface = decodeURIComponent(parts[3]);
      const week = decodeURIComponent(parts[4]);
      const qp = new URL(req.url ?? "/", "http://localhost").searchParams;
      const offset = Math.max(0, parseInt(qp.get("offset") ?? "0", 10) || 0);
      const limit = Math.min(500, Math.max(1, parseInt(qp.get("limit") ?? "50", 10) || 50));
      loadSweepItems(surface, week, offset, limit)
        .then((page) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, { surface, week, ...page });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/sweeps items error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // Per-endpoint sample of what the agent actually received on its last call.
    if (urlPath === "/api/samples" && req.method === "GET") {
      runsFor(60)
        .then((runs) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, { samples: buildSamples(runs) });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/samples error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    if (urlPath === "/api/decisions" && req.method === "GET") {
      const agentId = process.env.ERC8004_AGENT_ID ?? "55560";
      loadDecisions(agentId)
        .then((all) => {
          res.setHeader("Access-Control-Allow-Origin", "*");
          sendJson(res, 200, { decisions: all.slice(-60).reverse() });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/decisions error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // World ID routes
    if (urlPath === "/approve" && req.method === "GET") {
      handleApproveGet(req, res).catch((err: unknown) => {
        console.error("[SERVER] /approve error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`Internal error: ${String(err)}`);
        }
      });
      return;
    }

    if (urlPath === "/api/world-id/poll" && req.method === "GET") {
      handlePoll(req, res).catch((err: unknown) => {
        console.error("[SERVER] /api/world-id/poll error:", err);
        if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      });
      return;
    }

    if (urlPath === "/api/world-id/verify" && req.method === "POST") {
      handleVerify(req, res).catch((err: unknown) => {
        console.error("[SERVER] /api/world-id/verify error:", err);
        if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      });
      return;
    }

    if (urlPath === "/api/world-id/rp-sig" && req.method === "POST") {
      handleRpSig(req, res).catch((err: unknown) => {
        console.error("[SERVER] /api/world-id/rp-sig error:", err);
        if (!res.headersSent) sendJson(res, 500, { error: String(err) });
      });
      return;
    }

    if (urlPath === "/api/world-id/queue" && req.method === "GET") {
      listItems()
        .then((items) => sendJson(res, 200, { items }))
        .catch((err: unknown) => {
          console.error("[SERVER] /api/world-id/queue error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    // MXE records, aggregates and function 3's sealed-rating intake.
    if (urlPath === "/api/mxe" || urlPath.startsWith("/api/mxe/")) {
      handleMxeApi(req, res)
        .then((handled) => {
          if (!handled && !res.headersSent) sendJson(res, 404, { error: "not found" });
        })
        .catch((err: unknown) => {
          console.error("[SERVER] /api/mxe error:", err);
          if (!res.headersSent) sendJson(res, 500, { error: String(err) });
        });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  server.listen(port, () => {
    console.log(`[SERVER] HTTP server listening on port ${port}`);
    console.log(`[SERVER] GET  /                            — Daily-records dashboard`);
    console.log(`[SERVER] GET  /preview                     — Hero design preview (site/)`);
    console.log(`[SERVER] GET  /api/runs?limit=N            — Recent run summaries (JSON)`);
    console.log(`[SERVER] GET  /api/decisions               — Recent Mode A decisions (JSON)`);
    console.log(`[SERVER] GET  /api/probes?limit=N          — External x402 probe runs (JSON)`);
    console.log(`[SERVER] GET  /api/mxe                     — MXE records + per-function aggregates`);
    console.log(`[SERVER] POST /api/mxe/ratings             — Function 3 sealed-rating intake (rate-limited)`);
    console.log(`[SERVER] GET  /api/latest-external-data`);
    console.log(`[SERVER] GET  /.well-known/agent-card.json`);
    console.log(`[SERVER] GET  /approve?id={queueId}        — World ID approval page`);
    console.log(`[SERVER] POST /api/world-id/rp-sig         — RP signature`);
    console.log(`[SERVER] GET  /api/world-id/poll           — Poll IDKit request`);
    console.log(`[SERVER] POST /api/world-id/verify         — Verify proof + execute Mode C`);
    console.log(`[SERVER] GET  /api/world-id/queue          — List pending approvals`);
    console.log(`[SERVER] IdentityRegistry: ${IDENTITY_REGISTRY}`);
  });

  server.on("error", (err) => {
    console.error(`[SERVER] Error: ${err.message}`);
  });
}
