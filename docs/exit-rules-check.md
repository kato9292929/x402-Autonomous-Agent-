# Three sets of exit rules on the live buys

What other exit rules would have done with the 10 live buys since the track record's start (2026-12-20 01:18 JST). `python3 -I scripts/exit-rules-check.py [NOW]` reads the buys from `/api/trading/performance` and the prices as `nansen-signal-check.py` does: GeckoTerminal's free API, hourly candles, the most liquid pool, entry at the open of the first full hour after the buy. No paid data. The rules are not changed on this result alone.

- **A**: +20% / −10% / 48 hours (until 2026-12-28)
- **B**: +20% / −5% / 48 hours (2026-12-28)
- **C**: B and the profit lock, once up 10% sold at +5% or below (2026-12-29)

## 2026-12-29 07:56Z

High and low are over the 48 hours after the buy (or until now), also after a sale. "Open" is the gain at the last full hour.

| Token | Bought (JST) | USD | High | Low | A | B | C | What happened |
|---|---|---|---|---|---|---|---|---|
| VVV | 12-21 03:55 | 20 | +2.3% | −10.3% | stop loss −10.0% | stop loss −5.0% | as B | expiry −8.8% |
| GEN | 12-22 06:56 | 6 | +41.6% | −6.6% | take profit +20.0% | take profit +20.0% | as B | take profit +23.9% |
| cbBTC | 12-25 00:59 | 20 | +2.6% | −2.6% | expiry −0.1% | expiry −0.1% | as B | expiry −0.1% |
| ZEC | 12-25 02:34 | 8 | +7.0% | −4.7% | expiry +3.0% | expiry +3.0% | as B | expiry +2.9% |
| MORPHO | 12-26 00:59 | 1.99 | +2.0% | −1.2% | expiry +0.9% | expiry +0.9% | as B | expiry +0.5% |
| RAY | 12-27 20:32 | 7.45 | +0.8% | −6.4% | open −3.8% | stop loss −5.0% | as B | stop loss −6.2% |
| cbBTC | 12-27 22:00 | 17 | +1.1% | −4.2% | open −1.7% | open −1.7% | as B | open −2.4% |
| VVV | 12-28 13:04 | 15 | +16.7% | −2.4% | open +16.6% | open +16.6% | as B, lock set | open +14.3% |
| **8 buys, average** | | | | | **+3.1%** | **+3.6%** | **+3.6%** | |
| **on the amounts bought** | | 95.44 | | | **+$1.36** | **+$2.27** | **+$2.27** | |

Tokenized stocks have one set of rules (+5% / −3% / 5 US trading days), the same in all three:

| Token | Bought (JST) | USD | High | Low | The rules | What happened |
|---|---|---|---|---|---|---|
| NVDAx | 12-24 02:32 | 10 | +4.7% | −0.9% | open +3.1% | open +4.1% |
| SPCXx | 12-29 02:36 | 11.21 | +0.5% | −2.2% | open −1.3% | open +0.6% |

- **B against A** differs on two buys. The first VVV loses 5% instead of 10%. RAY is sold at −5% where A still holds it at −3.8%, so there the wider stop is ahead for now.
- **C against B** is the same on all eight. Only GEN and the second VVV were ever up 10%. GEN reached +20% first, and the second VVV has not come back to +5%. So these buys do not yet say anything about the profit lock, for or against.
- Three of A's results and two of B's and C's are still open, and one token (GEN) makes most of the gain.
- The candles are not AA's quotes. The entry is up to an hour after the buy and there is no trading cost: the second VVV shows +16.6% where AA's quote gave +14.3%, and MORPHO +0.9% for +0.5%. Within an hour the order of high and low is unknown, so the stop is checked before the take profit and the lock counts from the next hour. A real stop loss can sell below its line (RAY −6.2%).
