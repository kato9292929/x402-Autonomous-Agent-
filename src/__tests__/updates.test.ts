/** 2026-12-30: the update articles, the banner and what the server serves for them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { articlePage, articles, inline, LATEST_MARK, latestCards, listPage, markdown, parseArticle } from "../updates";
import { isSiteAsset } from "../site-assets";

const site = path.join(process.cwd(), "site");

test("Markdown: tables, lists, code, links and emphasis; HTML in the text is shown, not run", () => {
  assert.equal(inline("**a** and *b* `x*y*` [c](https://e.com/a_b*c*)"), '<strong>a</strong> and <em>b</em> <code>x*y*</code> <a href="https://e.com/a_b*c*" target="_blank" rel="noopener">c</a>');
  assert.equal(inline("[d](https://aa.x402jp.com/decisions)"), '<a href="/decisions">d</a>', "a link to this site stays on the page's host");
  assert.equal(inline("<script>x</script> [e](javascript:alert)"), '&lt;script&gt;x&lt;/script&gt; <a href="#">e</a>');
  assert.match(markdown("| A | |\n|---|---|\n| b | $1 |"), /<table><thead><tr><th scope="col">A<\/th><td><\/td><\/tr><\/thead><tbody><tr><th scope="row">b<\/th><td>\$1<\/td><\/tr><\/tbody><\/table>/);
  assert.equal(markdown("- a\n- b\n\n```\n# <c>\n```\n\n---"), '<ul><li>a</li><li>b</li></ul>\n<pre tabindex="0"><code># &lt;c&gt;</code></pre>\n<hr>');
});

test("one more file is one more article, newest first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "updates-"));
  fs.writeFileSync(path.join(dir, "2027-01-02.md"), "# Second\n\n*January 2, 2027 · x402 Inc.*\n\nIt costs $0.05 now. More text.\n");
  fs.writeFileSync(path.join(dir, "2026-12-30.md"), "# First\n\nHello there.\n");
  fs.writeFileSync(path.join(dir, "2026-12-30-og.jpg"), "");
  const list = articles(dir);
  assert.deepEqual(list.map((a) => [a.slug, a.title, a.lead, a.image]), [["2027-01-02", "Second", "It costs $0.05 now.", null], ["2026-12-30", "First", "Hello there.", "/updates/2026-12-30-og.jpg"]]);
  const page = listPage(list);
  assert.ok(page.indexOf("/updates/2027-01-02") < page.indexOf("/updates/2026-12-30"));
  assert.match(page, /January 2, 2027/);
  fs.rmSync(dir, { recursive: true });
});

test("the article of 2026-12-30: its text, its head and its pictures", () => {
  const a = articles().find((x) => x.slug === "2026-12-30")!;
  const html = articlePage(a);
  assert.equal((html.match(/<h1/g) ?? []).length, 1);
  assert.match(html, /<title>x402 Autonomous Agent α: 48 Checked Decisions, 18 Paid Data Operators and a New Exit Rule<\/title>/);
  for (const p of ["og:title", "og:description", "og:image"]) assert.match(html, new RegExp(`property="${p}" content="[^"]+"`));
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /Powered by <a href="https:\/\/www\.nansen\.ai\/"[^>]*>Nansen<\/a> API/);
  assert.match(html, /<a href="https:\/\/www\.coingecko\.com\/en\/api"/);
  assert.doesNotMatch(html, /<script|\u0001|\*\*|\]\(/);
  assert.equal(parseArticle("x", "# T\n\nOne.").date, "");
});

test("the top page: the newest articles as cards, three at most, between the figures and Trading", () => {
  const index = fs.readFileSync(path.join(site, "index.html"), "utf8");
  assert.equal(index.split(LATEST_MARK).length, 2, "one place for the cards");
  assert.ok(index.indexOf('class="kpis"') < index.indexOf(LATEST_MARK) && index.indexOf(LATEST_MARK) < index.indexOf('id="trading"'));
  const one = latestCards(articles().filter((a) => a.slug === "2026-12-30"));
  assert.match(one, /href="\/updates\/2026-12-30"/);
  assert.match(one, />Latest update</);
  assert.match(one, /alt="A phone showing the services/);
  const pictures = articles().flatMap((a) => [a.banner, a.image]).filter((p): p is string => !!p);
  assert.ok(pictures.length >= 2);
  for (const p of pictures) {
    assert.ok(isSiteAsset(p), p);
    assert.ok(fs.existsSync(path.join(site, p)), p);
  }
  const many = ["2027-01-04", "2027-01-03", "2027-01-02", "2027-01-01"].map((d) => parseArticle(d, `# T ${d}\n\nOne.`));
  const html = latestCards(many);
  assert.deepEqual([...html.matchAll(/href="\/updates\/(\d[^"]+)"/g)].map((m) => m[1]), ["2027-01-04", "2027-01-03", "2027-01-02"]);
  assert.match(html, />Latest updates</);
  assert.doesNotMatch(html, /<img/, "no picture: the date and the title alone");
  assert.equal(latestCards([]), "");
  for (const bad of ["/updates/2026-12-30.md", "/updates/../server.ts", "/updates/a/b.webp"]) assert.equal(isSiteAsset(bad), false, bad);
});
