# Paper strategies

Rules for picking and selling, run side by side on live quotes **without money**. The owner decides from the results which rule gets real money; nothing is funded automatically. The live trades (rules, caps, picks, sells) are not changed by any of this.

This page has the mechanism and the settings only. The results, the tokens and Nansen's figures are not published (see the end).

## Picking

Code only; Claude is not called. One token at most per strategy and cycle.

| Entry | Buys | Order |
|---|---|---|
| `flow` | Nansen Smart Money netflow of $25,000 or more over 24h | netflow ÷ market cap |
| `trend` | a trending token up in 1h, 6h and 24h, 24h below +30%, more buys than sells | 24h volume ÷ liquidity |
| `rebound` | down 8% or more over 24h, up in the last hour | 1h change |
| `major` | a major token (`MAJOR_TOKENS`) up 2% or more over 24h | 24h change |
| `stock` | a tokenized stock up over 24h, only while the US market is open | 24h change |
| `random` | any token that passed the filters, stocks left out | sha-256 of the cycle's id and the token, so it can be drawn again |
| `claude` | what the live cycle's Claude decided to buy | – |

`random` is the yardstick: a strategy that does not beat it has only followed the market.

Every token goes through the live filters (`filterPools`, `filterStocks`), the blocked list, a round trip at $25 (at most 1.5%) and the Token-2022 pause check. `major` and `flow` tokens need their pool's figures: the live cycle's token info when it bought it, else GeckoTerminal's free public API, which answers in the same shape. A token whose answer lacks a value the strategy needs is left out of that strategy with the reason; a missing value is never read as 0. A netflow above the token's market cap is not believed, as in the live cycle.

## Selling

| Exit | Take profit | Stop loss | Profit lock | Limit |
|---|---|---|---|---|
| `current` | +20% | −5% | two quotes in a row at +10%, then sold at +5% | 48h |
| `runner` | +20% | −5% | as `current` | at 48h: sold unless up 2% or more; then kept until 5% below its highest value since, 7 days at most |
| `short` | +5% | −5% | none | 12h |
| `stock` | +5% | −3% (also while the market is closed) | none | 5 US trading days |

Every entry but `stock` is bought once and sold three ways: 18 sets, and `stock` makes 19. `runner` (since 2026-12-31) asks whether the 48-hour limit sells winners too early. It copies `current`'s buys and takes no part in the choice, so the other 13 sets pick as they did before it; a token it still holds, or a full book, is skipped. The live `exitRule` and `lockAfter` decide, with these values (`config/paper-strategies.json`).

## Money and records

- Each set has a virtual $200: $25 a buy, 8 positions at most, never the same token twice.
- The buy price is what a $25 quote gives; the sell price is the quote for that amount back to USDC. An estimate of each swap's gas is added. `chain.swap` is never called; nothing is signed or sent.
- `trading:paper:<set>:positions` for each set, `paper_exits` and `paper_runs` for the records. The live positions, `select_runs`, `exit_runs` and the `perf_*` lists are not written.
- `src/trading/paper/` follows the live loop (`setAfterLive` in `select.ts`): after each scheduled select cycle and after each exit review. It is not awaited, waits while live work is running, and an error or a timeout ends in it.
- Positions are quoted every 5 minutes, one quote a token for all sets, scaled by the amount. Every 15 minutes for two hours after a quote API answers with its rate limit, and while a chain holds more than 40 different tokens.

## Data

A cycle whose live run bought data uses that data. When the live run bought none, the trending list, the major tokens' prices, the stocks' prices (market open only) and the netflow are bought for the paper strategies: at most `TRADING_PAPER_DATA_DAILY_USD` ($0.50) a chain and day, counted apart from the live budget, and only while the wallet keeps its $5 reserve and one live cycle's data budget ($0.30).

`TRADING_PAPER_STRATEGIES=false` stops everything here.

## Results

`GET /api/trading/paper` with `Authorization: Bearer $TRADING_TRIGGER_TOKEN` (`?runs=N` for more cycles). For each set: P&L (realized and unrealized), sells, wins and losses, the average per sell, sells by reason, the P&L without the best single trade, and the difference from `random` sold the same way. `runnerVsCurrent` compares the buys that `runner` and `current` made together and have both sold. The data bought for the paper strategies is given apart and is in no P&L.

`candidate: true` marks a set that meets all four: 20 sells or more, a positive P&L, still positive without its best trade, and a higher average per sell than `random` sold the same way. `stock` is compared with buying every eligible tokenized stock, the same amount each, whenever it buys one.

## Not public

[Nansen's guidelines](https://docs.nansen.ai/guides/data-redistribution-guidelines) do not allow its Smart Money flows to be redistributed without approval. The results and tokens are therefore on no page, feed or open endpoint, the logs carry counts only, and this repository has no token, netflow figure or result of `flow`.
