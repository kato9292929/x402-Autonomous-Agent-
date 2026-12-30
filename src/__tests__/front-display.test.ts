/** 2026-12-28: the page's Base wallet, one operator per host. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { baseWallets } from "../store/base-wallets";
import * as fs from "node:fs";
import * as path from "node:path";
import { oneOperatorPerHost } from "../paid-apis";
import { isSiteAsset } from "../site-assets";

const BASE = "0xae7c34b72d0f49605ee2448c5f0d0ecfb4fcfec8";
const SOL = "7PVToVBASYgo7c7BfqdditPgud1xnDrSpCgCBaQyL6tY";

test("Base's wallet comes from a Base select, never from a Solana one", () => {
  const selects = [
    { chain: "solana", wallets: { x402: SOL, swap: SOL } },
    { chain: "base", wallets: { x402: BASE, swap: BASE } },
  ];
  assert.deepEqual(baseWallets(selects, []), { x402: BASE, swap: BASE });
  assert.deepEqual(baseWallets([{ wallets: { x402: BASE, swap: BASE } }], []), { x402: BASE, swap: BASE }, "an older select has no chain: Base");
  assert.deepEqual(baseWallets([selects[0]], [{ wallets: { x402: BASE, swap: BASE } }]), { x402: BASE, swap: BASE }, "V1's runs next");
  const was = process.env.CIRCLE_EVM_WALLET_ADDRESS;
  delete process.env.CIRCLE_EVM_WALLET_ADDRESS;
  try {
    assert.equal(baseWallets([selects[0]], []), null, "a Solana address is never shown as Base's");
  } finally {
    if (was !== undefined) process.env.CIRCLE_EVM_WALLET_ADDRESS = was;
  }
});

test("one operator per host: Nansen's rows found by two routes are one operator", () => {
  const rows = oneOperatorPerHost([
    { operator: "Nansen", host: "api.nansen.ai", path: "/api/v1/profiler/address/current-balance", ours: false },
    { operator: "nansen.ai", host: "api.nansen.ai", path: "/api/v1/tgm/who-bought-sold", ours: false },
    { operator: "Acme Data", host: "data.acme.io", path: "/a", ours: false },
    { operator: "acme.io", host: "data.acme.io", path: "/b", ours: false },
    { operator: "Other", host: "x.example", path: "/", ours: false },
  ]);
  assert.deepEqual(rows.map((r) => r.operator), ["Nansen", "Nansen", "Acme Data", "Acme Data", "Other"]);
  assert.equal(new Set(rows.map((r) => r.operator)).size, 3);
});

test("the server serves every logo the page can ask for, and nothing outside the folder", () => {
  const { logos } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "site", "logos", "index.json"), "utf8")) as { logos: Record<string, string> };
  assert.ok(isSiteAsset("/logos/index.json"));
  for (const f of Object.values(logos)) {
    assert.ok(isSiteAsset(`/${f}`), f);
    assert.ok(fs.existsSync(path.join(process.cwd(), "site", f)), f);
  }
  const hero = ["index.html", "styles.css"].flatMap((f) => [...fs.readFileSync(path.join(process.cwd(), "site", f), "utf8").matchAll(/\/hero\/[a-z0-9-]+\.(?:webp|png)/g)].map((m) => m[0]));
  assert.ok(hero.length >= 4);
  for (const f of hero) assert.ok(isSiteAsset(f) && fs.existsSync(path.join(process.cwd(), "site", f)), f);
  for (const bad of ["/logos/../../package.json", "/logos/a/b.png", "/logos/", "/logos/.env", "/package.json"]) assert.equal(isSiteAsset(bad), false, bad);
});
