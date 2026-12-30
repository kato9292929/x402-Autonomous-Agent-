/**
 * The update articles (aa.x402jp.com/updates, 2026-12-30). An article is one
 * Markdown file in site/updates: its name is its address (2026-12-30.md →
 * /updates/2026-12-30), so a new article is one new file. The title is its
 * "# " line, the date its name's (or the "*December 30, 2026 · …*" line under
 * the title), the list's sentence the first of its first paragraph. Pictures,
 * when there are any: <name>-banner.webp (2000 × 857) on the top page's card,
 * <name>-og.jpg on social cards.
 *
 * Rendered on the server: the text reads without JavaScript.
 */
import * as fs from "fs";
import * as path from "path";

const SITE = "https://aa.x402jp.com";
const DIR = path.join(process.cwd(), "site", "updates");

export interface Article {
  slug: string;
  /** YYYY-MM-DD. */
  date: string;
  title: string;
  /** The line under the title, when the file has one. */
  byline: string | null;
  /** The first sentence of the first paragraph. */
  lead: string;
  html: string;
  /** For social cards. */
  image: string | null;
  /** On the top page's card. */
  banner?: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const safeUrl = (u: string) => (/^(https?:\/\/|mailto:|\/(?!\/)|#)/.test(u) ? u : "#");
/** A link to this site stays on the page's own host. */
const local = (u: string) => (u.startsWith(`${SITE}/`) ? u.slice(SITE.length) : u);

/** Inline Markdown: code, links, bold, italic. */
export function inline(text: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\u0001${kept.push(html) - 1}\u0002`;
  let t = text.replace(/`([^`]+)`/g, (_, c: string) => keep(`<code>${esc(c)}</code>`));
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => {
    const u = local(safeUrl(url));
    return keep(`<a href="${esc(u)}"${/^https?:/.test(u) ? ' target="_blank" rel="noopener"' : ""}>${inline(label)}</a>`);
  });
  t = esc(t).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\*(\S(?:.*?\S)?)\*/g, "<em>$1</em>");
  for (let i = 0; i < 3 && t.includes("\u0001"); i++) t = t.replace(/\u0001(\d+)\u0002/g, (_, n: string) => kept[Number(n)]);
  return t;
}

const plain = (md: string) => md.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "");
const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const idOf = (s: string) => plain(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The Markdown the articles use: headings, paragraphs, lists, tables, fenced code, quotes and rules. */
export function markdown(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const starts = /^(#{1,6} |```|---+\s*$|\||> |[-*] |\d+\. )/;
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    if (!l.trim()) {
      i++;
    } else if (l.startsWith("```")) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) code.push(lines[i]);
      i++;
      out.push(`<pre tabindex="0"><code>${esc(code.join("\n"))}</code></pre>`);
    } else if (/^---+\s*$/.test(l)) {
      out.push("<hr>");
      i++;
    } else if (/^#{1,6} /.test(l)) {
      const n = l.match(/^#+/)![0].length;
      const text = l.slice(n + 1).trim();
      out.push(`<h${n} id="${idOf(text)}">${inline(text)}</h${n}>`);
      i++;
    } else if (l.startsWith("|") && /^\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? "")) {
      const head = cells(l);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].startsWith("|"); i++) rows.push(cells(lines[i]));
      out.push(`<div class="art__table" tabindex="0" role="region" aria-label="${esc(plain(head[0]) || "Table")}"><table><thead><tr>${head.map((c) => (c ? `<th scope="col">${inline(c)}</th>` : "<td></td>")).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, k) => (k === 0 ? `<th scope="row">${inline(c)}</th>` : `<td>${inline(c)}</td>`)).join("")}</tr>`).join("")}</tbody></table></div>`);
    } else if (/^([-*]|\d+\.) /.test(l)) {
      const ordered = /^\d/.test(l);
      const items: string[] = [];
      for (; i < lines.length && /^([-*]|\d+\.) /.test(lines[i]); i++) items.push(lines[i].replace(/^([-*]|\d+\.) /, ""));
      out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
    } else if (l.startsWith("> ")) {
      const q: string[] = [];
      for (; i < lines.length && lines[i].startsWith("> "); i++) q.push(lines[i].slice(2));
      out.push(`<blockquote><p>${inline(q.join(" "))}</p></blockquote>`);
    } else {
      const p = [l];
      for (i++; i < lines.length && lines[i].trim() && !starts.test(lines[i]); i++) p.push(lines[i]);
      out.push(`<p>${inline(p.join(" "))}</p>`);
    }
  }
  return out.join("\n");
}

/** Pure: a file's text → its article. */
export function parseArticle(slug: string, md: string, image: string | null = null): Article {
  const title = plain(md.match(/^# (.+)$/m)?.[1] ?? slug).trim();
  let body = md.replace(/^# .+\n?/m, "").trimStart();
  const by = body.match(/^\*([^*\n]+)\*\s*\n/);
  if (by) body = body.slice(by[0].length).trimStart();
  const first = plain(body.split(/\n\s*\n/).find((p) => /^[\p{L}\p{N}*_["“]/u.test(p) && !/^\* /.test(p)) ?? "").replace(/\s+/g, " ").trim();
  const lead = first.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? first;
  const date = slug.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? (by && !Number.isNaN(Date.parse(by[1].split("·")[0])) ? new Date(`${by[1].split("·")[0].trim()} UTC`).toISOString().slice(0, 10) : "");
  return { slug, date, title, byline: by ? by[1].trim() : null, lead, html: markdown(body), image };
}

let cache: Article[] | null = null;
/** Every article, newest first (the files ship with the build: read once). */
export function articles(dir = DIR): Article[] {
  if (cache && dir === DIR) return cache;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* no folder: no articles */
  }
  const list = names
    .filter((n) => /^[a-z0-9][a-z0-9-]*\.md$/.test(n))
    .map((n) => {
      const slug = n.slice(0, -3);
      const picture = (file: string) => (names.includes(file) ? `/updates/${file}` : null);
      return { ...parseArticle(slug, fs.readFileSync(path.join(dir, n), "utf8"), picture(`${slug}-og.jpg`)), banner: picture(`${slug}-banner.webp`) };
    })
    .sort((a, b) => (a.date === b.date ? (a.slug < b.slug ? 1 : -1) : a.date < b.date ? 1 : -1));
  if (dir === DIR) cache = list;
  return list;
}

const dateText = (d: string) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" }) : "");

function shell(o: { title: string; description: string; url: string; image: string | null; type: string; date?: string; body: string }): string {
  const image = o.image ? `${SITE}${o.image}` : null;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}" />
<link rel="canonical" href="${SITE}${o.url}" />
<meta property="og:type" content="${o.type}" />
<meta property="og:site_name" content="x402 Autonomous Agent" />
<meta property="og:url" content="${SITE}${o.url}" />
<meta property="og:title" content="${esc(o.title)}" />
<meta property="og:description" content="${esc(o.description)}" />
${image ? `<meta property="og:image" content="${image}" />\n<meta name="twitter:image" content="${image}" />\n` : ""}${o.date ? `<meta property="article:published_time" content="${o.date}" />\n` : ""}<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}" />
<meta name="twitter:title" content="${esc(o.title)}" />
<meta name="twitter:description" content="${esc(o.description)}" />
<meta name="theme-color" content="#0e0f12" />
<link rel="icon" href="/favicon.ico" sizes="48x48" />
<link rel="icon" type="image/png" href="/favicon-32.png" sizes="32x32" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" />
<link rel="stylesheet" href="/styles.css" />
</head>
<body class="art-page">
<div class="crt" aria-hidden="true"></div>
<header class="nav is-solid">
  <a class="nav__brand" href="/" aria-label="x402 Autonomous Agent">
    <span class="brand__x holo-sm" aria-hidden="true">x402</span>
    <span class="brand__stack" aria-hidden="true"><span>Autonomous</span><span>Agent</span></span>
  </a>
  <nav class="nav__links" aria-label="Site">
    <a href="/#trading">Trading</a>
    <a class="nav__wide" href="/#paid">Paid APIs</a>
    <a href="/decisions">Decisions</a>
    <a class="is-active" href="/updates">Updates</a>
  </nav>
</header>
<main class="art">
${o.body}
</main>
<footer class="foot">
  <div class="wrap foot__inner">
    <span class="foot__brand">x402 Autonomous Agent · <a href="https://x402jp.com" target="_blank" rel="noopener">x402 Inc.</a></span>
    <nav class="foot__links">
      <a href="/updates">Updates</a>
      <a href="https://agentpay.x402jp.com" target="_blank" rel="noopener">AgentPay402</a>
      <a href="https://probe.x402jp.com" target="_blank" rel="noopener">Seller Probe</a>
      <a href="mailto:hello@x402jp.com">hello@x402jp.com</a>
    </nav>
  </div>
</footer>
</body>
</html>`;
}

export function articlePage(a: Article): string {
  return shell({
    title: a.title,
    description: a.lead,
    url: `/updates/${a.slug}`,
    image: a.image,
    type: "article",
    date: a.date,
    body: `<article class="art__body">
<p class="eyebrow"><a href="/updates">UPDATES</a></p>
<h1 class="art__title">${esc(a.title)}</h1>
<p class="art__by"><time datetime="${a.date}">${esc(a.byline ?? dateText(a.date))}</time></p>
${a.html}
</article>`,
  });
}

export function listPage(list: Article[]): string {
  return shell({
    title: "Updates | x402 Autonomous Agent",
    description: "What x402 Autonomous Agent runs today, what changed, and what comes next.",
    url: "/updates",
    image: list[0]?.image ?? null,
    type: "website",
    body: `<div class="art__body">
<h1 class="art__title">Updates</h1>
<ul class="art__list">${list.map((a) => `<li><time datetime="${a.date}">${esc(dateText(a.date))}</time><h2><a href="/updates/${a.slug}">${esc(a.title)}</a></h2><p>${esc(a.lead)}</p></li>`).join("")}</ul>
</div>`,
  });
}

/** What a card's picture shows; without a line here the title beside it is its only text. */
const BANNER_ALT: Record<string, string> = {
  "2026-12-30": "A phone showing the services x402 Autonomous Agent uses, connected to three steps: buy data, Claude decides, code checks and executes. Read the update.",
};
export const LATEST_MARK = "<!-- latest-updates: the newest articles as cards, filled in by the server (src/updates.ts) -->";

/** The top page's section: the three newest articles side by side. */
export function latestCards(list: Article[], n = 3): string {
  if (!list.length) return "";
  const cards = list
    .slice(0, n)
    .map((a) => `<li><a class="upd__card" href="/updates/${a.slug}">${a.banner ? `<img src="${a.banner}" width="2000" height="857" decoding="async" loading="lazy" alt="${esc(BANNER_ALT[a.slug] ?? "")}" />` : ""}<span class="upd__text"><time datetime="${a.date}">${esc(dateText(a.date))}</time><span class="upd__name">${esc(a.title)}</span></span></a></li>`)
    .join("");
  return `<section class="upd" aria-labelledby="upd-title">
      <div class="wrap">
        <div class="upd__head"><h2 class="upd__title" id="upd-title">Latest update${list.length > 1 ? "s" : ""}</h2><a class="upd__all" href="/updates">All updates →</a></div>
        <ul class="upd__row">${cards}</ul>
      </div>
    </section>`;
}
