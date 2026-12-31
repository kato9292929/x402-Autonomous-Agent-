/** 2026-12-30: Nansen's wallet labels never reach a public answer. Every label here is made up. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { labelsIn, publicRun, publicRuns, redactText, REMOVED, resetLabelsForTest, type RunLabel } from "../store/nansen-labels";
import { buildLog, dayPage, jsonFeed, rssFeed } from "../store/decision-log";
import { buildPerformance } from "../store/performance";
import type { SelectRunRecord } from "../store/event-store";
import * as state from "../trading/state";

const row = (sym: string, n: number) => `nansen.who_bought_sold.${sym}.data.${n}`;
const INPUT = {
  system: "Pick one token.",
  user: [
    `\`${row("AAA", 0)}.address_label\` = "🤖 Acmecorp Market Making [0x11aa22]"`,
    `\`${row("AAA", 1)}.address_label\` = "High Stakes [0x33bb44]"`,
    `\`${row("BBB", 0)}.address_label\` = "High Stakes [0x55cc66]"`,
    `\`${row("BBB", 1)}.address_label\` = "Top 100 on BBB Leaderboard [9Yk3mZqT]"`,
    `\`${row("BBB", 2)}.address_label\` = "🤓 \\"some_trader\\" on Forum [5Tq8wXyZ]"`,
    `\`${row("BBB", 3)}.address_label\` = "profit [0x77dd88]"`,
    `\`${row("BBB", 4)}.address_label\` = "Smart Trader [0x99ee00]"`,
  ].join("\n"),
};
const cite = (id: string, value: string) => ({ id, value });
const stored = (id: string, value: string) => ({ id, cited: value, stored: value, seller: "Nansen", endpoint: "https://api.nansen.ai/x", tx: null, paid: "x402", usd: 0.05 });

function run(over: Record<string, unknown> = {}): SelectRunRecord {
  const claims = [
    { claim: "AAA's largest net buyer is Acmecorp with 1200 USD, and High Stakes added 900 USD without selling.", citations: [cite(`${row("AAA", 0)}.address_label`, "🤖 Acmecorp Market Making [0x11aa22]"), cite(`${row("AAA", 1)}.net_usd`, "900")] },
    { claim: "A wallet labelled as a top BBB leaderboard trader bought, as did [0x55cc66]; the take profit is 20, and smart trader net flow is 0.", citations: [cite(`${row("BBB", 1)}.trade_volume`, "5")] },
  ];
  return {
    id: "2026-12-30T01:00:00.000Z:select",
    at: "2026-12-30T01:00:00.000Z",
    dryRun: false,
    chain: "base",
    candidates: [{ token: "0xaaa", symbol: "AAA", source: "trending" }, { token: "0xbbb", symbol: "BBB", source: "trending" }],
    notes: [`no buy: ${claims.map((c) => c.claim).join(" ").slice(0, 200)}`],
    errors: [],
    trending: [],
    decision: {
      action: "no_buy",
      symbol: null,
      token: null,
      sizeUsd: 0,
      reason: claims.map((c) => c.claim).join(" "),
      claims,
      citations: [stored(`${row("AAA", 0)}.address_label`, "🤖 Acmecorp Market Making [0x11aa22]"), stored(`${row("AAA", 1)}.net_usd`, "900"), stored(`${row("BBB", 1)}.trade_volume`, "5")],
      citationCheck: { retried: true, result: "ok", attempts: [{ ok: false, failures: [{ kind: "value_mismatch", detail: `${row("AAA", 0)}.address_label: cited "Acmecorp Market Making", stored "🤖 Acmecorp Market Making [0x11aa22]"` }] }] },
      llm: { modelRequested: "m", modelServed: "m", output: "Acmecorp Market Making [0x11aa22]", usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0.01 },
    },
    smartMoney: { added: [], trackedBuys: [{ symbol: "AAA", buys: [{ wallet: "0x33bb44", label: "High Stakes [0x33bb44]", valueUsd: 9, tx: "0x1" }] }], netflow: null },
    wallets: null,
    position: null,
    swap: null,
    ...over,
  } as unknown as SelectRunRecord;
}
const LEAK = /Acmecorp|High Stakes|some_trader|leaderboard|Leaderboard|\[0x|\[9Yk3|trackedBuys/;

test("the labels are read from the data Claude was given, with each wallet's short address", () => {
  const ls = labelsIn(INPUT);
  assert.equal(ls.length, 7);
  assert.deepEqual(ls[0], { path: row("AAA", 0), label: "🤖 Acmecorp Market Making [0x11aa22]", short: "0x11aa22" });
  assert.equal(ls[4].label, '🤓 "some_trader" on Forum [5Tq8wXyZ]');
  const older = labelsIn({ user: JSON.stringify({ data: [{ address: "0x11aa220000000000000000000000000000000000", address_label: "Acmecorp" }] }) });
  assert.deepEqual(older, [{ path: "", label: "Acmecorp", short: "0x11aa22" }], "an answer as Nansen sent it, the address beside the label");
});

test("a label becomes the wallet's short address, by the row the claim cites", () => {
  const ls = labelsIn(INPUT);
  assert.equal(redactText("High Stakes bought.", ls, { rows: new Set([row("BBB", 0)]) }), "0x55cc66… bought.");
  assert.equal(redactText("High Stakes bought.", ls), "0x33bb44…, 0x55cc66… bought.", "no row cited: every wallet of that name");
  assert.equal(redactText('"some_trader" on Forum sold.', ls), "5Tq8wXyZ… sold.");
  assert.equal(redactText("a wallet labeled Smart Trader also bought", ls), "a wallet 0x99ee00… also bought");
  assert.equal(redactText("smart trader flow is 0; the Smart Trader net flow too", ls), "smart trader flow is 0; the Smart Trader net flow too", "flow-intelligence's groups are not a wallet's label");
  assert.equal(redactText("before the take profit", ls), "before the take profit", "a wallet named with an ordinary word");
  assert.equal(redactText("Unknown Name [0x12ab34] bought", []), "0x12ab34… bought", "a label this run's data no longer has");
  const others: RunLabel[] = [{ path: "", label: "Acmecorp: Vault [0x11aa22]", short: "0x11aa22" }, { path: "", label: "Acmecorp Market Making [0xffffff]", short: "0xffffff" }];
  assert.equal(redactText("Acmecorp bought", [], { others }), `${REMOVED} bought`, "a name known only from other runs, with several wallets: no guess");
});

test("a leaderboard label said in words, with or without \"top\"", () => {
  const ls = labelsIn(INPUT);
  const o = { rows: new Set([row("BBB", 1)]), symbols: new Set(["AAA", "BBB"]) };
  for (const [said, shown] of [
    ["led by a BBB leaderboard wallet with net 5 USD", "led by 9Yk3mZqT… with net 5 USD"],
    ["a wallet on the BBB leaderboard bought", "a wallet 9Yk3mZqT… bought"],
    ["a top-100 BBB leaderboard trader bought", "9Yk3mZqT… bought"],
    ["an AAA leaderboard wallet bought", `${REMOVED} bought`],
    ["not Smart Money leaderboard traders", "not Smart Money leaderboard traders"],
    ["Several leaderboard wallets bought AAA, e.g. one leaderboard wallet net 5 USD", "Several wallets bought AAA, e.g. one wallet net 5 USD"],
    ["Leaderboard traders bought; two wallets on the leaderboard sold", "traders bought; two wallets sold"],
    ["a PnL leaderboard trader bought", "a PnL leaderboard trader bought"],
  ])
    assert.equal(redactText(said, ls, o), shown);
});

test("the public copy: claims, reason, cited values, check and notes without labels, tracked trades left out, the stored record as it was", () => {
  const r = run();
  const before = JSON.stringify(r);
  const p = publicRun(r, labelsIn(INPUT));
  assert.equal(JSON.stringify(r), before, "the record is not changed");
  assert.doesNotMatch(JSON.stringify(p), LEAK);
  const d = p.decision as unknown as { reason: string; claims: Array<{ claim: string; citations: Array<{ value: string }> }>; citations: Array<{ cited: string; stored: string }>; llm: { output?: string; costUsd: number } };
  assert.equal(d.claims[0].claim, "AAA's largest net buyer is 0x11aa22… with 1200 USD, and 0x33bb44… added 900 USD without selling.");
  assert.equal(d.claims[1].claim, "A wallet 9Yk3mZqT… bought, as did 0x55cc66…; the take profit is 20, and smart trader net flow is 0.");
  assert.equal(d.reason, d.claims.map((c) => c.claim).join(" "));
  assert.equal(d.claims[0].citations[0].value, "0x11aa22…");
  assert.equal(d.claims[0].citations[1].value, "900", "figures are kept");
  assert.equal(d.citations[0].stored, "0x11aa22…");
  assert.equal(d.llm.costUsd, 0.01);
});

test("the decision pages, the feeds and the track record show no label, and credit Nansen beside its data", async () => {
  resetLabelsForTest();
  await state.setString(`trading:llm:${run().id}`, JSON.stringify({ input: INPUT }));
  const selects = await publicRuns([run()]);
  const log = buildLog({ selects, exits: [], morpho: [] });
  const page = dayPage("2026-12-30", log, ["2026-12-30"]);
  const perf = buildPerformance({ selects, exits: [], positions: [], since: "2026-12-29T00:00:00.000Z", caps: { buyMaxUsd: 50, heldMaxUsd: 100, maxTokens: 4 }, morpho: null } as unknown as Parameters<typeof buildPerformance>[0]);
  for (const [name, out] of Object.entries({ page, json: JSON.stringify(jsonFeed(log)), rss: rssFeed(log), perf: JSON.stringify(perf) })) {
    assert.match(out, /0x11aa22…/, name);
    assert.doesNotMatch(out, LEAK, name);
    if (name !== "perf") assert.match(out, /Powered by Nansen API/, name);
  }
  assert.match(page, /href="https:\/\/www\.nansen\.ai\/"/);
  // Kept apart from the 30-day record, so the pages stay clean once it is gone.
  assert.equal(((await state.hashGetAll<RunLabel[]>("trading:nansen:labels"))[run().id] ?? []).length, 7);
});
