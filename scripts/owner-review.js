/**
 * Which parts of a pull request the owner has to look at (.github/owner-review.json).
 *   node scripts/owner-review.js <base> <head>
 * Prints the matches and, in GitHub Actions, a summary, a warning and needed=true|false.
 * git is asked with --no-renames, so a moved file counts as deleted there and added here.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const LABEL = "本人の確認が必要";
const rulesFile = () => path.join(__dirname, "..", ".github", "owner-review.json");
const isSource = (f) => /^(src|scripts|config)\//.test(f) && !/^(src\/(__tests__|trading\/paper)\/|config\/paper-strategies\.json$)/.test(f);

/** Changed lines per file, from `git diff -U0 --no-renames`. */
function changedLines(diff) {
  const out = new Map();
  let file = null;
  let head = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      head = true;
      file = null;
    } else if (head && (l.startsWith("--- ") || l.startsWith("+++ "))) {
      const f = l.slice(4).replace(/\t$/, "");
      if (f !== "/dev/null") file = f.replace(/^[ab]\//, "");
      if (file && !out.has(file)) out.set(file, []);
    } else if (l.startsWith("@@")) head = false;
    else if (!head && file && /^[-+]/.test(l)) out.get(file).push(l.slice(1));
  }
  return out;
}

const json = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
/** node_modules/a/node_modules/@b/c → @b/c */
const nameOf = (at) => at.split("node_modules/").pop();

/**
 * The packages matching `want`, and all they bring in, whose version, source or range differs.
 * `before` and `after` are { pkg, lock }: the texts of package.json and package-lock.json.
 */
function changedPackages(before, after, want) {
  const root = (n) => want.some((w) => (w.endsWith("*") ? n.startsWith(w.slice(0, -1)) : n === w));
  const locks = [before, after].map((x) => json(x.lock)?.packages ?? {});
  const pkgs = [before, after].map((x) => json(x.pkg) ?? {});
  const needs = new Map();
  const add = (n, o) => needs.set(n, [...(needs.get(n) ?? []), ...Object.keys(o ?? {})]);
  for (const l of locks) for (const [at, p] of Object.entries(l)) if (at) for (const k of ["dependencies", "optionalDependencies", "peerDependencies"]) add(nameOf(at), p[k]);
  const used = new Set([...needs.keys(), ...pkgs.flatMap((p) => Object.keys({ ...p.dependencies, ...p.devDependencies }))].filter(root));
  for (const n of used) for (const d of needs.get(n) ?? []) used.add(d);
  const out = new Set();
  const [a, b] = locks;
  const id = (p) => p && [p.version, p.resolved, p.integrity].join(" ");
  for (const at of new Set([...Object.keys(a), ...Object.keys(b)])) if (at && used.has(nameOf(at)) && id(a[at]) !== id(b[at])) out.add(nameOf(at));
  for (const k of ["dependencies", "devDependencies", "optionalDependencies"]) for (const n of used) if (pkgs[0][k]?.[n] !== pkgs[1][k]?.[n]) out.add(n);
  // An override can reach any of them; a lock file that cannot be read says nothing about them.
  if (JSON.stringify(pkgs[0].overrides) !== JSON.stringify(pkgs[1].overrides)) out.add("overrides");
  if (before.lock && !json(after.lock)?.packages) out.add("package-lock.json");
  return [...out].sort();
}

/** [{ what, files }] for the changed files and lines, and the packages between `npm.before` and `npm.after`. */
function review(files, diff, rules, npm) {
  const lines = changedLines(diff);
  const out = [];
  for (const [what, r] of Object.entries(rules)) {
    if (what.startsWith("_")) continue;
    const hit = new Set(files.filter((f) => r.files.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p))));
    const re = r.lines ? new RegExp(r.lines) : null;
    for (const [f, ls] of lines) {
      if (re && isSource(f) && ls.some((l) => re.test(l))) hit.add(f);
      if (r.packageScripts && f === "package.json" && ls.some((l) => /^\s*"(pre|post)?(test|build|start|install|prepare)"\s*:/.test(l))) hit.add(f);
    }
    if (r.packages && npm) for (const p of changedPackages(npm.before, npm.after, r.packages)) hit.add(p);
    if (hit.size) out.push({ what, files: [...hit].sort() });
  }
  return out;
}

function main(base, head) {
  const git = (...a) => execFileSync("git", ["-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff", ...a, `${base}...${head}`], { encoding: "utf8", maxBuffer: 1 << 28 });
  const from = execFileSync("git", ["merge-base", base, head], { encoding: "utf8" }).trim();
  const show = (at, f) => {
    try {
      return execFileSync("git", ["show", `${at}:${f}`], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "";
    }
  };
  const npmAt = (at) => ({ pkg: show(at, "package.json"), lock: show(at, "package-lock.json") });
  const found = review(git("--name-only", "-z").split("\0").filter(Boolean), git("-U0"), JSON.parse(fs.readFileSync(rulesFile(), "utf8")), { before: npmAt(from), after: npmAt(head) });
  const text = found.length ? `## ${LABEL}\n\n${found.map((x) => `- **${x.what}**: ${x.files.map((f) => `\`${f}\``).join(", ")}`).join("\n")}\n` : "本人の確認が必要な部分の変更はありません。\n";
  console.log(text);
  const say = (env, s) => process.env[env] && fs.appendFileSync(process.env[env], s);
  say("GITHUB_STEP_SUMMARY", text);
  say("GITHUB_OUTPUT", `needed=${found.length > 0}\n`);
  if (found.length && process.env.GITHUB_ACTIONS) console.log(`::warning title=${LABEL}::${found.map((x) => x.what).join("、")}`);
}

module.exports = { review, changedLines, changedPackages, rulesFile };
if (require.main === module) main(process.argv[2], process.argv[3]);
