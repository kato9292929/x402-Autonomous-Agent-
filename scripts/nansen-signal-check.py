"""
Does Nansen's signal pay? (docs/nansen-signal-check.md)

From AA's public records only (no paid data): every live decision Claude made
since SINCE, the values it was given (Nansen's top-PnL net flow, the 24h change,
the round-trip loss), a simple rule next to Claude's choice, and what every
candidate with Nansen's flow did afterwards — GeckoTerminal's free public API,
hourly candles, AA's exit rules (+20% / -5% / 48h, the stop at -10% for decisions
before 2026-12-28 11:00Z, when it changed; from 2026-12-29 08:15Z the profit lock,
once up 10% sold at +5%; tokenized stocks +5% / -3% /
7 days, a simplification of 5 US trading days).

  python3 scripts/nansen-signal-check.py [SINCE]   (default 2026-12-22T15:00)

The rule: buy the candidate with the largest positive top-PnL net flow whose
24h change is 0 to +30% and whose round trip loses 1.5% or less.
Needs the trading token for /api/trading/runs/:id/llm (TRADING_TRIGGER_TOKEN in
the environment, sent as a Bearer token; never printed).
"""
import calendar, json, os, re, sys, time, urllib.request

SINCE = sys.argv[1] if len(sys.argv) > 1 else "2026-12-22T15:00"
B = "https://aa.x402jp.com"
def get(p):
    req = urllib.request.Request(B + p)
    tok = os.environ.get("TRADING_TRIGGER_TOKEN")
    if tok and "/llm" in p:
        req.add_header("Authorization", "Bearer " + tok)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


runs = []
for day in get("/api/decisions")["days"]:
    for e in get(f"/api/decisions?day={day}")["entries"]:
        if e["kind"] == "select" and e["stage"]["claude"] and e["at"] >= SINCE:
            runs.append({"id": e["id"], "at": e["at"], "chain": e["chain"], "dryRun": False, "decision": {"action": e["decision"]["action"], "symbol": e["decision"]["symbol"], "sizeUsd": e["decision"]["usd"], "llm": {"usage": 1}}, "position": e.get("trade") and e["trade"].get("tx") and e["decision"]["action"] == "buy", "room": None})
runs = list({r["id"]: r for r in runs}.values())
out = []
for r in sorted(runs, key=lambda x: x["at"], reverse=True):
    d = r["decision"]
    try:
        io = get(f"/api/trading/runs/{r['id']}/llm")
    except Exception as e:
        print("skip", r["id"], e, file=sys.stderr); continue
    user = (io.get("input") or {}).get("user") or ""
    chain = r.get("chain") or "base"
    cands = {}
    for line in user.split("\n"):
        m = re.match(r"^### (\S+) — (?:token|tokenized stock) (\S+)(?: \((.*?)(?:, pool (\S+))?\))?$", line)
        if m:
            cands[m.group(1)] = {"symbol": m.group(1), "token": m.group(2), "origin": m.group(3) or "stock", "pool": (m.group(4) or "").rstrip(")") or None}
    vals = {}
    for line in user.split("\n"):
        m = re.match(r"^`([^`]+)` = (.*)$", line)
        if m: vals[m.group(1)] = m.group(2).strip('"')
    def num(k):
        try: return float(vals[k])
        except Exception: return None
    rows = []
    for s, c in cands.items():
        idsym = re.sub(r"[\s.`=]+", "_", s)
        h24 = None
        for k in (f"coingecko.trending.{idsym}.attributes.price_change_percentage.h24", f"coingecko.pool.{idsym}.attributes.price_change_percentage.h24", f"coingecko.token_price.{idsym}.h24_price_change_percentage"):
            if num(k) is not None: h24 = num(k); break
        c.update({
            "h24": h24,
            "loss": num(f"aa.roundtrip.{idsym}.loss_pct"),
            "topPnl": num(f"nansen.flow_intelligence.{idsym}.data.0.top_pnl_net_flow_usd"),
            "smart": num(f"nansen.flow_intelligence.{idsym}.data.0.smart_trader_net_flow_usd"),
            "whale": num(f"nansen.flow_intelligence.{idsym}.data.0.whale_net_flow_usd"),
            "wbsNet": sum(float(v) for k, v in vals.items() if k.startswith(f"nansen.who_bought_sold.{idsym}.data.") and k.endswith(".net_volume_usd") and re.match(r"^-?[\d.e+-]+$", v)) if any(k.startswith(f"nansen.who_bought_sold.{idsym}.data.") for k in vals) else None,
            "mcap": num(f"coingecko.trending.{idsym}.attributes.market_cap_usd") or num(f"coingecko.token_price.{idsym}.market_cap_usd") or num(f"coingecko.pool.{idsym}.attributes.market_cap_usd"),
        })
        rows.append(c)
    out.append({"id": r["id"], "at": r["at"], "chain": chain, "action": d["action"], "chosen": d.get("symbol"), "size": d.get("sizeUsd"), "bought": bool(r.get("position")), "maxBuy": (r.get("room") or {}).get("maxBuyNowUsd"), "cands": rows})
D = out

GT = "https://api.geckoterminal.com/api/v2"
last = [0.0]
def gt(path):
    for attempt in range(4):
        wait = 2.2 - (time.time() - last[0])
        if wait > 0: time.sleep(wait)
        last[0] = time.time()
        try:
            req = urllib.request.Request(GT + path, headers={"Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read())
        except Exception as e:
            if "429" in str(e): time.sleep(20); continue
            return {"error": str(e)}
    return {"error": "rate limited"}

net = lambda chain: "solana" if chain == "solana" else "base"
pools = {}
def pool_of(chain, c):
    key = (chain, c["token"])
    if key in pools: return pools[key]
    p = c.get("pool")
    if not p:
        j = gt(f"/networks/{net(chain)}/tokens/{c['token']}/pools?page=1")
        p = None
        for x in (j.get("data") or []):
            base = x["relationships"]["base_token"]["data"]["id"].split("_", 1)[1]
            if base.lower() == c["token"].lower(): p = x["attributes"]["address"]; break
    pools[key] = p
    return p

candles = {}
def ohlcv(chain, pool):
    key = (chain, pool)
    if key in candles: return candles[key]
    j = gt(f"/networks/{net(chain)}/pools/{pool}/ohlcv/hour?aggregate=1&limit=200&currency=usd&token=base")
    rows = (((j.get("data") or {}).get("attributes") or {}).get("ohlcv_list")) or []
    candles[key] = sorted(rows)  # [ts, o, h, l, c, v]
    return candles[key]

STOP_5_FROM = calendar.timegm((2026, 12, 28, 11, 0, 0))  # the stop loss went from -10% to -5%
LOCK_FROM = calendar.timegm((2026, 12, 29, 8, 15, 0))  # the profit lock: once up 10%, sold at +5%

def simulate(rows, t0, stock):
    tp, sl, hold = (5, -3, 24 * 7) if stock else (20, -5 if t0 >= STOP_5_FROM else -10, 48)
    after = [r for r in rows if r[0] >= t0]
    if not after: return None
    entry = after[0][1]
    if not entry: return None
    lock = not stock and t0 >= LOCK_FROM
    locked = False
    for r in after:
        if r[0] - t0 > hold * 3600:
            return {"pct": round((r[1] / entry - 1) * 100, 2), "exit": "expiry", "hours": round((r[0] - t0) / 3600)}
        lo, hi = (r[3] / entry - 1) * 100, (r[2] / entry - 1) * 100
        # The lock counts from the hour after the one that reached +10%: within an hour the order is unknown.
        if locked and lo <= 5: return {"pct": round(min(5, (r[1] / entry - 1) * 100), 2), "exit": "profit_lock", "hours": round((r[0] - t0) / 3600)}
        if lo <= sl: return {"pct": sl, "exit": "stop_loss", "hours": round((r[0] - t0) / 3600)}
        if hi >= tp: return {"pct": tp, "exit": "take_profit", "hours": round((r[0] - t0) / 3600)}
        if lock and hi >= 10: locked = True
    lastc = after[-1][4]
    return {"pct": round((lastc / entry - 1) * 100, 2), "exit": "open", "hours": round((after[-1][0] - t0) / 3600)}

out = []
for x in D:
    t0 = calendar.timegm(time.strptime(x["at"][:19], "%Y-%m-%dT%H:%M:%S"))
    for c in x["cands"]:
        if c["topPnl"] is None and c["symbol"] != x["chosen"]: continue
        p = pool_of(x["chain"], c)
        res = simulate(ohlcv(x["chain"], p), t0, c["origin"] == "stock") if p else None
        out.append({**{k: c[k] for k in ("symbol", "token", "origin", "h24", "loss", "topPnl", "smart", "whale", "mcap")}, "at": x["at"], "chain": x["chain"], "decision": x["id"], "claudeChose": c["symbol"] == x["chosen"] and x["action"] == "buy", "result": res, "pool": p})
R = out

res = {(r["decision"], r["symbol"]): r for r in R}
ok = lambda c: c["topPnl"] is not None and c["topPnl"] > 0 and c["h24"] is not None and 0 <= c["h24"] < 30 and (c["loss"] is None or c["loss"] <= 1.5)
rows = []
for x in sorted(D, key=lambda x: x["at"]):
    cn = [c for c in x["cands"] if c["topPnl"] is not None]
    if not cn and x["action"] != "buy":
        continue
    pick = max([c for c in cn if ok(c)], key=lambda c: c["topPnl"], default=None)
    rule = pick["symbol"] if pick else None
    claude = x["chosen"] if x["action"] == "buy" else None
    r = lambda sym: (res.get((x["id"], sym)) or {}).get("result")
    rows.append({"at": x["at"], "chain": x["chain"], "claude": claude, "rule": rule, "claudeResult": r(claude) if claude else None, "ruleResult": r(rule) if rule else None})
def tot(lst):
    v = [z["pct"] for z in lst if z]
    return {"n": len(v), "sumPct": round(sum(v), 2), "avgPct": round(sum(v) / len(v), 2) if v else None}
summary = {
    "since": SINCE, "decisions": len(D), "candidates": sum(len(x["cands"]) for x in D), "withNansenFlow": len(R),
    "cyclesCompared": len(rows), "agree": sum(1 for r in rows if r["claude"] == r["rule"]),
    "claudeBuys": tot([r["claudeResult"] for r in rows if r["claude"]]), "ruleBuys": tot([r["ruleResult"] for r in rows if r["rule"]]),
    "nansenPositive": tot([z["result"] for z in R if z["topPnl"] is not None and z["topPnl"] > 0]),
    "nansenNotPositive": tot([z["result"] for z in R if z["topPnl"] is not None and z["topPnl"] <= 0]),
    "stillOpen": sum(1 for z in R if z["result"] and z["result"]["exit"] == "open"),
}
print(json.dumps({"summary": summary, "cycles": rows}, indent=1, ensure_ascii=False))
