# Autonomous Trading

AA's trading part runs inside the Railway server, next to the 06:00 run. Since 2026-12-06 (V2) it chooses what to trade from CoinGecko's Base trending pools:

1. **Every 3 hours** (`TRADING_SELECT_EVERY_MIN`, 180), and at once after a sale, it buys the trending list over x402, filters it in code, checks each token can be sold back, and buys token info for the top three.
2. While the US market is open, the same cycle buys the market data of the **tokenized US stocks on Base** (base.org/stocks, 10 tokens) in one call, and checks those the same way.
3. **Claude** reads that data and picks one token to buy, or none.
4. It **buys** with USDC on Uniswap, or through **KyberSwap** when Uniswap has no route, within caps the code enforces.
5. **Every 5 minutes** (`TRADING_EXIT_EVERY_MIN`) each position is quoted back to USDC where it was bought. The code, not Claude, sells it at +20% (take profit), −5% (stop loss) or after 48 hours (expiry); a tokenized stock at +5%, −3% or after 5 US trading days, with only the stop loss while the US market is closed.

AA is an internal test: the company's own money, the company as the buyer. Trades in tokenized US stocks stay on chain and show on aa.x402jp.com, like every other trade; anything published about it starts from that.

The code is in `src/trading/` (`select.ts`, `trending.ts`, `stocks.ts`, `venue.ts`, `kyber.ts`, `pick.ts`); state is kept in Upstash (`src/trading/state.ts`).

**V1 is kept but off.** V1 (2026-12-05) woke on a large swap in the USDC/WETH pool and traded USDC ⇄ WETH (`agent.ts`, `watch.ts`). It runs only with `TRADING_WATCH=true`. Its records stay in `event_runs`, and its P&L is still added to the same total.

## When a cycle runs

Each chain's cycle runs every 3 hours. Since 2026-12-31 a live sale starts one early (`selectDue` in `select.ts`):

- on the chain of the sale, in the same minute. A 48-hour sale comes minutes after the cycle that bought the token, so its place used to stay empty for about 3 hours;
- on the other chain, 90 minutes after that (half the interval), so the two chains take turns.

Either cycle starts the chain's 3 hours again. What was sold less than 90 minutes ago, or the same stock on the other chain, is left out of the candidates, so a stop loss is not bought straight back. The caps, the reserve and the data limits are the same as in any cycle, and the record's first note says which sale started it.

## After a deploy that changes the payment packages

`POST /api/trading/deploy-check` (Bearer) checks the production wallets once (`src/trading/deploy-check.ts`). It buys one answer from EDINET402, our own seller, on Base and one on Solana ($0.005 each), and prepares the sale of each Solana position: Jupiter's transaction, signed by Circle, the signature verified, then simulated. The sale is never sent.

It runs once per `CHECK_ID`; a second request pays nothing and gets the first result. It refuses while a selection or an exit review runs, within 15 minutes before a selection, and while the US market is open or about to open. The answer holds the payments' transaction ids and no signed transaction; the log holds step names.

## When Upstash does not answer

On 2026-12-31 Upstash refused every command for about five hours (its plan's limit), and nothing was sold in that time: the exit review stopped at its first read. Since then (`holdings.ts`):

- **Sells go on.** The server keeps a copy of the open positions, in memory and in a file, and the review uses it. A sold position leaves the copy at once, so it is not sold again.
- **Records are written later.** What Upstash did not take waits in order and is written when it answers. A write that had arrived without its answer is not added twice.
- **Buys wait** while the positions cannot be read or a record is waiting. The cycle is not used up; it runs once they can.
- One position's error no longer keeps the others from being checked, and a manual sell and the review cannot sell the same position together.

The file does not outlive a new deployment unless Railway has a volume (`RAILWAY_VOLUME_MOUNT_PATH`). A deployment made while Upstash is down therefore has nothing to sell from, and the watch reports it.

**The watch.** `GET /api/trading/health` answers from memory: 200, or 503 with `problems` when for 15 minutes there was no whole review (`review_stopped`), a position had no quote (`unquoted`), or Upstash did not answer (`store_down`). `.github/workflows/trading-watch.yml` asks every 10 minutes and fails when it is not 200, at most once an hour; GitHub mails failed runs. Schedules run from the repository's default branch only.

## V2: one select cycle

**Data (CoinGecko over x402, $0.005 a call on Base).**
- `GET /api/v3/x402/onchain/networks/base/trending_pools?duration=1h&include=base_token,quote_token,dex&include_gt_community_data=true` (20 pools).
- `GET /api/v3/x402/onchain/networks/base/tokens/{address}?include=top_pools`, for the top three candidates.
- **Chosen through Seller Probe.** They are built from a CoinGecko onchain x402 endpoint that Seller Probe judges "as described" through the same `selectTargets` as the 06:00 purchase: the token endpoint first, otherwise another CoinGecko onchain endpoint such as `search/pools` (same seller, API and payment; since 2026-12-07 the token endpoint is A1, "usage not published"). Only the path and query are changed, and the changed inputs are recorded; each cycle notes which verdict it rests on. Without one, nothing is bought that cycle.
- Paid with the shared `buyTarget` and judged by Seller Probe's checks.
- A seller's 5xx to the unpaid request is tried again (up to 3 times). A payment header over 6 KB has the 402's echoed `extensions` dropped (the Bazaar schema made a Solana payment header 8,284 bytes, and CoinGecko once answered "400 Request Header Or Cookie Too Large"); what is signed is unchanged. A trending list or token info that fails a check is not used.

**Filters (code, all settable).** Each condition is checked for every pool, so the record counts the drops per condition:
- Base;
- quote token USDC or WETH (and the token is not USDC or WETH itself);
- liquidity `reserve_in_usd` ≥ $100k;
- 24h volume ≥ $50k;
- pool age ≥ 24h;
- community suspicious reports = 0, counted per token: a report on any pool of the token drops all its pools (missing community data counts as a fail);
- not a token that already passed in a higher-ranked pool, not already held, not blocked.
- not a USD stablecoin (price within $1 ± 3% and a 24h change under 1%; `TRADING_DROP_STABLECOINS=false` keeps them): it cannot meet the exit rules, and Claude would only be paid to say so.

**Tokenized stocks** (`src/trading/stocks.ts`, `TRADING_STOCK_TOKENS`; `none` leaves them out).
- One call for all ten: `GET /api/v3/x402/onchain/simple/networks/base/token_price/{addresses}?include_market_cap=true&include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true` ($0.005), built from Seller Probe's CoinGecko request like the trending list. (`tokens/multi` is not offered over x402.)
- The same liquidity and 24h volume floors; pool age and community reports do not apply (the answer has no pool, and the issuer is known). Held, blocked and already-trending tokens are left out.
- Every stock that passes goes to the sellability check; no token info is bought for them.
- **Only while the US market is open** (Mon–Fri 9:30–16:00 America/New_York, NYSE holidays and 13:00 early closes excepted; `src/trading/market.ts`, calendar for 2026–2027, `TRADING_MARKET_HOLIDAYS` adds dates). Outside those hours the share price does not move but the DEX price does, so a new stock buy waits for the open: the stock data is not bought, and a tokenized stock in the trending list (a Coinbase Tokenized Stock by its CoinGecko id or address) is dropped as `market_closed`.

**Can it be sold back** (`trending.ts`, `venue.ts`). For each trending survivor in order until three pass, and for each stock that passed its floors:
- a quote buys it for $5 (`TRADING_SELL_TEST_USD`), then another sells what that buys back to USDC, both on the same venue;
- Uniswap's Trading API first (CLASSIC routing, Uniswap pools only); if it has no route or the round trip fails there, KyberSwap's aggregator (no API key; it routes across Base DEXes, Aerodrome included);
- the round trip may lose at most 3%, and the route may report no transfer fee (`buyFeeBps` / `sellFeeBps`, Uniswap only).

Nothing is signed or sent for this check. The venue that passed is recorded, and the buy, the exit quotes and the sell use it (the sell falls back to the other venue when it has no route).

**Decision (Claude).**
- Claude gets, unedited: each candidate's trending entry, its round-trip quote and its token info.
- It also gets the limits, the USDC above the reserve, the open positions and the exit rules.
- It returns schema-checked JSON: `action` (buy / none), `token`, `amount_usd`, `reason`, `used_data`, `unused_data`.
- A token that is not a candidate is not bought.
- The full input and output are kept for 30 days (`GET /api/trading/runs/:id/llm`).
- No call is made when no candidate is left.

**Buy.**
- USDC → token on the recorded venue.
  - Uniswap, the same flow as V1: `check_approval` → `/quote` → Permit2 signature → `/swap` → Circle contract execution.
  - KyberSwap (`kyber.ts`): `GET /routes` → an ERC-20 `approve` of the exact amount to its router when the allowance is short (Circle contract execution) → `POST /route/build` with gas estimation (a simulation) → the router calldata unchanged as a Circle contract execution. A dry run builds without estimation, since nothing is approved yet.
- Slippage is `TRADING_TOKEN_SLIPPAGE_PCT` (1%).
- **Transfer-fee check after the buy.** The quotes do not always show a transfer fee. When the wallet receives clearly less than quoted (below the quote less slippage and 0.5%), the token is blocked and sold at once (reason `transfer_fee`).

**Caps (code).** A proposal over any cap is recorded with the reason and not sent; it is never cut down.
- $50 a buy (`TRADING_BUY_MAX_USD`).
- $100 of open positions at cost, Base and Solana counted as one total (`TRADING_HELD_MAX_USD`).
- 4 tokens held at once, both chains together (`TRADING_MAX_TOKENS`).
- Claude is told these caps, what is held on both chains and the most it may buy now (the least of the per-buy cap, the room under the total and the USDC above the reserve); it chooses the amount within that. The code decides what is sent: a proposal over a cap is recorded and not sent, never cut down.
- The round trip (buy, then sell what it buys) is quoted at the most this cycle could buy; when Claude chooses less, it is quoted again at that amount. A buy whose round trip was not quoted at the amount sent is not sent. The loss limit stays (`TRADING_MAX_ROUND_TRIP_LOSS_PCT` on Base, `TRADING_SOL_MAX_ROUND_TRIP_LOSS_PCT` on Solana).
- One buy at a time across chains, so two cycles cannot spend the same room.
- Base keeps ETH for gas (`TRADING_RESERVE_ETH`, 0.0003); below it nothing is bought.
- $0.50 of data a day (`TRADING_DATA_DAILY_USD`; $0.05 a cycle).
- The $5 USDC reserve ($10 before 2026-12-29).

When there is no room (3 tokens held, or $20 at cost), the cycle buys no data at all.

**Exit (code, every 5 minutes).**
- Each position is quoted back to USDC on its venue (the other if that has no route).
- It is sold at ≥ +20% (`TRADING_TAKE_PROFIT_PCT`), ≤ −5% (`TRADING_STOP_LOSS_PCT`; −10% before 2026-12-28) or after 48h (`TRADING_MAX_HOLD_H`).
- **Profit lock** (2026-12-29): once up 10% (`TRADING_LOCK_TRIGGER_PCT`) in two quotes in a row, it is sold at +5% (`TRADING_LOCK_FLOOR_PCT`) or below.
- **Tokenized stocks have their own rules:** +5% (`TRADING_STOCK_TAKE_PROFIT_PCT`), −3% (`TRADING_STOCK_STOP_LOSS_PCT`), or after 5 US trading days (`TRADING_STOCK_MAX_HOLD_DAYS`). While the US market is closed only the stop loss applies.
- A failed sell is tried again after 30 minutes.
- A manual sell is `POST /api/trading/sell`.

**Records.**
- `select_runs` (one per cycle):
  - the trending list as seen;
  - the filter drops per condition, and every dropped pool with its reasons;
  - each sellability result and the candidates;
  - the data bought and Seller Probe's verdicts;
  - Claude's answer (input kept apart);
  - the plan and any refusal, the swap, the gas and the position opened.
- `exit_runs` (one per sell): the reason (`take_profit` / `stop_loss` / `expiry` / `manual` / `transfer_fee`), the quote, the swap, the proceeds and realized P&L.
- Open positions are in `trading:positions:live|paper`: amount, cost, gas, last quote. Blocked tokens are in `trading:blocked`.

## Solana (2026-12-07)

The same select cycle runs on Solana; `TRADING_CHAINS` (default `base,solana`) picks the chains. Base and Solana keep their positions, counters and blocked tokens apart (Solana's Upstash keys start `trading:sol:`); the records carry `chain: "solana"`.

| | Base | Solana |
|---|---|---|
| Data (CoinGecko over x402, $0.005 a call) | paid from 0xAE7C… (Circle EVM) | paid from 7PVT… (Circle Solana; `src/probe/svm-client.ts`, Solana legs only) |
| Trending | `networks/base/trending_pools` | `networks/solana/trending_pools`; quote token USDC or SOL; mints keep their case |
| Round trip, valuation | Uniswap, then KyberSwap; loss ≤ 3% | Jupiter `/order` without a taker (quotes only); loss ≤ 1.5% (`TRADING_SOL_MAX_ROUND_TRIP_LOSS_PCT`) |
| Swap | Uniswap / KyberSwap via Circle contract execution | Jupiter Swap API V2: `GET /order` (taker 7PVT…) → the transaction signed by Circle's sign-transaction API → `POST /execute` (`src/trading/jupiter.ts`) |
| Tokenized stocks | base.org/stocks (10, Coinbase) | Backed's xStocks, **off** unless `TRADING_SOL_STOCKS=true` |
| Reserve | USDC $5 (`TRADING_RESERVE_USDC`) | USDC $5 (`TRADING_SOL_RESERVE_USDC`) and SOL 0.05 (`TRADING_SOL_RESERVE_SOL`) for fees and token-account rent |

**Jupiter.**
- The transaction from `/order` asks only the taker (7PVT…) to sign; it is decoded, the taker's slot is filled with Circle's signature, and it is sent to `/execute` unchanged otherwise. A dry run signs too (that is the check) and does not call `/execute`.
- Fees: the transaction fee from the confirmed transaction (lamports) at the SOL price (Jupiter Price API V3). The rent of a new token account (about 0.002 SOL) is recorded in the swap's notes.
- Without `JUPITER_API_KEY` Jupiter allows 0.5 requests a second; calls are paced to it and a 429 is retried. A free key (developers.jup.ag/portal) doubles it.

**xStocks.**
- Listed from Backed's public API (`https://api.xstocks.fi/api/v2/public/assets`, Solana deployments), then kept only where Jupiter shows liquidity ≥ `TRADING_MIN_RESERVE_USD`; the `TRADING_SOL_STOCK_TOP` (10) most liquid. On 2026-12-07: 1,420 listed, 20 with ≥ $100k.
- Bought only while the US market is open, exit on the stock rules — the same as Base.
- While they are off, an xStock reaching the Solana trending list is dropped too (`stocks_off`); it is recognised by Backed's list (loaded daily even while off), its CoinGecko id or its name.
- **Off by default.** Backed's pages exclude the US, US persons and the UK, and "any other jurisdiction" where the offer would be unlawful; Japan is not named, and the full restricted-country list (in the prospectus at assets.backed.fi) could not be read from here. Set `TRADING_SOL_STOCKS=true` once eligibility is confirmed.

**Token-2022.**
- Before a buy and a sell the mint's extensions are read (`getAccountInfo`) and recorded: pausable, permanent delegate (the issuer can move tokens), transfer hook, scaled UI amount, freeze authority.
- A paused mint is not bought and is blocked; a held one that is paused cannot be sold and is blocked until it is unpaused.

**Manual test.** `POST /api/trading/select` with `{ "chain": "solana", "dryRun": false, "force": { "token": "<mint>", "usd": 1 } }` buys a token even outside the candidates, once it passes the round-trip check and the caps; `POST /api/trading/sell` with `{ "chain": "solana", "token": "<mint>" }` sells it back.

**On the site** the card shows the net per chain and in total, Solana transactions link to Solscan, and the CoinGecko data is marked "Data by CoinGecko API".

## One wallet, with a USDC reserve

AA's Base wallet `0xAE7C…feC8` (Circle Developer-Controlled Wallet, EOA) does both jobs: it pays for the data over x402 and it sends the swaps. `TRADING_RESERVE_USDC` stays in it: $5 since 2026-12-29, and $10 before (about 11 days of the 06:00 purchases, which stopped on 2026-12-28).

- **Data:** none is bought when the USDC above the reserve is less than one trigger's data budget.
- **Buys:** a buy swap that would take USDC below the reserve is not sent.
- **Claude** is told only the USDC above the reserve as what it may use.

Gas is paid in ETH from the same wallet. Circle's Gas Station covers SCA wallets only, and this is an EOA.

## V1 (off by default): flow of one trigger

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

**Dry run** (`TRADING_DRY_RUN` ≠ `"false"`, the default; V1 and V2).
- Data is bought, Claude decides, the quote and the Permit2 signature are made and `/swap` is built. Nothing is sent.
- V2's dry-run buys become paper positions (from the quote), exited by the same rules from quotes, and kept apart from live ones.
- A request can force a dry run but never a live one.

**Review.** An hour later (`TRADING_REVIEW_AFTER_SEC`), the swap is marked to the pool price. The due reviews are in Upstash and a one-minute loop takes them, so a restart loses none.

## P&L on aa.x402jp.com

`GET /api/events` and the "Autonomous Trading" section, computed in `src/store/event-ledger.ts`:

```
net = trade P&L (realized + unrealized) − x402 data − gas − Claude
```

- V2: realized = each sell's USDC − the position's cost; unrealized = each open position's last Uniswap quote back to USDC − its cost; gas of the buys and sells in USD at the time.
- The total is V1 + V2, each side (live, dry run) apart. `GET /api/events` returns V1 under `pnl` and V2 under `tokens` (`pnl`, `total`, `positions`, `selects`, `exits`).

- The 06:00 purchases from the same wallet are not trading costs and are not counted.
- Live runs and dry runs are shown apart. Dry runs use paper fills from the quote; their data and Claude costs are real.

## Endpoints (Railway server)

| Method | Path | |
|---|---|---|
| POST | `/api/trading/select` | Run one V2 select cycle now (Bearer). Body: `{ "dryRun": true, "maxBuyUsd": 1, "force": { "token": "0x…", "usd": 1 } }`. `maxBuyUsd` only lowers the cap; `force` skips Claude but the token must be a candidate. |
| POST | `/api/trading/sell` | Sell one position back to USDC now (Bearer). Body: `{ "token": "0x…" }` (`"dryRun": true` for a paper one) |
| POST | `/api/trading/trigger` | V1 manual test, `Authorization: Bearer $TRADING_TRIGGER_TOKEN`. Body: `{ "usd": 250000, "direction": 1, "dryRun": true, "force": { "side": "buy", "usd": 1 }, "wait": true }` |
| GET | `/api/trading/status` | Settings, today's counters, wallet USDC, what is configured; V2 under `select` (filters, caps, exit rules, positions, blocked tokens, last cycle); V1's watcher under `watch` |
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
- V2: `TRADING_SELECT=true`, `TRADING_SELECT_EVERY_MIN=180`, `TRADING_EXIT_EVERY_MIN=5`
- Chains: `TRADING_CHAINS=base,solana`
- Solana: `TRADING_SOL_DRY_RUN` (`false` sends Solana swaps while Base stays dry; unset follows `TRADING_DRY_RUN`), `TRADING_SOL_RESERVE_USDC=5`, `TRADING_SOL_RESERVE_SOL=0.05`, `TRADING_SOL_MAX_ROUND_TRIP_LOSS_PCT=1.5`, `TRADING_SOL_SLIPPAGE_PCT=1`, `TRADING_SOL_STOCKS=false`, `TRADING_SOL_STOCK_TOP=10`; `JUPITER_API_KEY` (optional); `SOLANA_RPC_URL` and `CIRCLE_SOLANA_WALLET_ID` / `_ADDRESS` (already set for the x402 Solana payments)
- V2 stocks: `TRADING_STOCK_TOKENS` (the 10 base.org/stocks addresses; `none` to leave them out), `TRADING_STOCK_TAKE_PROFIT_PCT=5`, `TRADING_STOCK_STOP_LOSS_PCT=3`, `TRADING_STOCK_MAX_HOLD_DAYS=5`, `TRADING_MARKET_HOLIDAYS`
- V2 filters: `TRADING_MIN_RESERVE_USD=100000`, `TRADING_MIN_VOLUME_24H_USD=50000`, `TRADING_MIN_POOL_AGE_H=24`, `TRADING_MAX_SUS_REPORTS=0`, `TRADING_SELL_TEST_USD=5`, `TRADING_MAX_ROUND_TRIP_LOSS_PCT=3`, `TRADING_TOKEN_INFO_TOP=3`
- V2 caps and exits: `TRADING_BUY_MAX_USD=50`, `TRADING_HELD_MAX_USD=100`, `TRADING_MAX_TOKENS=4`, `TRADING_RESERVE_ETH=0.0003`, `TRADING_DATA_PER_SELECT_USD=0.05`, `TRADING_TOKEN_SLIPPAGE_PCT=1`, `TRADING_TAKE_PROFIT_PCT=20`, `TRADING_STOP_LOSS_PCT=5`, `TRADING_LOCK_TRIGGER_PCT=10`, `TRADING_LOCK_FLOOR_PCT=5`, `TRADING_MAX_HOLD_H=48`
- V1: `TRADING_WATCH=false` (`true` turns the minute watch back on)
- `TRADING_WATCH_POOLS=0x6c561b446416e1a00e8e93e221854d6ea4171372` (v3 USDC/WETH 0.3%)
- `TRADING_MIN_EVENT_USD=50000`, `TRADING_COOLDOWN_MIN=30`
- `TRADING_DATA_PER_TRIGGER_USD=0.05`, `TRADING_DATA_DAILY_USD=0.5`
- `TRADING_SWAP_MAX_USD=5`, `TRADING_SWAP_DAILY_MAX_USD=20`, `TRADING_SLIPPAGE_PCT=0.5`
- `TRADING_QUOTE_MAX_AGE_SEC=30`, `TRADING_REVIEW_AFTER_SEC=3600`
- `TRADING_RESERVE_USDC=5`, `TRADING_EDINET_RESERVE_USDC=1`
- `TRADING_LLM_MODEL=claude-opus-5-5`, `TRADING_LLM_EFFORT=medium`

## Track record (運用成績)

aa.x402jp.com → Trading → 運用成績, and the same as JSON at `GET /api/trading/performance` (`src/store/performance.ts`).

- **Start.** The first time both chains run live with the $50 / $100 caps (stored in Upstash `trading:performance:since`), or `TRADING_PERFORMANCE_SINCE`. No end: it accumulates. Live trades before the start (the $1 tests, the manual JUP round trip) are summed apart; dry runs are not counted.
- **Per chain and kind.** Base tokenized stocks, Solana xStocks, trending tokens: trades, won and lost.
- **P&L.** Realized (proceeds − cost of each sale) and unrealized (each open position at its sell quote, refreshed every 5 minutes).
- **Costs.** The x402 data and the Claude call of every live select cycle since the start, the gas of every live buy and sell. Net = realized + unrealized − data − Claude − gas. Also the cost per decision ((data + Claude) ÷ the cycles in which Claude was asked) and the P&L per trade.
- **Autonomous and manual apart.** A trade Claude chose and a trade forced by a request are counted separately, in numbers and in P&L.
- **Each trade.** When, chain, token, buy and sell amounts, P&L, why it was sold (take profit, stop loss, expiry, manual), the BaseScan / Solscan transactions, Claude's reason (shortened).
- **Kept.** Live runs are also written, cut to what the track record reads, to `perf_selects` and `perf_exits` (20,000 entries each), so the record outlives the 1,000-entry run lists.
- Only public facts: no key, token or internal URL.

## Trusted sellers and Nansen (2026-12-16)

**Trusted sellers** (`config/trusted-sellers.json`, read by `src/trading/trusted.ts`): large sellers bought without Seller Probe's verdict — CoinGecko (`pro-api.coingecko.com`, at most $0.01 a call) and Nansen (`api.nansen.ai`, at most $0.05 a call). The record's selection says 判定の根拠：許可リスト. Every other seller still needs Seller Probe's "as described". The payee (payTo) and the price are still read from each 402; a 402 above the seller's cap is not paid, and the paying client refuses to sign above it. The previous rule for CoinGecko (any as-described CoinGecko onchain endpoint) is only used if CoinGecko is taken off the list. A trusted seller's delivered JSON is used even when one of Seller Probe's content checks fails (the checks are still recorded).

**Nansen over x402** (`src/trading/nansen.ts`). x402 v2 only (PAYMENT-SIGNATURE), every call a POST with a JSON body. **No API key is ever sent** — with a key Nansen skips the payment — and a request can carry no header but Content-Type and `X-Payer-Address` (the paying wallet, for the campaign's half price on a wallet's first 100 calls). Paid from the wallet of the token's chain: Base USDC from the Base wallet, Solana USDC from 7PVT…. Purchases from Nansen start at least 2.2 seconds apart (its limit is 5 requests a second and 60 a minute per IP; a purchase is two requests). The retries are CoinGecko's: the unpaid request up to 3 times on 5xx or 2xx, the paid one once when it answered 5xx and no transfer happened.

What is bought (`config/smart-money.json` holds the numbers):

| When | Endpoint | Price | For |
|---|---|---|---|
| once a JST day, per chain | `/api/v1/smart-money/pnl-leaderboard` × 30 and 90 days | $0.05 each | the **tracking list**: wallets in the top 20 of both boards, at least 10 trades, sorted by realized spot PnL (not the 7-day board, not Hyperliquid perps) |
| every cycle, per chain | `/api/v1/smart-money/dex-trades` (the tracked wallets) | $0.05 | tokens they bought since the last cycle (trades of $1,000 or more) become candidates |
| when the tracked wallets are not in it | `/api/v1/profiler/dex-trades` per wallet (up to 3) | $0.01 each | the same, from each wallet's own trades |
| every cycle, per chain | `/api/v1/smart-money/netflow` | $0.05 | tokens outside the candidates with a 24h smart-money inflow of $25,000 or more (up to 3) become candidates |
| per candidate (up to 4) | `/api/v1/tgm/who-bought-sold`, `/api/v1/tgm/flow-intelligence` | $0.01 each | given to Claude beside CoinGecko's data |

A token Nansen puts forward gets CoinGecko's token info ($0.005), and its most liquid pool goes through the same filters as a trending pool (CoinGecko's token info carries no community data, so the suspicious-report check is not applied to these) and the same round trip. At most 4 are added a cycle. A tokenized stock Nansen does not cover is decided without Nansen.

Claude gets Nansen's answers unedited, with Nansen's field names, under keys starting with `nansen_`, and for a tracked trader's buy: which wallet, when, how much, and the wallet's 30- and 90-day realized PnL, win rate and trades. A buy by a tracked trader is not copied: Claude and the code's conditions still decide. The record says whether Claude's decision rested on Nansen (`decision.usedNansen`, from its used_data). Records keep each candidate's source (`trending`, `stocks`, `tracked`, `netflow`, `manual`); the track record counts trades and P&L per source, and the card and the track record split the data cost per seller.

**Budget.** The data a cycle may buy is `TRADING_DATA_PER_SELECT_USD` (0.30 since Nansen; 0.05 before), the data a day per chain `TRADING_DATA_DAILY_USD` (0.50, unchanged). When the day's budget runs low Nansen stops first, in this order: Profiler trades, flow-intelligence, netflow, who-bought-sold, the tracked wallets' trades, the leaderboards; each is bought only while the day's data left after it stays at least $0.10 (kept for CoinGecko) plus its floor in `config/smart-money.json`. `TRADING_NANSEN=false` turns Nansen off.

## Tokenized stocks only, and the SEC filings (2026-12-22)

**Only tokenized stocks.** Trending tokens are no longer candidates on either chain (`TRADING_TRENDING`, off; `true` brings them back). Candidates are Base's Coinbase tokenized stocks (base.org/stocks, plus ANTc, which reached the candidates only through the trending list) and Solana's xStocks that meet the liquidity and volume floors. New buys only while the US market is open; exits unchanged (+5% / −3% / 5 US trading days; positions bought before keep their own rules). The track record keeps the earlier trending trades in "by source"; no new ones are added.

**No data while nothing can be bought.** While the US market is closed the select cycle stops before buying any data (CoinGecko, Nansen, EDINET402). Open positions are still quoted and sold by the exit review every 5 minutes.

**Nansen.** The tracked traders (leaderboards, their DEX trades) and netflow are off (`config/smart-money.json`, `enabled: false`): in the live records they had put forward no tokenized-stock candidate (`GET /api/trading/smart-money-stats` counts it). With trending off they could only add tokenized stocks. who-bought-sold and flow-intelligence are bought only for tokenized stocks that passed the round trip.

**EDINET402** (`src/trading/edinet.ts`; osd.x402jp.com, our own seller, on the allowlist with `own: true` because its payee is our own address — any other path still refuses our own payee):

| What | Price | When |
|---|---|---|
| `GET /api/solana-stocks/{ticker}?view=full`: the US company's tender offers, 13D/13G holders, 8-K items with acceptance time, XBRL financials | $0.005 | each stock candidate, once a ticker a New York day (later cycles reuse it); xStocks by their symbol, Base's tokens by the ticker without the trailing c |
| `GET /api/solana-stocks/signals?date=…`: filings published while the US market was closed that meet its rules (new 13D, 13D/A up 2+ points, tender offers, 8-K key items) | $0.01 | each New York date from the last trading day through today, once; a date with none is free |

Paid from the Solana wallet (EDINET402 takes Solana USDC), also for Base's candidates. The unpaid request comes first: a 404 (no token, nothing filed) is free and Claude is told "no filings"; a candidate without signals is told "none". Claude gets the answers as sent, under `edinet_sec:<symbol>` and `edinet_signals:<symbol>`; the record says whether its decision rested on them (`decision.usedEdinet`), and the track record counts those trades.

## Citations (2026-12-23)

Claude must rest every pick, buy or none, on the data the cycle bought, cited by id (`src/trading/evidence.ts`).

- **Ids.** Every value Claude is given is a line "`id` = value". The id says where it came from — seller, endpoint, token, field as sent: `coingecko.token_price.NVDAx.h24_price_change_percentage`, `edinet402.ANT.current_reports.0.items.0.item`, `nansen.who_bought_sold.SPYx.data.0.bought_volume_usd`. Each id is tied to its payment: the x402 tx, "free" (EDINET402's 404 or an empty signals date), or "computed" for AA's own quotes, limits and positions (`aa.…`).
- **Answer.** Buy or none, the token, the amount, and the reasons as claims, each with the ids and values it rests on.
- **Check.** Every claim cites something; every id is one this cycle bought or computed; every cited value equals the stored one — numbers within half a unit of the last digit written (K/M/B and % allowed) or 0.1% of the value, whichever is larger, sign ignored ("down 7.1%" for −7.1386); text equal, or the stored text starting with it (a date for a timestamp); every number or date written in a claim is one of that claim's cited values (8-K, 13D, h24, 24h, 2x are not numbers); a buy cites at least one value that is not a price, from Nansen or EDINET402 (that a company has no filings counts; `TRADING_CITE_NONPRICE=false` drops this, for trending tokens).
- **Retry.** A failed answer is sent back once with what failed. A second failure is recorded as 見送り（引用不一致） and nothing is bought. Both calls count in Claude's cost. Sells are not checked: they follow the exit rules in code.
- **Records.** `decision.claims`, `decision.citations` (each cited value with the stored value, seller, endpoint and tx), `decision.citationCheck` (the rule, each attempt's failures, whether it was retried, the result). The track record shows each trade's claims with the data cited and the payment behind it, the decisions that bought nothing in the same form, and how many answers failed the check the first and the second time, by kind. The same is in `GET /api/trading/performance`.

## Every kind of token, Morpho and the public decision log (2026-12-23)

**Candidates.** Four sources on each chain, one select cycle:

| Source | Where from | Filters |
|---|---|---|
| Tokenized stocks (Base) / xStocks (Solana) | the stock lists, one CoinGecko token_price call | liquidity and 24h volume floors (no pool age or community data in that answer; the issuer is known); only while the US market is open |
| Trending | CoinGecko's trending pools (1h) | liquidity, 24h volume, pool age, not a stablecoin, no CoinGecko suspicious reports, quote token USDC (or WETH / SOL) |
| Major tokens | `MAJOR_TOKENS` in `src/trading/config.ts` (Base: WETH, cbBTC, MORPHO, VIRTUAL, AERO; Solana: JUP, RAY, PYTH, BONK, WIF, JTO; native SOL left out, as Solana's fees are paid in it), ranked each cycle by CoinGecko's market cap (one token_price call); the top `TRADING_MAJORS_TOP` (3) get token info | the same pool filters as a trending token (its most liquid pool from the token info; WETH may be the token itself, its pool's quote must still be USDC) |
| Nansen | tracked traders, netflow (off in `config/smart-money.json`) | the same pool filters |

Every candidate then needs the round trip at the amount that could be bought (≤ 1.5% lost, `TRADING_MAX_ROUND_TRIP_LOSS_PCT`, now the code's default too), and a Solana token's Token-2022 pause is checked before the buy. Only tokenized stocks wait for the US market: with trending or major tokens on, the cycle runs around the clock and the stocks are skipped while the market is closed. Exits are per kind as before (stocks +5% / −3% / 5 US trading days; the rest +20% / −10% / 48 hours). Nansen per candidate (who-bought-sold, flow-intelligence, at most 4 a cycle) goes to the tokens that are not stocks first: a buy must cite a value that is not a price, and for them Nansen is the only such value. The track record counts trades by source: 株式トークン / xStocks / トレンド / 主要銘柄 (and Nansen's, manual).

**Morpho** (`src/trading/morpho.ts`, `config/morpho.json`; Base only; deposits and withdrawals, never a borrow). The vault is fixed in the config: Steakhouse Prime USDC (`0xbeef0e0834849aCC03f0089F01f4F1Eeb06873C9`, V2, curator Steakhouse Financial), chosen 2026-12-23 from Morpho's list of Base USDC vaults by total assets ($297M, net APY 4.34%, no fee, no warnings; the figures and the vaults passed over are in the config). The agent never moves to another vault on its own.

- **After each live Base select**: the wallet keeps the $10 reserve, the day's unspent data budget and the next buy's cap (`min($50, $100 − held)`); the rest is deposited — not below `TRADING_MORPHO_MIN_USD` ($1) nor below the gas a deposit costs (the last one's, else $0.02). When the wallet is $1 or more short of what it keeps and Morpho holds USDC, the shortfall is withdrawn. `TRADING_MORPHO=false` stops deposits (withdrawals still run).
- **Before a buy**: the buy's amount (or all Morpho holds, if less) is withdrawn first; the swap is sent only after every withdrawal transaction is confirmed and the wallet still keeps the reserve. A withdrawal that is not confirmed is recorded and the buy is not sent. The caps count the USDC in Morpho as available.
- **The transactions** come from Morpho's CLI (`@morpho-org/cli` 0.2.0, `prepare-deposit` / `prepare-withdraw`), which simulates them on Base; the CLI runs as a child process with no secret in its environment. They are sent through Circle's contract execution, in order, each confirmed before the next, and only when the simulation ran with no error, every transaction is on Base and sends no ETH, each goes to the vault, Morpho's Bundler3 or (an approval) USDC with the spender Morpho's GeneralAdapter1 or the vault and no more than the deposit, and the simulation shows the wallet receiving the shares (deposit) or the USDC (withdraw). The CLI's read commands (`query-vaults`, `get-vault`) answered empty on 2026-12-23 (they read Morpho's retiring GraphQL API), so the vault list and the APY come from Morpho's MCP (`https://mcp.morpho.org/`, `morpho_query_vaults`); the position is read on chain (ERC-4626 `balanceOf` / `convertToAssets`).
- **Records**: `morpho_runs` (each move: amount, the APY and total assets then, each transaction with its tx and gas, the check, the position before and after, the interest so far). The track record adds `morpho` (deposited, withdrawn, value now, interest = value − what is still in, APY) and puts the interest in the net (`totals.morphoInterestUsd`; Morpho's gas in the gas). By hand: `POST /api/trading/morpho` (Bearer) with `{ "action": "deposit" | "withdraw", "usd": n }`, the same simulation and checks.

**The public decision log** (`src/store/decision-log.ts`):

| URL | What |
|---|---|
| `/decisions` | today's page (JST) and the list of days |
| `/decisions/YYYY-MM-DD` | one JST day, newest first |
| `/decisions/feed.json` | JSON Feed 1.1, the latest 50 entries (each with the full entry under `_aa`) |
| `/decisions/feed.xml` | RSS 2.0, the latest 50 |
| `/api/decisions?day=YYYY-MM-DD` | the same entries as JSON |

Each live select cycle: time, chain, the candidates and their source, how far it got (when it stopped before Claude: the step, in the record's words, and how many were left at each step — trending list, filters passed, major tokens ranked, stocks seen and passed, round trips and passes, candidates), Claude's decision and amount, the claims with each cited id, its value, the seller and the payment's tx (or AA's computation, or free), the citation check (and whether it was retried), the reason a buy was not sent, the buy's tx, and the Morpho moves around it. Every sale (reason, proceeds, realized P&L, tx) and every Morpho deposit or withdrawal (vault, why, APY, interest so far, txs; or why it was not sent) is in the same list. The pages are built on request from the stored live records (rebuilt at most every 20 seconds), so an entry appears as soon as it is recorded. Dry runs are left out; nothing secret is in them (no keys, no wallet ids, no prompts).

## At most 5 candidates for Claude (2026-12-24)

Once every filter and round trip has run, at most `TRADING_CLAUDE_MAX_CANDIDATES` (5) candidates go to Claude, chosen in code (`src/trading/rank.ts`, no Claude):

1. A candidate the same as a position held is left out: the same token, or the same stock on the other chain (NVDAc on Base and NVDAx on Solana are both NVDA).
2. The rest are ranked by 24h volume ÷ liquidity, highest first; a tie goes to the smaller round-trip loss; no volume or liquidity ranks last.
3. Each source that has a candidate (tokenized stocks, xStocks, trending, major tokens, Nansen's) gets its best one in first, in rank order; the places left go by rank.

CoinGecko's prices and liquidity, which the ranking needs, are still bought for every candidate; Nansen (who-bought-sold, flow-intelligence) and EDINET402 only for the ones given to Claude. Each select run records `ranking` (the rule, the limit, every candidate given and left out with its volume, liquidity, volume ÷ liquidity, round-trip loss, rank and why), `funnel.seen` / `passed` / `given` (tokens looked at, candidates after the filters, given to Claude) and `claude` (calls, input and output tokens, cost). The decision log shows the candidates given and those left out ("上限で外れた候補") with their rank and values; the track record's `perCycle` gives Claude's cost and the data per decision by JST day and chain.

## A smaller input for Claude (2026-12-24)

**Fields** (`src/trading/fields.ts`, `config/claude-fields.json`). Only the listed fields of each answer are sent to Claude; every value bought is still kept in the evidence book, checked when Claude cites it (a cited value it was not shown still checks against what was bought), and stored as bought. The list holds every field Claude cited in the live records and what a trade decision needs: price, 24h change, volume, liquidity, buys and sells, pool age, community reports and sentiment; the token info's token-level figures (not its pools); Nansen's labels and bought / sold / net volume per wallet and the net flow and wallet count per group; EDINET402's latest 8-K items, 13D/13G holders and percentages, tender offers, next earnings, and the XBRL figures for the latest quarter and the one a year before only; the round trip's amount, USDC back and loss (not its route); all of `aa.limits`. Each kind's `hidden` list names the fields no longer sent, with how often Claude had cited them before (none). On the 15 live inputs, what is sent comes to 18–25% of the characters, and none of the 210 citations in the 13 decisions with claims would have been cut. Each select records `claude.fields` (the config version), `claude.linesShown` and `claude.valuesHidden`.

**Conditions.** The caps, take profit, stop loss and holding time are `aa.limits` ids; the system prompt says a condition is cited from `aa.limits` or not written, and time windows are written as the field names (h1, h6, h24, m15), not as numbers of hours.

**Retry.** A failed answer is not sent back whole. The retry (its own short system prompt) gets each failed claim, its failures and the ids it may cite: the ones it cited, the values in the book equal to a number it wrote, ids like one it got wrong, and `aa.limits`; an answer-level failure (a buy with no value that is not a price) gets the chosen token's Nansen and EDINET402 values for one new claim. Claude returns only the rewritten claims (an empty one drops it, number 0 adds one); they replace those claims in the first answer, whose decision stays, and the whole answer is checked again. A second failure is still 見送り（引用不一致）. `citationCheck.retry` records the claims sent, the ids offered, and what was replaced, dropped or added.

**Prompt cache: not used.** A 5-minute cache costs 1.25× to write and 0.1× to read, and each cycle's data is new, so only its own retry could read it: 1.25 + 0.1 × retry rate against 1 + retry rate, cheaper only above a 28% retry rate. To add once the retry rate stays above that.

**Surges.** A token already up `TRADING_SURGE_DEPRIORITIZE_PCT` (30%) or more in 24h (CoinGecko's 24h change) goes after every other candidate, also in the one-per-source places; it is not left out, so it still reaches Claude when nothing else does. The decision log shows it with 「24時間で+◯%のため後ろに回した」.

`perCycle` in the track record adds input tokens per decision and the retry rate, by JST day and chain.

## Implausible Nansen figures, and one P&L figure (2026-12-27)

**Nansen above the market cap.** Before Claude is called, each candidate's Nansen answers (who-bought-sold, flow-intelligence) are checked against the token's market cap: CoinGecko's pool entry, the FDV when it has none, and for a major token the listing's market cap it is ranked by. An answer with any USD figure (`*_usd`) larger than that — one wallet or one group of wallets buying, selling or moving more than the whole token is worth — is not given to Claude and cannot be cited. It is still paid for, kept and stored as bought. The record keeps it under the candidate's `nansenDropped` (the answer, the field, the figure and the cap), and the decision log says 「Nansen の値が時価総額を超えたため Claude に渡さず」. No cap to compare with: nothing is held back.

**No netted figure.** The public JSON (`/api/events`, `/api/trading/performance`) shows the trades' P&L (`tradingPnlUsd`, realized + unrealized) and the costs of the trial (data, Claude, gas) side by side; `netUsd`, the one netted against the other, is left out of every response. The top card on the page shows the track record's figure (live, since the start), with the all-time figure — which has the trades before the start, the $1 tests and a manual round trip — under it.

## The stop loss at −5% (2026-12-28)

**The change.** The stop loss for everything but tokenized stocks is −5% (`TRADING_STOP_LOSS_PCT`, default 5; it was 10), on Base and on Solana. Unchanged: +20% take profit, 48 hours, the tokenized stocks' +5% / −3% / 5 US trading days, and the check every 5 minutes.

**Positions already held too.** A position does not keep the rules it was bought under: the exit review reads the rule in effect at each check. So −5% also applies to what was held at the change (cbBTC, VVV and RAY; NVDAx is a tokenized stock and stays at −3%). One at −5% or below at that moment is sold by the next review, as a normal `stop_loss`.

**Where it shows.** Claude is given `aa.limits.exit_rules.stop_loss_pct` = −5. Decisions before the change cite −10, the value then, and are left as they are. `scripts/nansen-signal-check.py` uses −10% for decisions before the change and −5% after it; earlier weeks' results are not rewritten.

## The USDC reserve at $5 (2026-12-29)

**The change.** Each chain keeps $5 of USDC instead of $10 (`TRADING_RESERVE_USDC` on Base, `TRADING_SOL_RESERVE_USDC` on Solana, both default 5). It is meant to last until more USDC is added.

**Why.** $10 was about 11 days of the 06:00 JST purchases, which are paid from the same wallet. Those purchases stopped on 2026-12-28 (`SCHEDULED_BUYS`), so nothing is left that the money has to wait for. If they start again, the reserve should go back up.

**What reads it.** What can be bought (balance − reserve − the cycle's data), whether a cycle buys data at all, the last check before a buy, and Morpho: what is deposited and what is withdrawn before a buy. All of them read the two settings. Unchanged: 0.05 SOL and 0.0003 ETH for fees, $50 a buy, $100 and 4 tokens held, the data budgets and the exits.

## Profit lock (2026-12-29)

**The rule.** A token that has been up 10% is not let fall back to a loss: its stop moves from −5% to +5% (`TRADING_LOCK_TRIGGER_PCT` 10, `TRADING_LOCK_FLOOR_PCT` 5). Base and Solana; not tokenized stocks, whose take profit is +5%. The +20% take profit and the 48 hours stay, and a position without the lock still stops at −5%.

**Setting it.** The 5-minute review sets the lock when two quotes in a row are at +10% or above, so one odd quote does not. A quote below +10% starts the count again; a review that got no quote neither counts nor resets it. Once set it is never unset. From then on a quote at +5% or below is sold as `profit_lock` — also when the price has jumped past it, so what is realized can be less than +5%.

**Where it is kept.** On the position itself in Upstash (`trading:positions:live`, `trading:sol:positions:live`): `lockStreak`, `lockedAt`, `lockedPct`. A restart or a deploy does not lose it. The rule also applies to positions bought before it, from the first review after the deploy.

**Where it shows.** `profit_lock` is its own reason in `exit_runs`, `/decisions` and its feeds (利益確保) and on the page; a held token with the lock carries a mark and when it was set. Claude is given `aa.limits.exit_rules.profit_lock_trigger_pct` and `profit_lock_floor_pct` and can cite them (`config/claude-fields.json` shows every `aa.limits` value). `scripts/nansen-signal-check.py` applies the rule to decisions from 2026-12-29 08:15Z on; earlier results are not rewritten.

## EDINET402's own floor, and gross volumes up to 10 times the market cap (2026-12-30)

**EDINET402.** It takes Solana USDC only, so at Solana's $5 reserve the tokenized stocks on Base would have been decided without their filings. It now has its own floor: it is bought as long as the Solana wallet stays at $1 or above (`TRADING_EDINET_RESERVE_USDC`). A company's filings are $0.005 and a day's off-hours signals $0.01, each bought once a day, so this is cents a day. Every other purchase on Solana, data and tokens, still stops at $5.

**Nansen above the market cap.** The check of 2026-12-27 now depends on the figure. who-bought-sold's gross volumes (`bought_volume_usd`, `sold_volume_usd`, `trade_volume_usd`) are a day's trading added up and can pass the market cap without being wrong: a tokenized stock on Base turned over five times its on-chain market cap in a day. They are held back above **10 times** it. Net figures (`net_volume_usd` and everything in flow-intelligence) are still held back above the market cap itself. The record's `nansenDropped` has `times: 10` when it was a gross volume. Earlier records are not rewritten.

## Paper strategies beside the live trades (2026-12-30)

Six ways to pick and two ways to sell run side by side without money, from `src/trading/paper/`. They change nothing here: see [paper-strategies.md](paper-strategies.md).

## Nansen's wallet labels are not public (2026-12-30)

Nansen's redistribution guidelines rule out its wallet labels on any page or API. Every public answer built from the select runs (`/api/events`, `/api/trading/performance`, `/decisions`, its feeds and `/api/decisions`) goes through `publicRuns()` in `src/store/nansen-labels.ts`: a label becomes the wallet's short address (`0x12ab34…`), Claude's raw answer is left out, and `/api/events` no longer has the tracked wallets' trades (`smartMoney.trackedBuys`). A name that cannot be tied to a wallet becomes `[label removed]`. Figures, wallets' trades and flows that Claude quotes stay, with "Powered by Nansen API" beside them.

The stored records and what Claude is given do not change. The names are read from each run's own data (`trading:llm:<run>`, kept 30 days) and kept in `trading:nansen:labels`, which no endpoint serves. If a run cannot be checked, the endpoint answers an error instead of the unchecked text.

## Updates (2026-12-30)

`/updates` lists the articles and `/updates/<name>` shows one (`src/updates.ts`). A new article is one new file, `site/updates/<YYYY-MM-DD>.md`: the `# ` line is the title, a line in `*…*` under it the byline, and the first sentence goes in the list. Add `<YYYY-MM-DD>-og.jpg` for the picture on social cards. The top page shows the three newest as cards under "Latest update", side by side (they scroll sideways on a phone); add `<YYYY-MM-DD>-banner.webp` (2000 × 857) for a card's picture.

## The hero picture (2026-12-31)

`site/hero/world.webp` (and a 1000-pixel copy) is our own collage of money from different places and times, printed in halftone dots:

- the dollar: the specimen $1 on uscurrency.gov, a US government picture, one-sided and with its left side turned into bits
- the torn violet note: 5,000 Mark, Germany, 1922 (Heimatmuseum und -Archiv Bad Bodendorf, on archive.org, CC0)
- the big stone: rai, the stone money of Yap; our own model, rendered in Blender
- the copper plate: Swedish plate money, half a daler, 1731, Cleveland Museum of Art 1916.763 (CC0)
- the knife: a Chinese knife coin, Metropolitan Museum of Art object 61140 (public domain)
- the owl: a silver tetradrachm of Athens, 480–449 BCE, Cleveland Museum of Art 1920.267 (CC0)
- the open ring: a manilla, West Africa, 16th–19th century, Metropolitan Museum of Art object 316620 (public domain)
- the gold coin: Kushan, King Havishka, 2nd century, Cleveland Museum of Art 1999.227 (CC0)
- the PC and the Bitcoin coin: modelled and rendered for it in Blender

`haze.webp` (smoke) and `snow.png` (TV static) are generated noise. These files are cached for a day, so a changed picture gets a new name.

## Cover Flow (2026-12-31)

The record lists on the top page are shown as covers, not in scroll boxes (`coverFlow` in `site/ui.js`): the front cover faces you, the others stand turned to its sides, and the front one's details are written out below. Turn them with a swipe or drag, a sideways wheel stroke, the arrow keys, the two buttons, or a tap on a cover; the labels above jump to a group. The loaders still fill the `<ul class="settle">`, which stays in the page hidden. A row can name its cover with `art: { k, big, n, tone, d, off }`; without it the row's name and price are used. With reduced motion set, covers change without moving.
