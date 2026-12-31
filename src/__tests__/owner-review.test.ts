/** 2026-12-31: the parts of a pull request the owner has to look at. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = process.cwd();
type Found = Array<{ what: string; files: string[] }>;
// eslint-disable-next-line @typescript-eslint/no-require-imports
type Npm = { pkg: string; lock: string };
const { review, changedPackages, rulesFile } = require(path.join(ROOT, "scripts", "owner-review.js")) as { changedPackages: (a: Npm, b: Npm, want: string[]) => string[]; review: (files: string[], diff: string, rules: unknown, npm?: { before: Npm; after: Npm }) => Found; rulesFile: () => string };
const rules = JSON.parse(fs.readFileSync(rulesFile(), "utf8")) as Record<string, { files: string[]; packages?: string[] }>;

/** A repository with `before`, then `after` (null deletes); what the check finds between the two. */
function found(before: Record<string, string>, after: Record<string, string | null>): Record<string, string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
  const write = (o: Record<string, string | null>) => {
    for (const [f, s] of Object.entries(o)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      if (s === null) fs.rmSync(path.join(dir, f));
      else fs.writeFileSync(path.join(dir, f), s);
    }
    git("add", "-A");
    git("commit", "-qm", "x");
  };
  git("init", "-q");
  write(before);
  write(after);
  const diff = (...a: string[]) => git("diff", "--no-renames", ...a, "HEAD~1...HEAD");
  const r = review(diff("--name-only", "-z").split("\0").filter(Boolean), diff("-U0"), rules);
  fs.rmSync(dir, { recursive: true, force: true });
  return Object.fromEntries(r.map((x) => [x.what, x.files]));
}

test("every file on the list exists", () => {
  for (const [what, r] of Object.entries(rules)) if (!what.startsWith("_")) for (const f of r.files) assert.ok(fs.existsSync(path.join(ROOT, f)), `${what}: ${f}`);
  assert.deepEqual(Object.keys(rules).filter((k) => !k.startsWith("_")), ["上限・予備・売却ルール", "購入の順番待ち", "送金", "決済・署名・売買の部品", "決済先の一覧", "Bearerの確認", "CIの設定"]);
});

test("a page or a paper strategy needs nobody; a cap, a payee, a workflow do", () => {
  assert.deepEqual(found({ "site/index.html": "a\n", "src/trading/paper/config.ts": "x\n" }, { "config/paper-strategies.json": "stopLossPct\n", "site/index.html": "b\n", "src/trading/paper/config.ts": "stopLossPct: 5\n", "docs/a.md": "Bearer\n", "src/__tests__/a.test.ts": "exitRule\n" }), {});
  assert.deepEqual(found({ "config/trusted-sellers.json": "{}\n" }, { "config/trusted-sellers.json": "{ }\n", ".github/workflows/new.yml": "on: push\n" }), { 決済先の一覧: ["config/trusted-sellers.json"], CIの設定: [".github/workflows/new.yml"] });
  assert.deepEqual(found({ "package.json": '{\n  "test": "a",\n  "x": 1\n}\n' }, { "package.json": '{\n  "test": "a",\n  "x": 2\n}\n' }), {});
  assert.deepEqual(found({ "package.json": '{\n  "test": "a"\n}\n' }, { "package.json": '{\n  "test": "true"\n}\n' }), { CIの設定: ["package.json"] });
});

test("a moved file and moved code are seen; so is a removed token check", () => {
  assert.deepEqual(found({ "src/trading/swap.ts": "a\nb\nc\n" }, { "src/trading/swap.ts": null, "src/other/moved.ts": "a\nb\nc\n" }), { 送金: ["src/trading/swap.ts"] });
  assert.deepEqual(found({ "src/other/moved.ts": "a\n" }, { "src/other/moved.ts": "a\nexport function exitRule() {}\n" }), { "上限・予備・売却ルール": ["src/other/moved.ts"] });
  assert.deepEqual(found({ "src/server.ts": "a\nif (!tradingAuthorized(req)) return;\nb\n" }, { "src/server.ts": "a\nb\n" }), { Bearerの確認: ["src/server.ts"] });
  assert.deepEqual(found({ "src/server.ts": "a\nif (!tradingAuthorized(req)) return;\nb\n" }, { "src/server.ts": "a\nif (!tradingAuthorized(req)) return;\nc\n" }), {});
});

test("the packages that pay, sign and trade, and all they bring in, from either npm file", () => {
  const want = rules["決済・署名・売買の部品"].packages!;
  type P = { version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
  const npm = (deps: Record<string, string>, lock: Record<string, P>, overrides?: object): Npm => ({ pkg: JSON.stringify({ dependencies: deps, overrides }), lock: JSON.stringify({ packages: { "": {}, ...Object.fromEntries(Object.entries(lock).map(([k, v]) => [`node_modules/${k}`, v])) } }) });
  const deps = { "@circle-fin/w": "^1.0.0", qrcode: "1.0.0" };
  const lock: Record<string, P> = { "@circle-fin/w": { version: "1.0.0", dependencies: { axios: "^1.0.0" } }, axios: { version: "1.0.0", dependencies: { "follow-redirects": "1" } }, "follow-redirects": { version: "1.0.0" }, qrcode: { version: "1.0.0", dependencies: { pngjs: "1" } }, pngjs: { version: "1.0.0" } };
  const base = npm(deps, lock);
  const v = (n: string, version: string) => ({ ...lock, [n]: { ...lock[n], version } });
  assert.deepEqual(changedPackages(base, base, want), []);
  assert.deepEqual(changedPackages(base, npm(deps, v("pngjs", "1.0.1")), want), [], "a picture library");
  assert.deepEqual(changedPackages(base, npm(deps, v("follow-redirects", "1.0.1")), want), ["follow-redirects"], "two steps below Circle, in the lock file only");
  assert.deepEqual(changedPackages(base, npm({ ...deps, "@circle-fin/w": "^2.0.0" }, lock), want), ["@circle-fin/w"], "package.json only");
  assert.deepEqual(changedPackages(base, npm(deps, { ...lock, "axios/node_modules/follow-redirects": { version: "9.0.0" } }), want), ["follow-redirects"], "a second copy");
  assert.deepEqual(changedPackages(base, npm(deps, lock, { axios: "0.1.0" }), want), ["overrides"]);
  assert.deepEqual(changedPackages(base, { ...base, lock: "" }, want).includes("package-lock.json"), true, "the lock file removed");
  assert.deepEqual(review([], "", rules, { before: base, after: npm(deps, v("axios", "1.0.1")) }), [{ what: "決済・署名・売買の部品", files: ["axios"] }]);
});
