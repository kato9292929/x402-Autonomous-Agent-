# Autonomous Trading

AA's event-driven part runs inside the Railway server, next to the 06:00 run. It is woken by on-chain swaps:

1. Once a minute the server reads the watched pools' Uniswap v3 `Swap` logs since its last look (`src/trading/watch.ts`).
   - It uses `eth_getLogs` on Base's public RPC: two calls a minute, free.
2. On the largest swap of at least `TRADING_MIN_EVENT_USD`, the run starts in the background. That swap is at most a minute old.
3. The run buys market data over x402, judges what came back, and Claude reads it and decides.
4. It swaps USDC ⇄ WETH on Uniswap, within caps the code enforces.

The code is in `src/trading/`; state is kept in Upstash (`src/trading/state.ts`).

**Why not a webhook service.** Alchemy's Custom Webhook was tried first (2026-12-05). Alchemy bills webhooks by the data sent (0.04 CU a byte, about 40 CU per event). The query sent every swap of a pool that has about 1,700 an hour, so the free tier ran out within about an hour and twenty minutes. Reading the logs directly costs nothing, and the trigger is the same on-chain swap.

## One wallet, $10 kept for the 06:00 purchases

AA's Base wallet `0xAE7C…feC8` (Circle Developer-Controlled Wallet, EOA) does both jobs: it pays for the data over x402 and it sends the swaps. `TRADING_RESERVE_USDC` (default $10, about 11 days of the 06:00 purchases) stays in it.

- **Data:** none is bought when the USDC above the reserve is less than one trigger's data budget.
- **Buys:** a buy swap that would take USDC below the reserve is not sent.
- **Claude** is told only the USDC above the reserve as what it may use.

Gas is paid in ETH from the same wallet. Circle's Gas Station covers SCA wallets only, and this is an EOA.

## Flow of one trigger

**Event.**
- A v3 `Swap` log in a watched pool. Its USDC side (`amount1`) gives the size and the side.
- It is dropped when it is below the threshold, inside `TRADING_COOLDOWN_MIN` of the last wake, or already seen.
- Inside the cooldown, the watcher does not even read the logs.
- After a gap longer than 9,000 blocks (a restart, an RPC outage) it starts again from the last minute instead of waking on stale swaps.
- Manual test triggers neither wait for nor start the cooldown.

**Research.**
- From Seller Probe's "as described" endpoints, chosen by the same `selectTargets` as the 06:00 purchase: CoinGecko pool search and token, x402engine price, Agent402 perp funding, Exa/Otto news.
- Each request is pointed at WETH on Base. The changed inputs are recorded, so the content check looks for them in the answer.
- Each endpoint is bought with the shared `buyTarget`, judged by Seller Probe's checks, and kept within the per-trigger and daily data budgets.

**Decision.**
- Claude (`TRADING_LLM_MODEL`, default `claude-opus-5-5`, effort `TRADING_LLM_EFFORT`) gets the trigger, the limits, what the wallet may use and every response body bought, unedited.
- It returns schema-checked JSON: `action`, `amount_usd`, `reason`, `used_data`, `unused_data`.
- Server-side fallback (`fallbacks: "default"`) answers on another model on a refusal; the model that served is recorded.
- No call is made when nothing was bought, when any data failed its checks, or when there is no WETH price.
- The full input and output are kept for 30 days (`GET /api/trading/runs/:id/llm`).
- For each data key, how many decisions in a row did not use it is counted.

**Swap.**
- Uniswap Trading API, classic routing only: `check_approval` → approval via Circle if needed → `/quote` → Permit2 signature (Circle sign typed data) → `/swap` (simulated).
- `swap.data` is sent unchanged as `callData` in a Circle contract execution.
- It is confirmed by Circle's state and the Base receipt.

**Caps.**
- `TRADING_SWAP_MAX_USD` per swap and `TRADING_SWAP_DAILY_MAX_USD` per JST day. An amount over either is not sent (never cut down).
- `TRADING_SLIPPAGE_PCT`, which is also the price-impact limit.
- `TRADING_QUOTE_MAX_AGE_SEC` (quotes older than this are fetched again).
- Nothing below $0.50.

**Dry run** (`TRADING_DRY_RUN` ≠ `"false"`, the default).
- Data is bought, Claude decides, the quote and the Permit2 signature are made and `/swap` is built. Nothing is sent.
- A request can force a dry run but never a live one.

**Review.** An hour later (`TRADING_REVIEW_AFTER_SEC`), the swap is marked to the pool price. The due reviews are in Upstash and a one-minute loop takes them, so a restart loses none.

## P&L on aa.x402jp.com

`GET /api/events` and the "Autonomous Trading" section, computed in `src/store/event-ledger.ts`:

```
net = trade P&L (realized + unrealized) − x402 data − gas − Claude
```

- The 06:00 purchases from the same wallet are not trading costs and are not counted.
- Live runs and dry runs are shown apart. Dry runs use paper fills from the quote; their data and Claude costs are real.

## Endpoints (Railway server)

| Method | Path | |
|---|---|---|
| POST | `/api/trading/trigger` | Manual test, `Authorization: Bearer $TRADING_TRIGGER_TOKEN`. Body: `{ "usd": 250000, "direction": 1, "dryRun": true, "force": { "side": "buy", "usd": 1 }, "wait": true }` |
| GET | `/api/trading/status` | Settings, today's counters, wallet USDC, unused-data streaks, what is configured, the watcher's last look (`watch`) |
| GET | `/api/trading/runs/:id/llm` | Claude's full input and output (Bearer) |
| GET | `/api/events` | Runs, reviews, P&L |

## Railway variables

**Already set:** `CIRCLE_API_KEY`, `CIRCLE_ENTITY_SECRET`, `CIRCLE_EVM_WALLET_ID`, `CIRCLE_EVM_WALLET_ADDRESS`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.

**To add:**
- `ANTHROPIC_API_KEY`
- `UNISWAP_API_KEY`
- `TRADING_TRIGGER_TOKEN`: any long random string (manual tests only).

**Optional, with defaults:**
- `TRADING_DRY_RUN=true`
- `TRADING_WATCH=true` (`false` stops the minute watch)
- `TRADING_WATCH_POOLS=0x6c561b446416e1a00e8e93e221854d6ea4171372` (v3 USDC/WETH 0.3%)
- `TRADING_MIN_EVENT_USD=50000`, `TRADING_COOLDOWN_MIN=30`
- `TRADING_DATA_PER_TRIGGER_USD=0.05`, `TRADING_DATA_DAILY_USD=0.5`
- `TRADING_SWAP_MAX_USD=5`, `TRADING_SWAP_DAILY_MAX_USD=20`, `TRADING_SLIPPAGE_PCT=0.5`
- `TRADING_QUOTE_MAX_AGE_SEC=30`, `TRADING_REVIEW_AFTER_SEC=3600`
- `TRADING_RESERVE_USDC=10`
- `TRADING_LLM_MODEL=claude-opus-5-5`, `TRADING_LLM_EFFORT=high`
