"""
What other exit rules would have done with AA's live buys (docs/exit-rules-check.md).

Every live buy since the track record's start (GET /api/trading/performance), run
through three sets of exit rules on the prices nansen-signal-check.py uses:
GeckoTerminal's free public API, hourly candles, the token's most liquid pool,
entry at the open of the first full hour after the buy. No paid data.

  A  +20% / -10% / 48h
  B  +20% / -5% / 48h
  C  B, and the profit lock: once up 10%, sold at +5% or below

Tokenized stocks have one set (+5% / -3% / 7 days for 5 US trading days) and are
listed apart. Hourly candles do not say what came first within an hour: the
stop is checked before the take profit, and the lock counts from the next hour.

  python3 -I scripts/exit-rules-check.py [NOW]   (NOW: YYYY-MM-DDTHH:MM, default now)
"""
import calendar, json, sys, time, urllib.request

ts = lambda s: calendar.timegm(time.strptime(s[:16], "%Y-%m-%dT%H:%M"))
NOW = ts(sys.argv[1]) if len(sys.argv) > 1 else time.time()
GT = "https://api.geckoterminal.com/api/v2"
last = [0.0]


def get(url, tries=4):
    for _ in range(tries):
        if url.startswith(GT):
            time.sleep(max(0, 2.2 - (time.time() - last[0])))
            last[0] = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "application/json"}), timeout=30) as r:
                return json.loads(r.read())
        except Exception as e:
            if "429" in str(e):
                time.sleep(20)
                continue
            return {"error": str(e)}
    return {"error": "rate limited"}


cache = {}


def candles(chain, token):
    if (chain, token) in cache:
        return cache[(chain, token)]
    pool = None
    for x in get(f"{GT}/networks/{chain}/tokens/{token}/pools?page=1").get("data") or []:
        if x["relationships"]["base_token"]["data"]["id"].split("_", 1)[1].lower() == token.lower():
            pool = x["attributes"]["address"]
            break
    j = get(f"{GT}/networks/{chain}/pools/{pool}/ohlcv/hour?aggregate=1&limit=1000&currency=usd&token=base") if pool else {}
    rows = sorted((((j.get("data") or {}).get("attributes") or {}).get("ohlcv_list")) or [])
    cache[(chain, token)] = [r for r in rows if r[0] + 3600 <= NOW]
    return cache[(chain, token)]


def run(after, entry, tp, sl, hold_h, lock=False):
    t0, locked = after[0][0], False
    pct = lambda v: (v / entry - 1) * 100
    for t, o, h, l, c, _ in after:
        hours = (t - t0) // 3600
        if hours >= hold_h:
            return "expiry", pct(o), hours
        if locked and pct(l) <= 5:
            return "profit_lock", min(5, pct(o)), hours
        if pct(l) <= sl:
            return "stop_loss", min(sl, pct(o)) if t > t0 else sl, hours
        if pct(h) >= tp:
            return "take_profit", max(tp, pct(o)) if t > t0 else tp, hours
        if lock and pct(h) >= 10:
            locked = True
    return "open", pct(after[-1][4]), (after[-1][0] - t0) // 3600


out = []
for x in sorted(get("https://aa.x402jp.com/api/trading/performance")["trades"], key=lambda x: x["boughtAt"]):
    t0 = ts(x["boughtAt"])
    if t0 > NOW:
        continue
    stock = x["kind"] in ("base_stock", "xstock")
    after = [r for r in candles(x["chain"], x["token"]) if r[0] >= t0]
    row = {"symbol": x["symbol"], "boughtAt": x["boughtAt"][:16] + "Z", "usd": x["buyUsd"], "stock": stock, "actual": [x["exitReason"] or "open", x["pnlPct"]]}
    if after:
        e = after[0][1]
        window = [r for r in after if r[0] - after[0][0] < (168 if stock else 48) * 3600]
        row["highPct"] = round((max(r[2] for r in window) / e - 1) * 100, 2)
        row["lowPct"] = round((min(r[3] for r in window) / e - 1) * 100, 2)
        row["hours"] = len(window)
        sets = {"stock": (5, -3, 168)} if stock else {"A": (20, -10, 48), "B": (20, -5, 48), "C": (20, -5, 48, True)}
        for k, a in sets.items():
            why, p, h = run(after, e, *a)
            row[k] = [why, round(p, 2), h]
    out.append(row)
tok = [r for r in out if not r["stock"] and "A" in r]
summary = {k: {"avgPct": round(sum(r[k][1] for r in tok) / len(tok), 2), "usd": round(sum(r[k][1] / 100 * r["usd"] for r in tok), 2), "open": sum(r[k][0] == "open" for r in tok)} for k in "ABC"} if tok else {}
print(json.dumps({"now": time.strftime("%Y-%m-%dT%H:%MZ", time.gmtime(NOW)), "tokens": len(tok), "summary": summary, "trades": out}, indent=1, ensure_ascii=False))
