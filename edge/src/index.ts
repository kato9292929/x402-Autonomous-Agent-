/**
 * Worker entry.
 *
 *   POST /webhooks/alchemy       Alchemy webhook (X-Alchemy-Signature checked);
 *                                swaps on the watched pools ≥ MIN_EVENT_USD wake
 *                                the agent; everything else is dropped.
 *   POST /trigger                manual trigger for tests (Bearer TRIGGER_TOKEN):
 *                                { usd?, direction?, tx?, dryRun?, force?, wait? }
 *   GET  /status                 settings, today's counters, recent runs (no secrets)
 *   GET  /admin/wallets          Circle account type of each wallet (Bearer)
 *   GET  /admin/runs/:id/llm     Claude's full input and output for one run (Bearer)
 *   POST /admin/create-swap-wallet   create the swap wallet once (Bearer)
 *   GET  /admin/graphql-query    the Custom Webhook query for the watched pools
 */
import { getAgentByName } from "agents";
import { SwapAgent } from "./agent";
import { graphqlQuery, parseAlchemy, verifyAlchemySignature, type SwapEvent } from "./alchemy";
import { settings, type Env } from "./config";

export { SwapAgent };

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v, null, 2), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });

function authorized(req: Request, env: Env): boolean {
  const want = env.TRIGGER_TOKEN;
  const got = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!want || got.length !== want.length) return false;
  let d = 0;
  for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}

const agent = (env: Env) => getAgentByName(env.SwapAgent as never, "main") as unknown as Promise<SwapAgent>;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const cfg = settings(env);

    if (req.method === "POST" && url.pathname === "/webhooks/alchemy") {
      const raw = await req.text();
      if (!(await verifyAlchemySignature(raw, req.headers.get("X-Alchemy-Signature"), env.ALCHEMY_SIGNING_KEY))) {
        return json({ ok: false, error: "bad signature" }, 401);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: "not JSON" }, 400);
      }
      const events = parseAlchemy(payload, cfg.pools);
      const big = events.filter((e) => e.usd >= cfg.minEventUsd);
      // One wake per delivery: the largest swap. The cooldown drops the rest anyway.
      const pick = big[0];
      if (!pick) return json({ ok: true, events: events.length, accepted: false, reason: `no swap ≥ $${cfg.minEventUsd}` });
      const r = await (await agent(env)).accept(pick, {});
      return json({ ok: true, events: events.length, ...r, event: pick });
    }

    if (req.method === "POST" && url.pathname === "/trigger") {
      if (!authorized(req, env)) return json({ ok: false, error: "unauthorized" }, 401);
      const b = (await req.json().catch(() => ({}))) as Record<string, any>;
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
      const r = await (await agent(env)).accept(event, { manual: true, dryRun: b.dryRun !== false, force, wait: b.wait !== false });
      return json({ ok: true, ...r });
    }

    if (req.method === "GET" && url.pathname === "/status") return json(await (await agent(env)).status());

    if (url.pathname.startsWith("/admin/")) {
      if (url.pathname === "/admin/graphql-query") return json({ pools: cfg.pools, query: graphqlQuery(cfg.pools) });
      if (!authorized(req, env)) return json({ ok: false, error: "unauthorized" }, 401);
      if (req.method === "GET" && url.pathname === "/admin/wallets") return json(await (await agent(env)).walletInfo());
      const m = url.pathname.match(/^\/admin\/runs\/(.+)\/llm$/);
      if (req.method === "GET" && m) return json(await (await agent(env)).llmIo(decodeURIComponent(m[1])));
      if (req.method === "POST" && url.pathname === "/admin/create-swap-wallet") return json(await (await agent(env)).createSwapWallet());
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};
