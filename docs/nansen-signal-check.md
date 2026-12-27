# Does Nansen's signal pay?

AA's buys rest mostly on one value: Nansen's top-PnL net flow (`nansen.flow_intelligence.<token>.data.0.top_pnl_net_flow_usd`). A buy must cite a value that is not a price, and for anything but a tokenized stock that value is Nansen's. This check asks, every week, from AA's public records alone (no paid data), whether that value pointed the right way.

`python3 scripts/nansen-signal-check.py [SINCE]` reads every live decision Claude made since SINCE (`/decisions`, `/api/trading/runs/:id/llm`), the values Claude was given, and what each candidate with Nansen's flow did afterwards: GeckoTerminal's free public API, hourly candles, AA's exit rules (+20% / −10% / 48 hours; tokenized stocks +5% / −3%, 7 days for 5 US trading days). Next to Claude it puts a simple rule: buy the candidate with the largest positive top-PnL net flow whose 24h change is 0 to +30% and whose round trip loses 1.5% or less.

## 2026-12-27 (decisions from 2026-12-22 15:00Z)

```
decisions with Claude                34   (210 candidates; 46 with Nansen's flow)
cycles with Nansen's flow            15   Claude and the rule agree in 12
Claude's buys                         4   NVDAx, cbBTC, ZEC, MORPHO        avg +1.1%
the rule's buys                       7   the same 4 + TSLAc, cbXRP, VVV   avg +0.7%
candidates, top-PnL net buying       19   avg afterwards +0.8%
candidates, top-PnL net selling/0    27   avg afterwards +2.0%
still within their exit window       32 of 46
```

- Claude's buys are the rule's, less three: TSLAc and cbXRP (small gains afterwards) and VVV, whose Nansen figures exceeded its market cap (Claude called them implausible; it fell 2%).
- In these five days, the candidates Nansen showed as net sold did better than the net bought ones: the tokenized stocks rose into the year end while Nansen showed selling. Five days, 26 tokens counted several times, most still open, and thin DEX pools for the stock tokens (an hourly high can cross +5% for a moment): no conclusion either way yet.
- Only 46 of 210 candidates carried Nansen's flow: the day's data budget ($0.50 per chain) stopped flow-intelligence after the first cycles. From 2026-12-27 the budget is $2 a day per chain, every candidate given to Claude gets who-bought-sold and flow-intelligence, and Nansen's tracked traders and netflow put candidates forward again.
