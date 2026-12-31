# What the owner looks at

AA moves the company's own money. A pull request that changes one of these parts gets the label **本人の確認が必要** (`.github/workflows/owner-review.yml`), and is merged after the owner has looked at it:

| Part | What counts |
|---|---|
| 上限・予備・売却ルール | the buy, holding and data caps, the USDC and gas reserve, the exit rules |
| 購入の順番待ち | the queue that lets one buy at a time read the room and the balance |
| 送金 | swaps, x402 payments, Morpho, and everything that signs |
| 決済・署名・売買の部品 | another version, source or range of the x402, Solana, Circle, Morpho or signing packages, or of anything they bring in, in `package.json` or `package-lock.json` |
| 決済先の一覧 | `config/trusted-sellers.json` and the endpoints AA pays |
| Bearerの確認 | the token check in front of the trading endpoints |
| CIの設定 | the workflows, this check, and the test and build scripts |

`.github/owner-review.json` holds the list: whole files, and patterns looked for in the changed lines of any other source file. Renames are switched off (`--no-renames`), so moving a listed file, or a listed piece of code into a new file, is still seen. A test fails when a listed file no longer exists.

The check only shows the label. It does not stop a merge, and it does not judge the change.
