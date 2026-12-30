/** Paid APIs, hero figures, the live record panels, menu and endpoints overlay. */
import { L, tr, LOCALE, LANG, setLang, applyStatic, MXE_FN_EN, STAGE_EN, VERDICT_EN } from './i18n.js';

applyStatic();
document.getElementById('lang-toggle')?.addEventListener('click', () => setLang(LANG === 'ja' ? 'en' : 'ja'));

/* ── Endpoint catalog ──────────────────────────────────────────────────────
   Hosts are the x402jp.com custom domains. Prices and descriptions match the
   published catalog on x402jp.com/products.html. `daily` marks the endpoints
   this agent calls on its 06:00 JST schedule; `stopped` the ones it no longer
   buys (empty answers every day; config.ts `disabled`). */
const GROUPS = [
  {
    name: 'Japan Inflation Nowcall',
    host: 'jin.x402jp.com',
    note: L('決済は Solana USDC（x402 v2）。discovery は /.well-known/x402.json。', 'Settled in Solana USDC (x402 v2). Discovery: /.well-known/x402.json.'),
    eps: [
      { method: 'GET', path: '/api/jin/latest', free: true, daily: true, desc: L('最新観測日の指数（excl_promo / incl_promo・matched・base_date・coverage・passthrough_gap）。', 'Index for the latest observed day (excl_promo / incl_promo, matched, base_date, coverage, passthrough_gap).') },
      { method: 'GET', path: '/api/jin/series', price: '$0.01', desc: L('指数の時系列（from / to は任意）。', 'Index time series (from / to optional).') },
      { method: 'GET', path: '/api/jin/movers', price: '$0.02', daily: true, desc: L('その日動いた品目（特売タグ付き。date は任意）。', 'Items that moved that day, with promotion tags (date optional).') },
    ],
  },
  {
    name: 'Onchain Stock Data',
    host: 'osd.x402jp.com',
    note: L('決済は Base または Solana USDC（dual）。402が両方のチェーンを提示するので、クライアントがどちらかを選ぶ。discovery は /.well-known/x402.json。', 'Settled in Base or Solana USDC (dual). The 402 offers both chains and the client picks one. Discovery: /.well-known/x402.json.'),
    eps: [
      { method: 'GET', path: '/api/alpha/catalysts/physical-ai', free: true, desc: L('Physical-AI スコアボード（hit-rate・全86条件・記事別、機械可読 JSON）。', 'Physical-AI scoreboard (hit rate, all 86 conditions, per article; machine-readable JSON).') },
      { method: 'GET', path: '/api/alpha/portfolio/current', price: '$0.01', daily: true, desc: L('米ポートフォリオ 現在10銘柄（ticker / weight / thesis）。', 'US portfolio: current 10 holdings (ticker / weight / thesis).') },
      { method: 'GET', path: '/api/alpha/portfolio/scorecard', price: '$0.01', daily: true, desc: L('米 catalyst hit-rate ＋ SPY / QQQ 累積リターン。', 'US catalyst hit rate + cumulative return vs SPY / QQQ.') },
      { method: 'GET', path: '/api/alpha/jp/portfolio/current', price: '$0.01', daily: true, desc: L('日本ポートフォリオ 現在10銘柄。', 'Japan portfolio: current 10 holdings.') },
      { method: 'GET', path: '/api/alpha/jp/scorecard', price: '$0.01', daily: true, desc: L('日本 hit-rate（ベンチ指数なし）。', 'Japan hit rate (no benchmark index).') },
      { method: 'GET', path: '/api/alpha/jp/catalysts', price: '$0.01', daily: true, desc: L('日本 dated catalysts 一覧。', 'Japan dated catalysts.') },
      { method: 'POST', path: '/api/alpha/catalyst/submit', price: '$0.01', desc: L('外部 catalyst 投稿（→ id ＋ score_lookup）。', 'Submit an external catalyst (→ id + score_lookup).') },
      { method: 'GET', path: '/api/alpha/catalyst/:catalyst_id/score', price: '$0.01', desc: L('投稿 catalyst の Claude 判定（pending / hit / partial / miss / na）。', "Claude's verdict on a submitted catalyst (pending / hit / partial / miss / na).") },
    ],
  },
  {
    name: 'Intelligence',
    note: L('決済は Base USDC。', 'Settled in Base USDC.'),
    eps: [
      { method: 'GET', path: 'x402amd.vercel.app/api/macro/dashboard', price: '$0.30', stopped: true, desc: L('APACマクロ。金利・為替・フロー・リスク regime。', 'APAC macro: rates, FX, flows, risk regime.') },
      { method: 'GET', path: 'x402yi.vercel.app/api/yield/scan', price: '$0.20', daily: true, desc: L('DeFiの利回りスキャン。プール別のAPYとスマートマネー残高。', 'DeFi yield scan: APY and smart-money balance per pool.') },
      { method: 'POST', path: 'x402pi.vercel.app/api/portfolio/analyze', price: '$0.30', daily: true, desc: L('ウォレットアドレスを渡すとポートフォリオを分析。', 'Analyzes the portfolio of a wallet address.') },
      { method: 'GET', path: 'x402-jrey.vercel.app/api/realestate/yield?area=tokyo', price: '$0.30', daily: true, desc: L('日本の不動産利回り。エリア指定。', 'Japan real-estate yield, by area.') },
      { method: 'GET', path: 'x402nansenpolymarket.vercel.app/api/divergence/scan', price: '$0.15', stopped: true, desc: L('予測市場とオンチェーンフローの乖離スキャン。', 'Scan of divergence between prediction markets and on-chain flows.') },
      { method: 'GET', path: 'x402-hl.vercel.app/api/hyperliquid/scan', price: '$0.20', desc: L('Hyperliquidの建玉・ファンディングとスマートマネーの偏り。', 'Hyperliquid open interest, funding and smart-money skew.') },
      { method: 'GET', path: 'smartmoneyscreener.vercel.app/api/screener/smart-money', price: '$0.05', stopped: true, desc: L('スマートマネーが買っているトークンのスクリーニング。', 'Screens the tokens smart money is buying.') },
      { method: 'GET', path: 'x402oif.vercel.app/api/feed/apac-daily', price: '$0.10', stopped: true, desc: L('APACの日次オンチェーンサマリー。', 'Daily APAC on-chain summary.') },
      { method: 'GET', path: 'x402oif.vercel.app/api/feed/whale-alert', price: '$0.20', stopped: true, desc: L('大口転送のアラート。', 'Alerts on large transfers.') },
      { method: 'GET', path: 'odo-gamma.vercel.app/funding/nowcast/current', price: '$0.01', daily: true, desc: L('perpのファンディング・ナウキャスト。バスケット別。', 'Perp funding nowcast, by basket.') },
    ],
  },
];

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Stats row of a panel, in the Latest run card's markup. */
function setStats(id, stats) {
  // An optional third item is the stat's definition, shown on hover.
  document.getElementById(id).innerHTML = stats.map(([n, l, def]) =>
    `<div class="stat"${def ? ` title="${esc(def)}"` : ''}><span class="stat__n">${esc(n)}</span><span class="stat__l">${esc(l)}</span></div>`).join('');
}
/* Every date on the page is the JST day (YYYY-MM-DD) and every time YYYY-MM-DD HH:mm JST,
   whatever the browser's locale and time zone. */
const jstIso = (at) => {
  const t = typeof at === 'number' ? at : Date.parse(at);
  return Number.isFinite(t) ? new Date(t + 9 * 3_600_000).toISOString() : null;
};
const jstDay = (at) => { const x = at ? jstIso(at) : null; return x ? x.slice(0, 10) : ''; };
const jstTime = (at) => { const x = at ? jstIso(at) : null; return x ? `${x.slice(0, 10)} ${x.slice(11, 16)} JST` : ''; };
const shortDate = jstDay;

/** Path key used to match a catalog row against a captured sample. */
function pathKey(p) {
  const withoutHost = p.startsWith('/') ? p : '/' + p.split('/').slice(1).join('/');
  return withoutHost.split('?')[0];
}

function renderGroups() {
  const host = document.getElementById('groups');
  if (!host) return;
  host.innerHTML = GROUPS.map((g) => {
    const rows = g.eps.map((ep) => {
      const key = pathKey(ep.path);
      return `
      <div class="ep" data-path="${esc(key)}">
        <div class="ep__top">
          <code class="ep__code"><span class="ep__m">${esc(ep.method)}</span> <span class="ep__p">${esc(ep.path)}</span></code>
          <span class="pill ${ep.free ? 'pill--ok' : 'pill--pay'}">${ep.free ? '200' : '402'}</span>
          <span class="ep__price">${ep.free ? 'free' : esc(ep.price)}</span>
          ${ep.daily ? '<span class="chip-on">daily ✓</span>' : ''}
          ${ep.stopped ? `<span class="chip-stop">${L('購入停止', 'Stopped')}</span>` : ''}
        </div>
        <p class="ep__desc">${esc(ep.desc)}</p>
        <div class="ep__sample" data-sample></div>
      </div>`;
    }).join('');
    return `
      <section class="grp">
        <div class="grp__head">
          <h3 class="grp__name">${esc(g.name)}</h3>
          ${g.host ? `<code class="grp__host">host: ${esc(g.host)}</code>` : ''}
        </div>
        ${rows}
        <p class="grp__note">${esc(g.note)}</p>
      </section>`;
  }).join('');
}
renderGroups();

/* ── Response samples: what the agent actually got back ───────────────────
   Real captured bodies from /api/samples. Rows the agent has never called
   simply say so rather than showing an invented example. */
async function loadSamples() {
  let samples = [];
  try {
    const res = await fetch('/api/samples');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    samples = (await res.json()).samples || [];
  } catch {
    document.querySelectorAll('[data-sample]').forEach((el) => {
      el.innerHTML = '<p class="sample__none">Response data unavailable.</p>';
    });
    return;
  }

  const byPath = new Map(samples.map((s) => [s.path, s]));

  document.querySelectorAll('.ep').forEach((row) => {
    const slot = row.querySelector('[data-sample]');
    if (!slot) return;
    const key = row.getAttribute('data-path');
    let s = byPath.get(key);
    // ":ticker" style rows match whatever concrete path the agent actually used.
    if (!s && key.includes(':')) {
      const prefix = key.slice(0, key.indexOf(':'));
      for (const [p, v] of byPath) if (p.startsWith(prefix)) { s = v; break; }
    }
    if (!s) {
      slot.innerHTML = '<p class="sample__none">Not called by this agent — no captured response.</p>';
      return;
    }

    const when = jstDay(s.at);
    const tx = s.txHash
      ? `<a class="sample__tx" href="${txUrl(s.txHash)}" target="_blank" rel="noopener">${esc(shortTx(s.txHash))}</a>`
      : '';
    const body = s.sample !== undefined
      ? `<pre class="sample__pre">${esc(JSON.stringify(s.sample, null, 2))}</pre>`
        + (s.truncated ? '<p class="sample__note">Trimmed for display — the agent stored the full body.</p>' : '')
      : `<p class="sample__note">Body not captured for this endpoint. Logged excerpt: <code>${esc(s.peek || '—')}</code></p>`;

    slot.innerHTML = `
      <details class="sample">
        <summary class="sample__sum">
          <span>Response data</span>
          <span class="sample__meta">${esc(when)} · ${esc(s.status)}${tx ? ' · ' : ''}${tx}</span>
        </summary>
        ${body}
      </details>`;
  });
}

/* ── Live "latest run" card ─────────────────────────────────────────────── */
const money = (n) => '$' + (Number(n) || 0).toFixed(3);
/** 百万円の表示。null/未取得は「—」(0で埋めない)。 */
const fmtM = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString(LOCALE));
const shortTx = (t) => (t ? t.slice(0, 6) + '…' + t.slice(-4) : '');
const txUrl = (t) => (t && t.startsWith('0x') ? 'https://basescan.org/tx/' + t : 'https://solscan.io/tx/' + t);
/** Path of a called URL, to match a settlement against its captured sample. */
const pathOf = (u) => { try { return new URL(u.indexOf('://') >= 0 ? u : 'https://' + u).pathname; } catch { return u || ''; } };

/** Local YYYY-MM-DD of a run timestamp, used to group one day's modes together. */
const dayKey = (ts) => jstDay(ts);

/* ── Cover Flow ─────────────────────────────────────────────────────────────
   Every record list (.settle) is shown as covers: the one in front faces you,
   the others stand turned to its sides, and what the front one says is written
   out below. No scroll box. The list itself stays in the page, hidden, and is
   what the loaders keep filling; a change to it redraws the covers in place.
   A row's cover comes from its data-art ({k, big, n, tone, d}), else from its
   name and price. */
const INKS = ['#a9cb4c', '#a593ea', '#f2953c', '#dccfb1', '#8fcdb0', '#de8a5c', '#e6bf52', '#cfd3dc'];
const inkOf = (t) => INKS[([...String(t)].reduce((a, c) => Math.imul(a ^ c.charCodeAt(0), 16777619), 116) >>> 9) % INKS.length];
/** "12-29 02:36", for a cover; the text below it has the year and JST. */
const coverTime = (iso) => (iso ? jstTime(iso).slice(5, 16) : '');
const flowUis = new WeakMap();
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

function coverHtml(li) {
  let a = null;
  try { a = li.dataset.art ? JSON.parse(li.dataset.art) : null; } catch { /* fall back to the row */ }
  if (!a) {
    const name = li.querySelector('.settle__name')?.cloneNode(true);
    name?.querySelectorAll('.settle__badge, .settle__idx, .settle__path').forEach((x) => x.remove());
    a = { k: li.querySelector('.settle__badge')?.textContent || '', big: (name?.textContent || '').trim() || '—', n: li.querySelector('.settle__cost')?.textContent || '', d: li.querySelector('.settle__path')?.textContent || '', off: li.classList.contains('settle__row--bad') };
  }
  const size = a.big.length <= 5 ? '' : a.big.length <= 9 ? ' cover__big--m' : ' cover__big--s';
  return `<div class="cover${a.off ? ' cover--off' : ''}" style="--ink:${inkOf(a.big)}"><div class="cover__face"><span class="cover__k">${esc(a.k || '')}</span><span class="cover__big${size}">${esc(a.big)}</span><span class="cover__n${a.tone ? ` cover__n--${a.tone > 0 ? 'up' : 'down'}` : ''}">${esc(a.n || '')}</span><span class="cover__d">${esc(a.d || '')}</span></div></div>`;
}

function flowUi(list) {
  const el = document.createElement('div');
  el.className = 'flow';
  el.innerHTML = `<div class="flow__tabs"></div>
    <div class="flow__stage" tabindex="0" role="group" aria-roledescription="Cover Flow" aria-label="${esc(L('記録。左右の矢印キーでめくる', 'Records. Turn them with the left and right arrow keys'))}"><div class="flow__covers" aria-hidden="true"></div></div>
    <div class="flow__nav"><button type="button" class="flow__btn" aria-label="${esc(L('前へ', 'Previous'))}">‹</button><span class="flow__count"></span><button type="button" class="flow__btn" aria-label="${esc(L('次へ', 'Next'))}">›</button></div>
    <div class="flow__text" aria-live="polite"></div><div class="flow__notes"></div>`;
  list.after(el);
  const q = (c) => el.querySelector(c);
  const stage = q('.flow__stage'), box = q('.flow__covers'), text = q('.flow__text'), tabs = q('.flow__tabs');
  const [prev, next] = el.querySelectorAll('.flow__btn');
  const f = { rows: [], covers: [], groups: [], at: -1, pos: 0, raf: 0 };

  const paint = () => {
    const w = f.covers[0]?.offsetWidth || 240;
    f.covers.forEach((c, i) => {
      const d = i - f.pos, a = Math.abs(d), t = Math.min(a, 1), s = Math.sign(d);
      const seen = a < 7;
      c.style.visibility = seen ? 'visible' : 'hidden';
      if (!seen) return;
      c.style.transform = `translate3d(${(s * (t * w * 0.76 + Math.max(0, a - 1) * w * 0.31)).toFixed(1)}px, 0, ${(-t * w * 0.55).toFixed(1)}px) rotateY(${(-s * t * 58).toFixed(2)}deg)`;
      c.style.zIndex = String(100 - Math.round(a * 10));
      c.style.opacity = a > 5 ? String(Math.max(0, 7 - a) / 2) : '1';
      c.style.setProperty('--shade', (t * 0.34).toFixed(2));
    });
  };
  let last = 0;
  const step = (now) => {
    const dt = Math.min(64, last && now > last ? now - last : 16);
    last = now;
    const d = f.at - f.pos;
    if (Math.abs(d) < 0.002) { f.pos = f.at; f.raf = 0; last = 0; paint(); return; }
    f.pos += d * (1 - Math.exp(-dt / 95));
    paint();
    f.raf = requestAnimationFrame(step);
  };
  const go = (i, jump) => {
    const to = Math.max(0, Math.min(f.rows.length - 1, i));
    if (to !== f.at) {
      f.at = to;
      text.innerHTML = `<div class="flow__row${f.rows[to].classList.contains('settle__row--bad') ? ' settle__row--bad' : ''}">${f.rows[to].innerHTML}</div>`;
      q('.flow__count').textContent = `${to + 1} / ${f.rows.length}`;
      prev.disabled = to === 0;
      next.disabled = to === f.rows.length - 1;
      const g = f.groups.findLast((x) => x.at <= to);
      [...tabs.children].forEach((b, k) => b.setAttribute('aria-pressed', String(f.groups[k] === g)));
      if (to > f.rows.length - 10) list.dispatchEvent(new Event('flow:end'));
    }
    if (jump || calm.matches) { cancelAnimationFrame(f.raf); f.raf = 0; f.pos = to; paint(); } else if (!f.raf) f.raf = requestAnimationFrame(step);
  };
  f.fill = () => {
    f.rows = []; f.groups = [];
    const notes = [];
    for (const li of list.children) {
      if (li.classList.contains('settle__row')) f.rows.push(li);
      else if (li.classList.contains('settle__group')) f.groups.push({ t: li.textContent, at: f.rows.length });
      else if (!li.classList.contains('settle__more')) notes.push(`<div class="${li.className}">${li.innerHTML}</div>`);
    }
    f.groups = f.groups.filter((g, k) => g.at < (f.groups[k + 1]?.at ?? f.rows.length));
    const some = f.rows.length > 0;
    el.hidden = !some; list.hidden = some;
    if (!some) { f.at = -1; return; }
    box.innerHTML = f.rows.map(coverHtml).join('');
    f.covers = [...box.children];
    tabs.innerHTML = f.groups.length > 1 ? f.groups.map((g) => `<button type="button" class="flow__tab">${esc(g.t)}</button>`).join('') : '';
    q('.flow__notes').innerHTML = notes.join('');
    const was = f.at;
    f.at = -1;
    go(was < 0 ? Math.min(2, Math.floor((f.rows.length - 1) / 2)) : was, true);
  };

  prev.addEventListener('click', () => go(f.at - 1));
  next.addEventListener('click', () => go(f.at + 1));
  tabs.addEventListener('click', (e) => { const k = [...tabs.children].indexOf(e.target.closest('button')); if (k >= 0) go(f.groups[k].at); });
  stage.addEventListener('keydown', (e) => {
    const to = { ArrowLeft: f.at - 1, ArrowRight: f.at + 1, Home: 0, End: f.rows.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault(); go(to);
  });
  // Drag or swipe turns the covers; a tap brings the touched one to the front.
  let drag = null;
  stage.addEventListener('pointerdown', (e) => { if (e.button === 0) drag = { x: e.clientX, from: f.pos, id: e.pointerId, moved: false, cover: e.target.closest('.cover') }; });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 6) return;
    if (!drag.moved) { drag.moved = true; stage.setPointerCapture(e.pointerId); cancelAnimationFrame(f.raf); f.raf = 0; }
    f.pos = Math.max(-0.4, Math.min(f.rows.length - 0.6, drag.from - dx / ((f.covers[0]?.offsetWidth || 240) * 0.45)));
    paint();
  });
  const drop = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (d.moved) go(Math.round(f.pos));
    else if (e.type === 'pointerup' && d.cover) go(f.covers.indexOf(d.cover));
  };
  stage.addEventListener('pointerup', drop);
  stage.addEventListener('pointercancel', drop);
  // A sideways wheel or trackpad stroke turns them too; an upright one scrolls the page as usual.
  let wheel = 0;
  stage.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    wheel += e.deltaX;
    const n = Math.trunc(wheel / 60);
    if (n) { wheel -= n * 60; go(f.at + n); }
  }, { passive: false });
  new ResizeObserver(paint).observe(stage);
  return f;
}
/** Shows a list as covers, now and whenever a loader fills it again. */
function coverFlow(list) {
  if (flowUis.has(list)) return;
  const f = flowUi(list);
  flowUis.set(list, f);
  new MutationObserver(f.fill).observe(list, { childList: true });
  f.fill();
}

async function loadRun() {
  const settle = document.getElementById('settle');
  try {
    const res = await fetch('/api/runs?limit=40');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const payload = await res.json();
    const runs = payload.runs || [];
    // Endpoints no longer bought: left out of the rows (older days still carry
    // them) and listed once, under 購入停止.
    const stoppedEps = payload.stopped || [];
    const stoppedUrls = new Set(stoppedEps.map((x) => x.url));
    if (!runs.length) {
      if (settle) settle.innerHTML = '<li class="settle__empty">No runs recorded yet.</li>';
      return;
    }

    // One daily run is several modes in sequence (B → A → D), so aggregate the
    // whole day rather than picking the newest single mode. Picking the newest
    // always landed on Mode D, which runs last and is the smallest slice of the
    // day's spend.
    const ordered = runs.slice().sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    const latestDay = dayKey(ordered[ordered.length - 1].timestamp);
    const today = ordered.filter((r) => dayKey(r.timestamp) === latestDay);

    const results = today.flatMap((r) => r.results || []).filter((r) => !stoppedUrls.has(r.endpoint));
    const paid = results.filter((r) => r.txHash);
    const spend = today.reduce((a, r) => a + (Number(r.totalCostUsdc) || 0), 0);

    document.getElementById('run-when').textContent =
      jstDay(today[today.length - 1].timestamp);
    // A cooled-down endpoint was intentionally not bought — don't count it as a
    // failed call in the OK ratio (it is neither success nor a real attempt).
    const isCooldown = (r) => r.status === 'degraded' && /^cooldown/.test(r.degradedReason || '');
    const attempted = results.filter((r) => !isCooldown(r));

    document.getElementById('stat-spend').textContent = money(spend);
    document.getElementById('stat-tx').textContent = paid.length;
    const okCalls = attempted.filter((r) => r.status === 'success');
    document.getElementById('stat-ok').textContent = okCalls.length + '/' + attempted.length;
    // Content OK: of the OK calls, those whose body carried something. A call
    // whose body was not kept in full (before 11/13) cannot be judged and is
    // left out of both sides rather than guessed.
    const judged = okCalls.filter((r) => r.content);
    const emptyBody = (r) => r.status === 'success' && r.content && r.content.ok === false;
    const contentEl = document.getElementById('stat-content');
    if (contentEl) {
      contentEl.textContent = judged.length
        ? judged.filter((r) => r.content.ok).length + '/' + judged.length
        : '—';
      contentEl.parentElement.title = contentEl.parentElement.title.split('\n')[0] +
        (judged.length < okCalls.length ? L(`\n本文が残っておらず判定できない ${okCalls.length - judged.length} 件は数えていない`, `\n${okCalls.length - judged.length} calls without a kept body are not counted`) : '');
    }

    if (settle) {
      // Figures the agent actually received, keyed by path, so each row can show
      // what was bought instead of only that something was.
      const factsByPath = new Map();
      try {
        const sres = await fetch('/api/samples');
        if (sres.ok) {
          for (const s of (await sres.json()).samples || []) {
            if (s.highlights && s.highlights.length) factsByPath.set(s.path, s.highlights);
          }
        }
      } catch { /* highlights are additive — the list still renders without them */ }

      // Show everything the day touched: settled rows, plus any that came back
      // degraded (paid but fallback/stub data) or errored — with the reason — so
      // the "N/M OK" count is legible instead of one row silently missing.
      const shown = results.filter((r) => r.txHash || r.status === 'degraded' || r.status === 'error');
      const dailyHtml = shown.map((r) => {
        const cooldown = isCooldown(r);
        const hollow = emptyBody(r);
        const bad = r.status === 'degraded' || r.status === 'error' || hollow;
        const badge = cooldown ? L('休止', 'Paused') : r.status === 'degraded' ? L('劣化', 'Degraded') : r.status === 'error' ? L('失敗', 'Failed') : hollow ? L('中身なし', 'Empty') : '';
        const reason = r.status === 'degraded'
          ? tr(r.degradedReason || 'fallback data')
          : r.status === 'error' ? (r.error || 'failed')
          : hollow ? tr(r.content.reason || L('中身なし', 'empty')) : '';
        const facts = factsByPath.get(pathOf(r.endpoint || '')) || [];
        // A failed call shows its status ("HTTP 404"); the host's own text (a deployment id and
        // the like) is in the tooltip only.
        const shownReason = r.status === 'error' ? errorHead(reason) : String(reason);
        const line = bad
          ? `<div class="settle__reason"${shownReason !== String(reason) ? ` title="${esc(reason)}"` : ''}>${clipped(shownReason, 90)}</div>`
          : (facts.length
              ? `<div class="settle__facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</div>`
              : (r.responsePeek ? `<div class="settle__facts settle__facts--raw">${esc(String(r.responsePeek).slice(0, 70))}</div>` : ''));
        return `
        <li class="settle__row${bad ? ' settle__row--bad' : ''}">
          <div class="settle__head">
            <span class="settle__name">${esc(r.product || r.endpoint)}${badge ? ` <span class="settle__badge">${badge}</span>` : ''}</span>
            <span class="settle__cost">${money(r.costUsdc)}</span>
            ${r.txHash
              ? `<a class="settle__tx" href="${txUrl(r.txHash)}" target="_blank" rel="noopener">${esc(shortTx(r.txHash))}</a>`
              : '<span class="settle__tx settle__tx--none">no tx</span>'}
          </div>
          ${line}
        </li>`;
      }).join('');
      const stoppedHtml = stoppedEps.length
        ? `<li class="settle__group">${esc(L(`購入停止 · ${stoppedEps[0].since} から`, `Stopped · since ${stoppedEps[0].since}`))}</li>` + stoppedEps.map((x) => `
        <li class="settle__row settle__row--bad">
          <div class="settle__head"><span class="settle__name">${esc(x.name)} <span class="settle__badge">${L('購入停止', 'Stopped')}</span></span></div>
          <div class="settle__reason" title="${esc(tr(x.reason))}">${esc(tr(x.reason))}</div>
        </li>`).join('') +
          (payload.modeA && payload.modeA.stopped ? `<li class="settle__note">${esc(L('Mode A(判断)も停止中: ', 'Mode A (decisions) is stopped too: ') + tr(payload.modeA.stopped))}</li>` : '')
        : '';
      // The weekly sweeps have their own cards; this one is the daily run only.
      settle.innerHTML = (dailyHtml || '<li class="settle__empty">No settlements yet.</li>') + stoppedHtml;
    }
  } catch (e) {
    if (settle) settle.innerHTML = `<li class="settle__empty">Could not load run data (${esc(String(e))}).</li>`;
  }
}
document.querySelectorAll('ul.settle').forEach(coverFlow);
loadRun();
setInterval(loadRun, 60000);

/* ── Panels: EDINET / External probe / Arcium MXE ──────────────────────────
   Each card holds every record of its latest run, as covers. Nothing is filled in: a missing field shows "—" and a failure shows
   its reason. */
const txLink = (t, label) => t
  ? `<a class="settle__tx" href="${txUrl(t)}" target="_blank" rel="noopener">${esc(label || shortTx(t))}</a>`
  : '<span class="settle__tx settle__tx--none">no tx</span>';
const row = ({ name, badge, badgeOk, cost, tx, line, bad, art }) => `
  <li class="settle__row${bad ? ' settle__row--bad' : ''}"${art ? ` data-art="${esc(JSON.stringify(art))}"` : ''}>
    <div class="settle__head">
      <span class="settle__name">${name}${badge ? ` <span class="settle__badge${badgeOk ? ' settle__badge--ok' : ''}">${esc(badge)}</span>` : ''}</span>
      ${cost != null ? `<span class="settle__cost">${esc(cost)}</span>` : ''}
      ${tx ?? ''}
    </div>
    ${line ?? ''}
  </li>`;
const facts = (xs) => `<div class="settle__facts">${xs.filter(Boolean).map((f) => `<span>${esc(f)}</span>`).join('')}</div>`;
/** An error's head: "HTTP 404" from "HTTP 404: The deployment could not be found …", else the text. */
const errorHead = (t) => { const m = /^\s*(HTTP \d{3})\b/.exec(String(t)); return m ? m[1] : String(t); };

/** A text cut at a word to about n characters: "…" where it was cut, and a link to the whole of it. */
function clipped(t, n, href) {
  const x = String(t);
  if (x.length <= n) return esc(x);
  const cut = x.slice(0, n);
  const at = cut.lastIndexOf(' ');
  const head = (at > n * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:、。]+$/, '');
  return `${esc(head)}…${href ? ` <a class="settle__tx" href="${esc(href)}" target="_blank" rel="noopener">${esc(L('判断の全文', 'full decision'))}</a>` : ''}`;
}
const reason = (t) => `<div class="settle__reason" title="${esc(t)}">${clipped(t, 120)}</div>`;
const group = (t) => `<li class="settle__group">${esc(t)}</li>`;
const note = (t) => `<li class="settle__note">${t}</li>`;
const empty = (t) => `<li class="settle__empty">${esc(t)}</li>`;

/* EDINET weekly: every company settled in the latest sweep, one per-call
   payment each. Paged from the API as the covers near their end. */
const edinet = { week: null, offset: 0, total: 0, loading: false };

async function loadEdinetPage() {
  const list = document.getElementById('edinet-list');
  if (!list || edinet.loading || (edinet.offset > 0 && edinet.offset >= edinet.total)) return;
  edinet.loading = true;
  try {
    const url = `/api/sweeps/edinet/${encodeURIComponent(edinet.week)}/items?offset=${edinet.offset}&limit=50`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const page = await res.json();
    const start = page.offset || 0;
    const items = page.items || [];
    list.querySelector('.settle__more')?.remove();
    list.insertAdjacentHTML('beforeend', items.map((it, i) => {
      const label = it.name ? `${it.name} (${it.ticker})` : (it.ticker || '—');
      // What the answer named: the disclosure's metadata. Sweeps before 11/13
      // did not keep the body, so their rows carry the settlement only.
      const m = it.meta || {};
      const missing = it.content && it.content.ok === false;
      const line = missing
        ? reason(tr(it.content.reason || L('中身なし', 'empty')))
        : it.meta
          ? facts([m.docDescription, m.submitDatetime && L(`提出 ${String(m.submitDatetime).slice(0, 10)}`, `filed ${String(m.submitDatetime).slice(0, 10)}`), m.period && L(`期間 ${m.period}`, `period ${m.period}`)])
          : '';
      return row({
        name: `<span class="settle__idx">#${start + i + 1}</span> ${esc(label)}`, badge: missing ? L('中身なし', 'Empty') : '', bad: missing,
        cost: money(it.amountUsdc), tx: txLink(it.tx), line,
      });
    }).join(''));
    edinet.offset = start + items.length;
    edinet.total = page.total || 0;
    if (edinet.offset < edinet.total) list.insertAdjacentHTML('beforeend', `<li class="settle__empty settle__more">${edinet.offset}/${edinet.total}${L('件 — 進むと続きを読み込む', ' — more load as you go on')}</li>`);
    else list.insertAdjacentHTML('beforeend', note(L('EDINET の全提出者 約4,000社のうち、今週 AA が per-call で実決済した社。1コールで買うのは1社の最新の開示書類のメタデータ(提出者・書類ID・書類種別・提出日時・会計期間)。売上・利益などの財務値は osd が提供を止めており、応答には入らない。株価も含まない。出典：金融庁 EDINET。', 'Companies, of the ~4,000 EDINET filers, that AA paid for per call this week. One call buys one company\'s latest disclosure metadata (filer, document id, document type, submission time, accounting period). Financial figures such as sales and profit are not served by osd and are not in the answer; neither are share prices. Source: EDINET, Financial Services Agency of Japan.')));
  } catch (e) {
    list.insertAdjacentHTML('beforeend', empty(L(`読み込めなかった (${e})`, `Could not load (${e})`)));
    edinet.total = edinet.offset;   // stop paging
  } finally { edinet.loading = false; }
}

async function loadEdinet() {
  const list = document.getElementById('edinet-list');
  if (!list) return;
  try {
    const res = await fetch('/api/sweeps');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    // Catalyst の週次記録はこの枠に出さない(本体は osd 側のスコア付き予測)。
    const sp = await res.json();
    const payloadBase = (sp.osdBase || '').replace(/^https?:\/\//, '');
    const s = (sp.sweeps || []).find((x) => x.surface === 'edinet');
    if (!s) { list.innerHTML = empty(L('まだ記録がない。', 'No records yet.')); return; }
    document.getElementById('edinet-when').textContent = [s.week, shortDate(s.at)].filter(Boolean).join(' · ');
    const c = s.content;
    setStats('edinet-stats', [
      [money(s.totalUsdc), 'USDC spent'], [String(s.settlements ?? '—'), 'Settlements'],
      [c ? `${c.ok}/${c.ok + c.missing}` : '—', 'Content OK',
        c ? L('書類を特定できた応答(書類ID・提出者・提出日時がそろう)/ 判定した応答', 'Answers that identify a document (document id, filer and submission time present) / answers judged') : L('この週は応答の本文を保存していないため判定できない(11/13 以降の週から記録)', 'Not judged: bodies were not kept this week (recorded from the weeks after 11/13)')],
    ]);
    // What one call buys: the paid route and its unit, above the list.
    const head = [
      s.endpoint && note(L(`買っているもの: <code class="settle__path">${esc((payloadBase || '') + s.endpoint)}</code> を1社1コール ${s.unitUsd != null ? "$" + Number(s.unitUsd).toFixed(3) : "—"}(Solana USDC)。中身は${esc(s.unit || '開示書類のメタデータ')}。`, `What is bought: <code class="settle__path">${esc((payloadBase || '') + s.endpoint)}</code>, one call per company at ${s.unitUsd != null ? "$" + Number(s.unitUsd).toFixed(3) : "—"} (Solana USDC). Each answer is ${esc(tr(s.unit) || 'disclosure metadata')}.`)),
      c && (c.missing || c.financials) ? note(L(`内訳: 中身あり ${c.ok}件・欠け ${c.missing}件`, `Breakdown: ${c.ok} with content, ${c.missing} missing`) +
        (Object.keys(c.reasons || {}).length ? `(${Object.entries(c.reasons).map(([k, n]) => `${esc(tr(k))} ${n}`).join(L('、', ', '))})` : '') +
        L(`・財務値入り ${c.financials}件`, `, ${c.financials} with financial figures`)) : '',
      s.stopped ? `<li class="settle__reason">${esc(tr(s.stopped))}</li>` : '',
    ].filter(Boolean).join('');
    list.innerHTML = head;
    Object.assign(edinet, { week: s.week, offset: 0, total: s.settlements || 0 });
    await loadEdinetPage();
    list.addEventListener('flow:end', loadEdinetPage);
  } catch (e) { list.innerHTML = empty(`Could not load (${e})`); }
}
loadEdinet();

/* External x402 probe: third-party sellers, paid once a week. The quoted price
   (from the seller's 402) and the settled charge are kept apart — the point is
   to see where they disagree. */
let sellerNames = {};
const sellerName = (id) => sellerNames[id] || id;
const money6 = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : '$' + Number(n).toFixed(6));
const chainLabel = (c) => {
  if (!c) return '';
  if (c.startsWith('eip155:8453') || c === 'base') return 'Base';
  if (c.startsWith('solana')) return 'Solana';
  if (c.startsWith('eip155:5042') || c === 'arc') return 'Arc';
  return c;
};

/* Daily path: external endpoints Seller Probe judged 説明どおり, bought every
   morning the way Seller Probe bought them. Rendered above the weekly probe in
   the same card, each under its own heading. */
async function spBuySection() {
  try {
    const res = await fetch('/api/spbuy?limit=1');
    if (!res.ok) return null;
    const p = await res.json();
    const run = (p.runs || [])[0];
    if (!run) return { stats: null, html: group(L('毎朝 · Seller Probe 連動', 'Daily · driven by Seller Probe')) + empty(L('まだ実行していない。', 'Not run yet.')) };
    const labels = p.labels || {};
    const recs = run.records || [];
    const paid = recs.filter((r) => r.tx);
    const ok = recs.filter((r) => r.verdict === 'as_described');
    const ops = new Set(paid.map((r) => r.operator));
    const rows = recs.map((r) => {
      const good = r.verdict === 'as_described';
      let pathName = r.url;
      try { pathName = new URL(r.url).pathname; } catch { /* keep the URL */ }
      const fails = (r.checks || []).filter((c) => c.result === 'fail').map((c) => `${c.name}: ${c.detail}`);
      return row({
        name: `${esc(r.host)} <code class="settle__path">${esc(pathName)}</code>`,
        badge: good ? '' : L(labels[r.verdict] || r.verdict, VERDICT_EN[r.verdict] || r.verdict), bad: !good,
        cost: r.amount_usd != null ? money6(r.amount_usd) : `${money6(r.quoted_usd ?? r.price_usd)} ${L('未払い', 'unpaid')}`,
        tx: r.tx ? txLink(r.tx) : '',
        line: facts([r.category, r.network && chainLabel(r.network), L(`Probe の判定 ${r.selection && r.selection.probeDate}: 説明どおり`, `Seller Probe ${r.selection && r.selection.probeDate}: as described`),
          r.tx_source === 'onchain_search' && L('決済ヘッダなし・送金はチェーンで確認', 'no settlement header; transfer confirmed on chain')]) +
          (good ? '' : reason(fails.length ? fails.join(' / ') : tr(r.verdict_reason))),
      });
    }).join('');
    const pend = recs.filter((r) => r.verdict === 'delivered_unconfirmed');
    const pendUsd = pend.reduce((a, r) => a + (r.quoted_usd || 0), 0).toFixed(3);
    const pendingNote = pend.length
      ? note(L(`送金を確認中 ${pend.length} 件($${pendUsd}): 届いたが、送金がまだチェーンで見つかっていない。次の実行でもう一度探す。`,
          `${pend.length} delivered, transfer being confirmed ($${pendUsd}): not yet found on chain; the next run looks again.`))
      : '';
    const nc = run.notCalled || [];
    const skipped = nc.length
      ? note(L(`今日は買わなかった ${nc.length} 件: `, `Not bought today (${nc.length}): `) + `${esc(nc.slice(0, 3).map((n) => `${n.host} (${tr(n.reason)})`).join(L('、', ', ')))}${nc.length > 3 ? L(' ほか', ' and more') : ''}`)
      : '';
    return {
      stats: [[String(paid.length), 'Bought'], [String(ops.size), 'Operators'], [`${ok.length}/${paid.length}`, 'Content OK'], [money(run.spentUsd), 'USDC']],
      when: run.date,
      html: group(L(`毎朝 · Seller Probe 連動 · ${run.date}`, `Daily · driven by Seller Probe · ${run.date}`)) + rows + pendingNote + skipped +
        note(L(`Seller Probe が直近 14 日に「説明どおり」と判定した外部エンドポイントを、その判定のときと同じ要求で毎朝 1 回ずつ買う(1 回 $0.01 以下、1 日 $${Number(run.dailyCapUsd).toFixed(2)} まで、1 事業者 2 本まで)。中身の判定は Seller Probe と同じ 5 つの確認。`,
          `External endpoints that Seller Probe judged "as described" in the last 14 days, bought once every morning with the same request Seller Probe used (≤ $0.01 a call, ≤ $${Number(run.dailyCapUsd).toFixed(2)} a day, ≤ 2 per operator). The content is judged with Seller Probe's five checks.`)),
    };
  } catch { return null; }
}

async function loadProbe() {
  const list = document.getElementById('probe-list');
  if (!list) return;
  try {
    const daily = await spBuySection();
    const res = await fetch('/api/probes?limit=12');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const payload = await res.json();
    sellerNames = payload.targets || {};
    // The newest PAID run; a discovery run settles nothing.
    const run = (payload.probes || []).find((r) => r.mode === 'sweep');
    if (!run) { list.innerHTML = empty(L('まだ記録がない。', 'No records yet.')); return; }
    // Suspended sellers are out of the sweep. Older runs still carry a skipped
    // row for them; leave those out and list the sellers once, under 停止中.
    const suspended = payload.suspended || [];
    const off = new Set(suspended.map((x) => x.id));
    const rows = (run.records || []).filter((r) => !off.has(r.target));
    const paid = rows.filter((r) => r.outcome === 'paid');
    const sellers = new Set(paid.map((r) => r.target));
    document.getElementById('probe-when').textContent = daily && daily.when
      ? daily.when
      : [run.week, shortDate(run.at)].filter(Boolean).join(' · ');
    // The daily path is the bigger one, so its figures lead; the weekly probe's
    // own figures move to its heading.
    setStats('probe-stats', daily && daily.stats
      ? daily.stats
      : [[money(run.runSpentUsdc), 'USDC spent'], [String(sellers.size), 'Sellers'], [`${paid.length}/${rows.length}`, 'Paid']]);
    const weeklyHead = group(L(`週次プローブ · ${[run.week, shortDate(run.at)].filter(Boolean).join(' · ')} · ${money(run.runSpentUsdc)} · ${paid.length}/${rows.length} 決済`, `Weekly probe · ${[run.week, shortDate(run.at)].filter(Boolean).join(' · ')} · ${money(run.runSpentUsdc)} · ${paid.length}/${rows.length} paid`));

    const bySeller = (run.summaries || []).filter((s) => !off.has(s.target)).map((s) => {
      // A seller with no paid call shows why: the skip reason of its first row.
      const allSkipped = s.paidCalls === 0 && s.skipped > 0 && !s.errors;
      const why = rows.find((r) => r.target === s.target && r.outcome !== 'paid' && r.reason);
      return row({
        name: esc(sellerName(s.target)),
        badge: allSkipped ? L('買わず', 'Not bought') : L(`成功 ${Math.round((s.successRate || 0) * 100)}%`, `${Math.round((s.successRate || 0) * 100)}% OK`),
        badgeOk: s.paidCalls > 0 && !s.errors, bad: s.paidCalls === 0,
        cost: s.paidCalls > 0 ? money6(s.measuredPerCallUsdc) + '/call' : '—',
        line: facts([L(`${s.paidCalls}/${s.calls} 決済`, `${s.paidCalls}/${s.calls} paid`), s.skipped && `${s.skipped} skip`, s.errors && `${s.errors} err`]) +
          (s.paidCalls === 0 && why ? reason(L('理由: ', 'Reason: ') + tr(why.reason)) : ''),
      });
    }).join('');
    const offRows = suspended.map((x) => row({
      name: esc(x.name), badge: L('停止中', 'Suspended'), bad: true, cost: L(`${x.since} から`, `since ${x.since}`),
      line: reason(tr(x.reason)),
    })).join('');
    const calls = rows.map((r) => {
      const ok = r.outcome === 'paid';
      return row({
        name: `${esc(sellerName(r.target))} <code class="settle__path">${esc(r.path)}</code>`,
        badge: ok ? '' : r.outcome, bad: !ok,
        cost: `${money6(r.quotedUsdc)} → ${money6(r.actualUsdc)}`,
        tx: txLink(r.txHash),
        line: ok ? facts([chainLabel(r.chain), r.latencyMs != null && `${r.latencyMs}ms`]) : (r.reason ? reason(tr(r.reason)) : ''),
      });
    }).join('');
    list.innerHTML = (daily ? daily.html : '') + weeklyHead + group(L('売り手別', 'By seller')) + bySeller + group(L('コール別 · 提示 → 実課金', 'By call · quoted → charged')) + calls +
      (offRows ? group(L('停止中 · 実行対象外', 'Suspended · not called')) + offRows : '') +
      note(L('週次プローブ: 自社の外にある第三者の x402 売り手(OneSource・2s・Otto AI・Exa)に週1回支払い、実費と内容を測っている。提示額は売り手の 402 から、実課金は決済レスポンスから取る。',
        "Weekly probe: third-party x402 sellers outside our own stack (OneSource, 2s, Otto AI, Exa), paid once a week to measure real cost and content. The quote comes from the seller's 402, the charge from the settlement response."));
  } catch (e) { list.innerHTML = empty(`Could not load (${e})`); }
}
loadProbe();

/* Arcium MXE: the five sealed functions. Where the computation ran (Arcium)
   and where a payment settled (Solana mainnet) are shown apart. */
const compUrl = (a, net) =>
  'https://explorer.solana.com/address/' + a + (net === 'arcium-devnet' ? '?cluster=devnet' : '');
const ms = (n) => (n == null ? '—' : Math.round(n).toLocaleString(LOCALE) + 'ms');
const usd = (n) => (n == null ? '—' : '$' + Number(n).toFixed(6));
const netLabel = (n) => ({ 'arcium-devnet': 'devnet', 'arcium-mainnet': 'mainnet', 'arcium-localnet': 'localnet' }[n] || n || '—');
const partyLabel = (c) => ({ internal: L('内部取引', 'internal'), self: L('自己', 'self'), external: L('外部', 'external') }[c] || c);

function mxeResult(r) {
  const x = r.result || {};
  switch (r.fn) {
    case 1: return x.matched ? L(`成立 ${usd(Number(x.priceMicro) / 1e6)}`, `matched ${usd(Number(x.priceMicro) / 1e6)}`) : L('不成立', 'no match');
    case 2: return x.winner ? L(`落札 ${shortTx(x.winner)} ${usd(Number(x.priceMicro) / 1e6)}`, `awarded ${shortTx(x.winner)} ${usd(Number(x.priceMicro) / 1e6)}`) : '';
    case 3: return x.ratingCount != null ? L(`評価 ${x.ratingCount}件(集計のみ公開)`, `${x.ratingCount} ratings (only totals revealed)`) : '';
    case 4: return x.reached === undefined ? '' : x.reached ? L(`到達(${x.participants}者)`, `reached (${x.participants} parties)`) : L('未到達・誰も払わない', 'not reached; nobody pays');
    case 5: return x.catalogSize ? L(`N=${x.catalogSize} 一致 ${(x.matches || []).length}件`, `N=${x.catalogSize}, ${(x.matches || []).length} matches`) : '';
    default: return '';
  }
}

async function loadMxe() {
  const list = document.getElementById('mxe-list');
  if (!list) return;
  try {
    const res = await fetch('/api/mxe?limit=30');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const p = await res.json();
    const records = p.records || [];   // newest first
    if (!p.total) { list.innerHTML = empty(L('まだ記録がない。', 'No records yet.')); return; }

    const latest = new Map();
    for (const r of records) if (!latest.has(r.fn)) latest.set(r.fn, r);
    const okFns = [...latest.values()].filter((r) => r.status === 'ok').length;
    const okRuns = p.aggregates.reduce((a, g) => a + g.ok, 0);
    const pays = records.reduce((a, r) => a + (r.paymentTxs || []).length, 0);
    document.getElementById('mxe-when').textContent = records[0] ? shortDate(records[0].at) : '—';
    const DEF_FNS = L('5機能のうち、直近の記録が成功だった機能の数', 'Functions, of the five, whose latest record succeeded');
    const DEF_RUNS = L('これまでに成功した計算の累計(停止中の記録は数えない)', 'Successful computations to date (paused records not counted)');
    const DEF_PAYS = L('直近30件の記録にある x402 支払い tx の数', 'x402 payment txs in the latest 30 records');
    setStats('mxe-stats', [[`${okFns}/5`, 'Functions', DEF_FNS], [String(okRuns), 'Runs', DEF_RUNS], [String(pays), 'Payments', DEF_PAYS]]);
    const stageLabel = (s) => L((p.stageLabels && p.stageLabels[s]) || s, STAGE_EN[s] || s);

    const byFn = p.aggregates.map((g) => {
      const f = p.functions.find((x) => x.fn === g.fn) || {};
      // The newest run of the function decides the badge; the totals follow.
      const last = latest.get(g.fn);
      const lastOk = last && last.status === 'ok';
      return row({
        name: `${g.fn}. ${esc(L(g.label, MXE_FN_EN[g.fn] || g.label))}`,
        badge: f.enabled === false ? L('無効', 'Disabled') : f.paused ? L('停止中', 'Paused') : !last ? L('記録なし', 'No record') : lastOk ? L('成功', 'OK') : L('失敗', 'Failed'),
        badgeOk: f.enabled !== false && !f.paused && lastOk, bad: f.paused || (last && !lastOk),
        cost: usd(g.costUsd && g.costUsd.mean),
        line: (f.paused ? reason(L(`${shortDate(f.paused.at)} から停止: `, `paused since ${shortDate(f.paused.at)}: `) + tr(f.paused.reason)) : '') + facts([
          L(`${g.ok}/${g.runs} 成功`, `${g.ok}/${g.runs} OK`),
          g.paused && L(`停止中の記録 ${g.paused}`, `${g.paused} paused records`),
          last && !lastOk && last.stage && L(`直近の失敗: ${stageLabel(last.stage)}`, `latest failure: ${stageLabel(last.stage)}`),
          L(`平均 ${ms(g.latencyMs && g.latencyMs.mean)}`, `avg ${ms(g.latencyMs && g.latencyMs.mean)}`),
          g.unitCostRatio && L(`単価比 ${g.unitCostRatio.mean.toFixed(2)}`, `unit-cost ratio ${g.unitCostRatio.mean.toFixed(2)}`),
          g.compared && L(`比較 ${g.compared}`, `compared ${g.compared}`),
          g.networks.length && g.networks.map(netLabel).join('/'),
        ]),
      });
    }).join('');
    const recs = records.map((r) => {
      const ok = r.status === 'ok';
      const comp = r.computationAccount
        ? `<a class="settle__tx" href="${compUrl(r.computationAccount, r.network)}" target="_blank" rel="noopener">${L('計算', 'computation')}</a>`
        : `<span class="settle__tx settle__tx--none">${L('計算なし', 'no computation')}</span>`;
      const payLinks = (r.paymentTxs || []).map((t) => txLink(t, L('支払', 'payment'))).join('');
      const line = ok
        ? facts([netLabel(r.network) + (r.paymentNetwork ? ' → Solana' : ''), ms(r.latencyMs), partyLabel(r.counterparty),
            r.unitCostRatio != null && L(`単価比 ${r.unitCostRatio.toFixed(2)}`, `unit-cost ratio ${r.unitCostRatio.toFixed(2)}`),
            r.comparison && L(`比較(${r.comparison.method}) `, `compared (${r.comparison.method}) `) + JSON.stringify(r.comparison.result)])
        : reason(tr(r.error || 'failed'));
      const badge = ok ? '' : r.status === 'paused' ? L('停止中', 'Paused') : L(`失敗: ${stageLabel(r.stage || 'queue')}`, `failed: ${stageLabel(r.stage || 'queue')}`);
      return row({
        name: `#${r.fn} ${esc(mxeResult(r) || '—')}`, badge, bad: !ok,
        cost: `${shortDate(r.at)} · ${usd(r.costUsd)}`, tx: comp + payLinks, line,
      });
    }).join('');
    const fs = (p.failuresByStage && p.failuresByStage.stages) || [];
    const byStage = fs.map((x) => row({
      name: esc(stageLabel(x.stage)), badge: L(`${x.count}件`, `${x.count}`), bad: x.stage !== 'paused',
      cost: `${shortDate(x.first)}–${shortDate(x.last)}`,
      line: facts([L(`機能 ${x.fns.join('・')}`, `functions ${x.fns.join(', ')}`)]) + (x.sample ? reason(tr(x.sample)) : ''),
    })).join('');
    const rs = p.rentSweep;
    const rentLine = rs ? note(L(`計算アカウントの rent: ${shortDate(rs.at)} の回収で ${rs.claimed}件・${(rs.claimedLamports / 1e9).toFixed(4)} SOL を回収。`, `Computation-account rent: the ${shortDate(rs.at)} sweep reclaimed ${rs.claimed} accounts, ${(rs.claimedLamports / 1e9).toFixed(4)} SOL.`) +
      (rs.stillQueued ? L(` 未実行のまま期限前の ${rs.stillQueued}件(${(rs.stillQueuedLamports / 1e9).toFixed(4)} SOL)は期限後に毎回の実行で回収する。`, ` ${rs.stillQueued} never-executed accounts (${(rs.stillQueuedLamports / 1e9).toFixed(4)} SOL) are reclaimed by later runs once they expire.`) : '')) : '';
    const defs = note(L(`Functions = 直近の記録が成功した機能の数/5。Runs = 成功した計算の累計。Payments = 直近30件にある支払い tx の数。` +
      `同じ段階で ${p.breakerDays || 3} 日続けて失敗した機能は止め、手動で再開するまで実行しない。`,
      `Functions = functions whose latest record succeeded, of 5. Runs = successful computations to date. Payments = payment txs in the latest 30 records. ` +
      `A function that fails at the same stage ${p.breakerDays || 3} days in a row is paused until resumed by hand.`));
    list.innerHTML = defs + group(L('機能別 · 平均', 'By function · average')) + byFn +
      (byStage ? group(L(`失敗の段階 · ${shortDate(p.failuresByStage.since)} 以降`, `Failures by stage · since ${shortDate(p.failuresByStage.since)}`)) + byStage + rentLine : rentLine) +
      group(L('記録 · 新しい順', 'Records · newest first')) + recs +
      note(L('判定は Arcium のクラスタ、支払いは x402 で Solana mainnet。機能1・2・4 の相手方は AA 自身の内部エージェントで、外部需要の証拠ではない。devnet の SOL に市場価格はないため、USD は mainnet の SOL/USD で換算した目安。',
        "Computed on an Arcium cluster; paid with x402 on Solana mainnet. In functions 1, 2 and 4 the counterparty is AA's own internal agent, so they are not evidence of external demand. Devnet SOL has no market price; USD figures use mainnet SOL/USD as a guide.") +
        (p.jobEnabled ? L(' 毎日 07:30 JST に実行。', ' Runs daily at 07:30 JST.') : L(' 定時実行は停止中。', ' The scheduled run is off.')));
  } catch (e) { list.innerHTML = empty(`Could not load (${e})`); }
}
loadMxe();

/* ── Paid APIs + hero figures ──────────────────────────────────────────────
   Every endpoint the agent paid for in the last 7 days (/api/paid-apis), one
   row per endpoint, split by chain. Third-party sellers and our own x402jp
   services are shown on separate tabs and summed apart, so the list cannot be
   read as external demand where it is not. */
const paid = { data: null, scope: 'third' };
const trimUsd = (n) => '$' + String(+Number(n || 0).toFixed(6));
const shortAddr = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
const addrUrl = (chain, a) => (chain === 'solana' ? 'https://solscan.io/account/' + a : 'https://basescan.org/address/' + a);

function freqOf(a, days) {
  if (a.stopped) return L(`停止中 · 停止前 ${a.paidCount}/${days}日`, `stopped · ${a.paidCount}/${days} days before`);
  if (a.via === 'weekly-sweep') return L(`毎週 · ${a.sweepCount}社`, `weekly · ${a.sweepCount} companies`);
  if (a.via === 'weekly-probe') return L('毎週', 'weekly');
  if (a.via === 'event-research') return L(`取引の調査 ${a.paidCount}/${days}日`, `trading · ${a.paidCount}/${days} days`);
  return L(`毎朝 ${a.paidCount}/${days}日`, `daily · ${a.paidCount}/${days} days`);
}

/** One card per operator; its endpoints listed inside. */
/* Operator logos by host (site/logos/index.json: Seller Probe's logos, else the site's favicon);
   a host without one gets its initials, as on Seller Probe. */
const logos = { map: {} };
const logosReady = fetch('logos/index.json').then((r) => (r.ok ? r.json() : null)).then((j) => { logos.map = (j && j.logos) || {}; }).catch(() => {});
function opLogo(op, hosts) {
  const src = hosts.map((h) => logos.map[h]).find(Boolean);
  if (src) return `<img class="oplogo" src="${esc(src)}" alt="" width="36" height="36" loading="lazy">`;
  const ini = String(op).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '·';
  return `<span class="oplogo oplogo--ini" aria-hidden="true">${esc(ini)}</span>`;
}

function opCard(op, xs, days) {
  const chains = [...new Set(xs.map((a) => (a.chain === 'solana' ? 'Solana' : 'Base')))];
  const hosts = [...new Set(xs.map((a) => a.host))];
  // A category in the head only when every endpoint of the card shares it.
  const cats = [...new Set(xs.map((a) => a.category || ''))];
  const cat = cats.length === 1 ? cats[0] : '';
  const spent = xs.reduce((s, a) => s + (a.spentUsd || 0), 0);
  const eps = xs.map((a) => {
    const meta = [trimUsd(a.priceUsd), freqOf(a, days), a.stopped ? L(`停止前の7日 ${money(a.spentUsd)}`, `last 7d ${money(a.spentUsd)}`) : L(`7日 ${money(a.spentUsd)}`, `7d ${money(a.spentUsd)}`)];
    const tags = [
      a.contentOk === false && `<span class="tag tag--bad">${L('中身なし', 'empty')}</span>`,
      a.via === 'weekly-probe' && `<span class="tag">${L('週次プローブ', 'weekly probe')}</span>`,
    ].filter(Boolean).join('');
    return `
      <li class="opep">
        <div class="opep__line">
          <code class="opep__path"><b>${esc(a.method)}</b>${hosts.length > 1 ? esc(a.host) : ''}${esc(a.path)}</code>
          <a class="paidchip" href="${txUrl(a.lastTx)}" target="_blank" rel="noopener" title="${esc(L('直近の送金', 'Latest transfer'))} ${esc(jstDay(a.lastPaidAt))}">Paid ↗</a>
        </div>
        ${a.label ? `<div class="opep__what">${esc(a.label)}</div>` : ''}
        <div class="opep__meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('')}${tags}</div>
      </li>`;
  }).join('');
  return `
    <article class="opcard">
      <div class="opcard__head">
        <span class="opcard__id">${opLogo(op, hosts)}<h3 class="opcard__name">${esc(op)}</h3></span>
        <span class="opcard__chains">${chains.map((c) => `<span class="tag">${c}</span>`).join('')}</span>
      </div>
      <div class="opcard__host">${esc([hosts.length === 1 ? hosts[0] : L(`${hosts.length} ホスト`, `${hosts.length} hosts`), cat].filter(Boolean).join(' · '))}<span class="opcard__sum">${money(spent)}</span></div>
      <ul class="opcard__eps">${eps}</ul>
    </article>`;
}

/** What was really paid in the last 7 days: a stopped row's own figure is from before the stop. */
const windowSum = (ours, rows) => {
  const t = paid.data && paid.data.totals;
  return t ? (ours ? t.oursUsd : t.thirdUsd) : rows.reduce((s, a) => s + (a.spentUsd || 0), 0);
};

function renderPaid() {
  const box = document.getElementById('paid-cols');
  const d = paid.data;
  if (!box || !d) return;
  const rows = d.apis.filter((a) => (paid.scope === 'ours' ? a.ours : !a.ours));
  const byOp = new Map();
  for (const a of rows) byOp.set(a.operator, [...(byOp.get(a.operator) || []), a]);
  document.getElementById('paid-sum').textContent =
    L(`${rows.length} API · ${byOp.size} 事業者 · 直近7日の支払い ${money(windowSum(paid.scope === 'ours', rows))}`, `${rows.length} APIs · ${byOp.size} operators · ${money(windowSum(paid.scope === 'ours', rows))} paid in the last 7 days`);
  if (!rows.length) { box.innerHTML = `<p class="empty">${esc(L('この期間の支払いはない。', 'No payments in this window.'))}</p>`; return; }
  box.innerHTML = [...byOp].map(([op, xs]) => opCard(op, xs, d.days)).join('');
}

async function loadPaid() {
  try {
    const [res] = await Promise.all([fetch('/api/paid-apis?days=7'), logosReady]);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    paid.data = d;
    const third = d.apis.filter((a) => !a.ours);
    const ours = d.apis.filter((a) => a.ours);
    const thirdUsd = windowSum(false, third);
    const oursUsd = windowSum(true, ours);
    document.querySelectorAll('[data-stopped]').forEach((el) => {
      el.hidden = !d.stopped;
      if (d.stopped) el.textContent = L(`${d.stopped.since} から停止中。`, `Stopped since ${d.stopped.since}. `) + L(el.dataset.stoppedJa, el.dataset.stoppedEn);
    });
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('tab-third-n', String(third.length));
    set('tab-ours-n', String(ours.length));
    set('kpi-apis', String(d.apis.length));
    set('kpi-apis-sub', L(`他社 ${third.length} · 自社 ${ours.length}`, `${third.length} third-party · ${ours.length} own`));
    set('kpi-ops', String(new Set(third.map((a) => a.operator)).size));
    set('kpi-ops-sub', L(`Base ${third.filter((a) => a.chain !== 'solana').length} 本 · Solana ${third.filter((a) => a.chain === 'solana').length} 本`,
      `Base ${third.filter((a) => a.chain !== 'solana').length} · Solana ${third.filter((a) => a.chain === 'solana').length} endpoints`));
    set('kpi-third', money(thirdUsd));
    set('kpi-third-sub', L(`1日あたり ${money(thirdUsd / d.days)}`, `${money(thirdUsd / d.days)} a day`));
    set('kpi-own', money(oursUsd));
    set('kpi-own-sub', d.stopped ? L(`定期購入は ${d.stopped.since} から停止`, `scheduled buys stopped ${d.stopped.since}`) : L(`${ours.length} API · x402jp`, `${ours.length} APIs · x402jp`));
    const w = d.wallets || {};
    const wl = document.getElementById('paid-wallets');
    if (wl) wl.innerHTML = L('支払い元（Circle）: ', 'Paid from (Circle): ') + [
      w.base && `Base <a class="settle__tx" href="${addrUrl('base', w.base)}" target="_blank" rel="noopener">${esc(shortAddr(w.base))}</a>`,
      w.solana && `Solana <a class="settle__tx" href="${addrUrl('solana', w.solana)}" target="_blank" rel="noopener">${esc(shortAddr(w.solana))}</a>`,
    ].filter(Boolean).join(' · ');
    const note = document.getElementById('paid-note');
    if (note) note.textContent = L(
      `${jstDay(d.since)} 以降。「7日」はその期間の支払い額の合計。「中身なし」は Seller Probe と同じ 5 つの確認に外れたもので、データとして使えるかまでは見ていない（毎週の分は判定していない）。外部の集計で x402 の実需を数えるときは、このエージェントのウォレット${w.base ? `（Base ${shortAddr(w.base)}` : ''}${w.solana ? `・Solana ${shortAddr(w.solana)}）` : w.base ? '）' : ''}を除いてください。`,
      `Since ${jstDay(d.since)}. “7d” is the sum paid in the window. “empty” failed Seller Probe's five checks; whether the data is useful is not judged (weekly rows are not judged). When counting real x402 demand from outside aggregates, leave out this agent's wallets${w.base ? ` (Base ${shortAddr(w.base)}` : ''}${w.solana ? `, Solana ${shortAddr(w.solana)})` : w.base ? ')' : ''}.`);
    renderPaid();
  } catch (e) {
    const box = document.getElementById('paid-cols');
    if (box) box.innerHTML = `<p class="empty">${esc(L(`読み込めなかった (${e})`, `Could not load (${e})`))}</p>`;
  }
}
document.querySelectorAll('#paid-tabs .tab').forEach((t) => t.addEventListener('click', () => {
  paid.scope = t.dataset.scope;
  document.querySelectorAll('#paid-tabs .tab').forEach((x) => {
    const on = x === t;
    x.classList.toggle('is-on', on);
    x.setAttribute('aria-selected', String(on));
  });
  renderPaid();
}));
loadPaid();

/* ── Autonomous Trading: the event-driven part of AA (src/trading) ─────────
   The trades' P&L (realized + unrealized), with the costs of the trial (data, gas, Claude)
   shown apart and never netted against it. Live trades and dry runs (paper fills from the
   quote) are kept apart. */
const usdSigned = (v, d = 2) => (v == null ? '—' : (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toFixed(d));
const bal = (v, d) => (v == null ? '—' : Number(v).toFixed(d));
const usdPlain = (v, d = 3) => (v == null ? '—' : '$' + Number(v).toFixed(d));

const EXIT_LABEL = { take_profit: 'take profit', profit_lock: 'profit lock', stop_loss: 'stop loss', expiry: 'expiry', manual: 'manual', transfer_fee: 'transfer fee' };

const FILTER_LABEL = { stablecoin: 'stablecoin', stocks_off: 'stock, not traded on this chain', market_closed: 'stock, US market closed', network: 'not Base', quote_token: 'quote not USDC/WETH', token_is_usdc_or_weth: 'USDC/WETH itself', liquidity: 'liquidity', volume_24h: '24h volume', pool_age: 'pool age', suspicious_reports: 'suspicious reports', duplicate_token: 'duplicate', already_held: 'held', blocked: 'blocked' };

const VENUE_LABEL = { uniswap: 'Uniswap', kyber: 'KyberSwap', jupiter: 'Jupiter' };

function positionRow(x) {
  const last = x.last || {};
  const ageH = (Date.now() - Date.parse(x.openedAt)) / 3_600_000;
  return row({
    name: `<b>${esc(x.symbol || shortTx(x.token))}</b> held${x.stock || x.source === 'stocks' ? ' · stock' : ''}${x.source === 'manual' ? ' · manual (not chosen by Claude)' : ''}${x.lockedAt ? ` <span class="settle__badge settle__badge--ok">${esc(L('利益確保済み', 'profit locked'))}</span>` : ''}`,
    badge: x.dryRun ? 'paper' : 'live', badgeOk: !x.dryRun,
    cost: last.pnlPct == null ? '—' : `${last.pnlPct >= 0 ? '+' : '−'}${Math.abs(last.pnlPct).toFixed(1)}%`,
    tx: `<a class="settle__tx" href="${x.chain === 'solana' ? 'https://solscan.io/token/' : 'https://basescan.org/token/'}${x.token}" target="_blank" rel="noopener">token</a>`,
    line: facts([`cost ${usdPlain(x.costUsd, 2)}`, `value ${usdPlain(last.valueUsd, 2)} (${VENUE_LABEL[x.venue] || 'Uniswap'} quote${last.at ? `, ${jstTime(last.at)}` : ''})`, `held ${ageH.toFixed(1)}h`,
      x.lockedAt ? `${L('利益確保', 'locked')} ${jstTime(x.lockedAt)}${x.lockedPct != null ? ` (+${x.lockedPct}%)` : ''}` : null,
      x.token2022 && x.token2022.extensions && x.token2022.extensions.length ? `Token-2022: ${x.token2022.extensions.join(', ')}` : null, last.error ? `quote: ${last.error}` : null]),
    bad: !!last.error,
    art: { k: `${L('保有中', 'Held')} · ${chainName(x.chain)}`, big: x.symbol || shortTx(x.token), n: last.pnlPct == null ? '—' : `${last.pnlPct >= 0 ? '+' : '−'}${Math.abs(last.pnlPct).toFixed(1)}%`, tone: last.pnlPct || 0, d: `${usdPlain(x.costUsd, 2)} · ${coverTime(x.openedAt)}` },
  });
}

function selectRow(r) {
  const d = r.decision || {};
  const f = r.filters;
  const drops = f ? Object.entries(f.counts || {}).filter(([, n]) => n).map(([k, n]) => `${FILTER_LABEL[k] || k} ${n}`).join(', ') : '';
  const sellOk = (r.sellability || []).filter((x) => x.ok).length;
  const data = (r.research?.spentUsd || 0) + (r.research?.pendingUsd || 0);
  const llm = d.llm;
  const funnel = [
    r.trending ? `${r.trending.length} trending, ${f ? f.passed : '—'} passed filters` : null,
    r.stocks ? `${r.stocks.seen.length} stocks, ${r.stocks.passed} passed floors` : r.market && !r.market.open ? `stocks skipped: ${r.market.reason}` : null,
    (r.sellability || []).length ? `${sellOk}/${(r.sellability || []).length} sellable` : null,
    `${r.candidates?.length ?? 0} to Claude`,
  ].filter(Boolean);
  const sw = r.swap;
  const swapTx = sw && sw.circle && sw.circle.txHash;
  const what = d.action === 'buy' ? `buy <b>${esc(d.symbol || '')}</b> $${d.sizeUsd}` : 'no buy';
  return row({
    name: `${r.manual ? 'manual' : 'scheduled'} select → ${what}${r.plan && r.plan.forced ? ' · forced by hand, not chosen by Claude' : ''}${r.plan && r.plan.refused ? ` (not sent: ${esc(r.plan.refused)})` : ''}`,
    badge: r.dryRun ? 'dry run' : '', badgeOk: !r.dryRun,
    cost: usdPlain(data, 3),
    tx: swapTx ? txLink(swapTx, 'swap') : '',
    line: facts([jstTime(r.at), ...funnel, ...(drops ? drops.split(', ').map((x) => `− ${x}`) : []),
        llm ? `Claude · ${llm.modelServed || llm.modelRequested}${llm.fallback ? ' (fallback)' : ''}` : null,
        sw && !sw.error && !swapTx ? `${VENUE_LABEL[sw.venue] || 'Uniswap'} ${(sw.quote && sw.quote.route) || ''}, ${sw.permitSigned ? 'signed, ' : ''}not sent` : null]) +
      `<div class="settle__note">${clipped(String(d.action === 'buy' || d.llm ? d.reason || '' : (r.notes || []).slice(-1)[0] || d.reason || ''), 260, r.id ? `/decisions/${jstDay(r.at)}#${encodeURIComponent(r.id)}` : null)}</div>` +
      (sw && sw.error ? reason(`buy: ${sw.error}`) : ''),
    bad: !!(sw && sw.error) || !!(r.errors && r.errors.length),
    art: d.action === 'buy'
      ? { k: `${swapTx ? L('買った', 'Bought') : L('買いの判断', 'Buy decision')} · ${chainName(r.chain)}`, big: d.symbol || '—', n: `$${d.sizeUsd}`, d: coverTime(r.at) }
      : { k: `${L('選定', 'Selection')} · ${chainName(r.chain)}`, big: L('見送り', 'No buy'), n: L(`候補 ${r.candidates?.length ?? 0}`, `${r.candidates?.length ?? 0} candidates`), d: coverTime(r.at), off: true },
  });
}

function exitRow(x) {
  const tx = x.swap && x.swap.circle && x.swap.circle.txHash;
  return row({
    name: `sold <b>${esc(x.symbol || shortTx(x.token))}</b> · ${esc(EXIT_LABEL[x.reason] || x.reason)}${x.position && x.position.source === 'manual' ? ' · bought by hand' : ''}`,
    badge: x.dryRun ? 'paper' : '', badgeOk: !x.dryRun,
    cost: x.realizedUsd == null ? 'failed' : usdSigned(x.realizedUsd, 3),
    tx: tx ? txLink(tx, 'swap') : '',
    line: facts([jstTime(x.at), `cost ${usdPlain(x.position?.costUsd, 2)}`, x.proceedsUsd != null ? `got ${usdPlain(x.proceedsUsd, 2)}` : null, x.pnlPct != null ? `${x.pnlPct >= 0 ? '+' : ''}${x.pnlPct}% at the quote` : null, x.gasUsd ? `gas ${usdPlain(x.gasUsd, 4)}` : null]) +
      ((x.errors || []).length ? reason(x.errors.join('; ')) : ''),
    bad: x.realizedUsd == null,
    art: { k: `${L('売った', 'Sold')} · ${chainName(x.chain)}`, big: x.symbol || shortTx(x.token), n: x.realizedUsd == null ? 'failed' : usdSigned(x.realizedUsd, 2), tone: x.realizedUsd || 0, d: `${EXIT_LABEL[x.reason] || x.reason} · ${coverTime(x.at)}` },
  });
}

function v1Row(r) {
  const t = r.trigger || {};
  const side = t.direction > 0 ? 'USDC→WETH' : 'WETH→USDC';
  const d = r.decision || {};
  const sw = r.swap;
  const a = r.accounting || {};
  const bought = (r.research && r.research.bought) || [];
  let swapLine = '';
  if (sw && sw.error) swapLine = reason(`swap ${sw.side} $${sw.usd}: ${sw.error}`);
  else if (sw && sw.circle && sw.circle.txHash) swapLine = facts([`${sw.side} $${sw.usd}`, sw.fillPriceUsd ? `fill $${sw.fillPriceUsd.toFixed(2)}` : null]);
  else if (sw) swapLine = facts([`dry run · ${sw.side} $${sw.usd}`, (sw.quote && sw.quote.route) || null]);
  return row({
    name: `V1 ${t.manual ? 'manual' : 'swap'} ${side} $${Math.round(t.usd || 0).toLocaleString('en-US')} → <b>${esc(d.action || '—')}</b>${d.sizeUsd ? ` $${d.sizeUsd}` : ''}`,
    badge: r.dryRun ? 'dry run' : '', badgeOk: !r.dryRun,
    cost: usdSigned(a.costsUsd, 4),
    tx: sw && sw.circle && sw.circle.txHash ? txLink(sw.circle.txHash, 'swap') : '',
    line: facts([jstTime(r.at), `data ${usdPlain(a.dataUsd, 3)}`, ...bought.map((b) => `${b.key}: ${b.verdict !== 'as_described' ? b.verdict : b.usedByLlm === false ? 'not used' : 'used'}`)]) +
      `<div class="settle__note">${esc(String(d.reason || '').slice(0, 200))}</div>` + swapLine,
    bad: !!(sw && sw.error),
  });
}

const DATA_ATTR = '<a class="cg-attr" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a> · <a class="cg-attr" href="https://www.nansen.ai/" target="_blank" rel="noopener">Powered by Nansen API</a>';
/** "CoinGecko $0.120 · Nansen $0.480": the data cost per seller. */
const sellerSplit = (m) => {
  const xs = Object.entries(m || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  return xs.length ? xs.map(([k, v]) => `${esc(k)} $${Number(v).toFixed(3)}`).join(' · ') : '';
};

/** One chain's net: the same formula; Base adds V1 (USDC ⇄ WETH on a large swap). */
function chainBlock(label, total, v1, v2, live, allTime) {
  const tone = total.tradeUsd == null ? '' : total.tradeUsd >= 0 ? ' pnl__net--up' : ' pnl__net--down';
  const buys = (v2.buys || 0) + (v1 ? v1.swaps || 0 : 0);
  const exits = Object.entries(v2.exits || {}).map(([k, n]) => `${n} ${EXIT_LABEL[k] || k}`).join(', ');
  return `
    <div class="pnl__side">
      <div class="pnl__label">${esc(label)}${live ? '' : ' · dry run'}${allTime ? esc(L('（全期間）', ' (all time)')) : ''}</div>
      <div class="pnl__net${tone}">${usdSigned(total.tradeUsd, 3)}</div>
      <div class="pnl__sub">${(v2.cycles || 0) + (v1 ? v1.runs || 0 : 0)} cycles · ${buys} ${live ? '' : 'paper '}buy${buys === 1 ? '' : 's'} · ${v2.sells || 0} sold${exits ? ` (${exits})` : ''}</div>
    </div>`;
}

/* The headline is the track record's figure (/api/trading/performance: live, since the start),
   so the top of the page and the track record show the same number. The trades before the
   start (the $1 tests, a manual round trip) are in the all-time figure under it. */
const headline = { events: null, perf: null };
function headlineHtml() {
  const e = headline.events;
  const pf = headline.perf;
  if (!e) return '';
  if (!e.live) {
    const tone = e.tradeUsd == null ? '' : e.tradeUsd >= 0 ? ' pnl__net--up' : ' pnl__net--down';
    return `<div class="pnl__label">${L('売買の損益（dry run・全チェーン）', 'Trading P&L, dry run, all chains')}</div><div class="pnl__net${tone}">${usdSigned(e.tradeUsd, 2)}</div>`;
  }
  const v = pf && pf.started ? pf.tradingPnlUsd : e.tradeUsd;
  const tone = v == null ? '' : v >= 0 ? ' pnl__net--up' : ' pnl__net--down';
  const label = pf && pf.started
    ? L(`売買の損益（本番・全チェーン・${when(pf.since)} から）`, `Trading P&L, live, all chains, since ${when(pf.since)}`)
    : L('売買の損益（本番・全チェーン）', 'Trading P&L, live, all chains');
  const allTime = pf && pf.started && e.tradeUsd != null
    ? `<div class="pnl__sub">${esc(L(`起点より前の試験の売買も含めた全期間：${usdSigned(e.tradeUsd, 2)}`, `All time, with the trades before the start: ${usdSigned(e.tradeUsd, 2)}`))}</div>`
    : '';
  return `<div class="pnl__label">${label}</div><div class="pnl__net${tone}">${usdSigned(v, 2)}</div>${allTime}`;
}
/** One chain's row from the track record: the same trades as the headline (live, since the start). */
function perfChainBlock(label, pf, chain) {
  const g = (pf.byChainKind || []).filter((x) => x.chain === chain);
  if (!g.length && !(pf.costsByChain || {})[chain]) return '';
  const sum = (f) => g.reduce((a, x) => a + (x[f] || 0), 0);
  const v = sum('realizedUsd') + sum('unrealizedUsd');
  const tone = v >= 0 ? ' pnl__net--up' : ' pnl__net--down';
  const cycles = ((pf.costsByChain || {})[chain] || {}).cycles ?? 0;
  const trades = sum('trades');
  return `
    <div class="pnl__side">
      <div class="pnl__label">${esc(label)}</div>
      <div class="pnl__net${tone}">${usdSigned(v, 3)}</div>
      <div class="pnl__sub">${esc(L(`${cycles} 回の選定 · ${trades} 件購入 · ${sum('closed')} 件売却`, `${cycles} cycles · ${trades} buy${trades === 1 ? '' : 's'} · ${sum('closed')} sold`))}</div>
    </div>`;
}
function paintHeadline() {
  const e = headline.events;
  const pf = headline.perf;
  const el = document.getElementById('pnl-headline');
  if (el) el.innerHTML = headlineHtml();
  const ch = document.getElementById('pnl-chains');
  if (!e || !ch) return;
  // Live and started: every figure in the card is the track record's (live, since the start).
  // Otherwise the events' figures, each marked "all time" on the screen.
  if (e.live && pf && pf.started && pf.full) {
    ch.innerHTML = perfChainBlock('Base', pf.full, 'base') + perfChainBlock('Solana', pf.full, 'solana');
    const t = pf.full.totals;
    setStats('trading-stats', [
      [String(t.open), L('保有中', 'Held'), 'Tokens held now (live), all chains'],
      [String(t.trades), L('購入（開始以降）', 'Bought (since the start)'), 'Live buys since the start, all chains'],
      [String(t.closed), L('売却（開始以降）', 'Sold (since the start)'), 'By take profit, profit lock, stop loss, expiry or a manual request'],
    ]);
  } else {
    ch.innerHTML = e.chainsHtml();
    setStats('trading-stats', e.stats);
  }
}

async function loadTrading() {
  const list = document.getElementById('trading-list');
  const box = document.getElementById('trading-pnl');
  if (!list || !box) return;
  try {
    const res = await fetch('/api/events');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const p = await res.json();
    const runs = p.runs || [];
    const pnl = p.pnl || {};
    const tk = p.tokens || { pnl: { live: {}, paper: {} }, total: { live: {}, paper: {} }, positions: [], selects: [], exits: [] };
    const v1 = { live: pnl.live || {}, paper: pnl.paper || {} };
    const chains = tk.chains || { base: { pnl: tk.pnl, total: tk.total } };
    const all = tk.all || tk.total;
    const sol = chains.solana || null;
    const cyc = (k) => (v1[k].runs || 0) + Object.values(chains).reduce((a, c) => a + ((c.pnl && c.pnl[k] && c.pnl[k].cycles) || 0), 0);
    // The headline is the live net once anything ran live; until then the dry runs', marked as such.
    const live = cyc('live') > 0 || !cyc('paper');
    const k = live ? 'live' : 'paper';
    const chainOf = (x) => x.chain || 'base';
    const h = p.wallets && p.wallets.holdings ? p.wallets.holdings : {};
    const walletLine = p.wallets && p.wallets.x402
      ? `<div class="pnl__wallets mono">${[
          /^0x[0-9a-fA-F]{40}$/.test(p.wallets.x402)
            ? `Base <a class="settle__tx" href="https://basescan.org/address/${p.wallets.x402}" target="_blank" rel="noopener">${esc(shortTx(p.wallets.x402))}</a>${h.x402 ? ` ${bal(h.x402.usdc, 2)} USDC · ${bal(h.x402.eth, 5)} ETH` : ''}`
            : null,
          p.wallets.solana ? `Solana <a class="settle__tx" href="https://solscan.io/account/${p.wallets.solana}" target="_blank" rel="noopener">${esc(shortTx(p.wallets.solana))}</a>${h.solana ? ` ${bal(h.solana.usdc, 2)} USDC · ${bal(h.solana.sol, 4)} SOL` : ''}` : null,
          'each keeps $5 USDC',
        ].filter(Boolean).join(' · ')}</div>`
      : '';
    const pos = tk.positions || [];
    const allExits = tk.exits || [];
    headline.events = {
      live,
      tradeUsd: all[k].tradeUsd,
      chainsHtml: () => `${chainBlock('Base', chains.base.total[k], v1[k], chains.base.pnl[k], live, true)}${sol ? chainBlock('Solana', sol.total[k], null, sol.pnl[k], live, true) : ''}`,
      stats: [
        [String(pos.filter((x) => !x.dryRun).length), L('保有中（全期間）', 'Held (all time)'), 'Tokens held now (live), all chains'],
        [String(Object.values(chains).reduce((a, c) => a + ((c.pnl.live.buys || 0) + (c.pnl.paper.buys || 0)), 0)), L('購入（全期間・dry run 含む）', 'Bought (all time, with dry runs)'), 'Live and paper, all chains'],
        [String(allExits.filter((x) => x.realizedUsd != null).length), L('売却（全期間）', 'Sold (all time)'), 'By take profit, profit lock, stop loss, expiry or a manual request'],
      ],
    };
    box.innerHTML = `
      <div class="pnl__side pnl__side--main" id="pnl-headline"></div>
      <div class="pnl__chains" id="pnl-chains"></div>` + walletLine;
    paintHeadline();
    const last = tk.selects && tk.selects[0];
    document.getElementById('trading-when').innerHTML = `${esc(last ? jstTime(last.at) : runs[0] ? jstTime(runs[0].at) : 'not started')} · ${DATA_ATTR}`;
    const parts = [];
    const newest = (xs, at) => xs.slice().sort((a, b) => Date.parse(at(b)) - Date.parse(at(a)));
    const held = newest(pos, (x) => x.openedAt);
    const sels = newest(tk.selects || [], (x) => x.at);
    if (held.length) parts.push(group('Held'), ...held.filter((x) => !x.dryRun).map(positionRow), ...held.filter((x) => x.dryRun).map(positionRow));
    if (allExits.length) parts.push(group('Sold'), ...newest(allExits, (x) => x.at).slice(0, 30).map(exitRow));
    if (sels.length) parts.push(group('Selections'), ...sels.slice(0, 32).map(selectRow));
    if (runs.length) parts.push(group('V1: WETH swaps'), ...runs.slice(0, 10).map(v1Row));
    if (!parts.length) {
      list.innerHTML = empty('No runs yet. It starts in dry-run mode (buys the data, asks Claude, quotes and signs, sends nothing).');
      return;
    }
    list.innerHTML = parts.join('') + note('Trading P&amp;L = realized on sells + unrealized (each held token quoted back to USDC where it was bought — Uniswap or KyberSwap on Base, Jupiter on Solana — refreshed every 5 minutes). The costs of the trial (x402 data, gas, Claude) are counted apart, in the track record. Sells are made by code, not Claude: +20% take profit, −5% stop loss, or after 48 hours; once a token has been up 10% in two checks in a row, it is sold at +5% or below instead of −5% (profit lock); tokenized stocks +5%, −3% or after 5 US trading days, and only the stop loss while the US market is closed (new stock buys wait for the open). Dry runs: paper fills from the quote, paper gas from its estimate; their data and Claude costs are real. Market data: ' + DATA_ATTR + '.');
  } catch (e) { list.innerHTML = empty(`Could not load (${e})`); }
}
loadTrading();

/* ── Track record (運用成績): /api/trading/performance ──────────────────────
   From the moment the $50 / $100 caps went live; earlier live trades and dry
   runs are not mixed in. Autonomous (Claude's pick) and manual apart. */
const KIND_LABEL = { base_stock: () => L('株式トークン', 'Tokenized stocks'), xstock: () => 'xStocks', trending: () => L('トレンド銘柄', 'Trending tokens') };
const SOURCE_LABEL = { trending: () => L('トレンド', 'Trending'), major: () => L('主要銘柄', 'Major tokens'), stocks: () => L('株式トークン', 'Tokenized stocks'), xstocks: () => 'xStocks', tracked: () => L('追跡トレーダー', 'Tracked traders'), netflow: () => L('Smart Money 流入', 'Smart Money inflow'), manual: () => L('手動指定', 'Manual') };
const REASON_LABEL = { take_profit: () => L('利確', 'take profit'), profit_lock: () => L('利益確保', 'profit lock'), stop_loss: () => L('損切り', 'stop loss'), expiry: () => L('期限', 'expiry'), manual: () => L('手動', 'manual'), transfer_fee: () => L('送金手数料', 'transfer fee'), paused: () => L('一時停止', 'paused') };
const sgn = (v, d = 2) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + '$' + Math.abs(v).toFixed(d));
const tone = (v) => (v == null || v === 0 ? '' : v > 0 ? ' perf--up' : ' perf--down');
const chainName = (c) => (c === 'solana' ? 'Solana' : 'Base');
const when = (iso) => (iso ? jstTime(iso) : '—');

/** Claude's claims, each with the data it cites: seller, id, value, and the payment behind it. */
function claimsHtml(x) {
  const ev = new Map((x.evidence || []).map((e) => [e.id, e]));
  if (!(x.claims || []).length) return esc(x.reason || '');
  return (x.claims || []).map((c) => {
    const cites = (c.citations || []).map((ci) => {
      const e = ev.get(ci.id) || {};
      const pay = e.paid === 'computed' ? L('AA の計算', 'computed') : e.tx ? `<a class="settle__tx" href="${txUrl(e.tx)}" target="_blank" rel="noopener">${esc(L('決済', 'paid'))} ↗</a>` : e.paid === 'free' ? L('無料', 'free') : '';
      return `<li class="perf__cite"><span class="tag">${esc(e.seller || '?')}</span> <code>${esc(ci.id)}</code> = ${esc(ci.value)} ${pay}</li>`;
    }).join('');
    return `<div class="perf__claim">${esc(c.claim)}${cites ? `<details class="perf__more"><summary>${esc(L(`引用したデータ ${c.citations.length} 件`, `${c.citations.length} cited ${c.citations.length === 1 ? 'value' : 'values'}`))}</summary><ul class="perf__cites">${cites}</ul></details>` : ''}</div>`;
  }).join('');
}

async function loadPerf() {
  const body = document.getElementById('perf-body');
  const head = document.getElementById('perf-since');
  const title = document.getElementById('perf-title');
  if (!body) return;
  if (title) title.textContent = L('運用成績', 'Track record');
  try {
    const res = await fetch('/api/trading/performance');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const p = await res.json();
    const t = p.totals;
    headline.perf = { started: !!p.started, since: p.since, tradingPnlUsd: p.tradingPnlUsd ?? (t.realizedUsd + t.unrealizedUsd), full: p };
    paintHeadline();
    if (head) head.textContent = p.since ? L(`${when(p.since)} から（本番・上限 $${p.caps?.buyMaxUsd}/回・合計 $${p.caps?.heldMaxUsd}）`, `since ${when(p.since)} (live, $${p.caps?.buyMaxUsd} a buy, $${p.caps?.heldMaxUsd} held)`) : L('未開始', 'not started');
    if (!p.started) {
      body.innerHTML = `<p class="empty">${esc(L('両方のチェーンが本番になった時点から数え始めます。', 'Counting starts when both chains run live.'))}</p>`;
      return;
    }
    const stat = (n, l, cls = '') => `<div class="stat"><span class="stat__n${cls}">${n}</span><span class="stat__l">${esc(l)}</span></div>`;
    const tally = (x) => `${x.trades} ${L('件', x.trades === 1 ? 'trade' : 'trades')} · ${L('勝ち', 'won')} ${x.wins} · ${L('負け', 'lost')} ${x.losses}${x.open ? ` · ${L('保有中', 'open')} ${x.open}` : ''}`;
    const trading = p.tradingPnlUsd ?? (t.realizedUsd + t.unrealizedUsd);
    const stats = [
      stat(sgn(trading), L('売買の損益', 'Trading P&L'), tone(trading)),
      stat(sgn(t.realizedUsd), L('実現損益', 'Realized'), tone(t.realizedUsd)),
      stat(sgn(t.unrealizedUsd), L('含み損益', 'Unrealized'), tone(t.unrealizedUsd)),
      stat(String(t.trades), L('売買の件数', 'Trades')),
      stat(sgn(t.pnlPerTradeUsd, 3), L('売買 1 回の損益', 'P&L per trade'), tone(t.pnlPerTradeUsd)),
      ...(p.morpho ? [stat(sgn(t.morphoInterestUsd, 4), L('Morpho の利息', 'Morpho interest'), tone(t.morphoInterestUsd))] : []),
    ].join('');
    const costLine = `<p class="perf__line">${esc(L('実証の費用（売買の損益とは別に集計）', 'Costs of the trial (counted apart from the trading P&L)'))}: ${esc(L('データ', 'data'))} $${t.dataUsd.toFixed(2)}${sellerSplit(t.dataBySellerUsd) ? ` (${sellerSplit(t.dataBySellerUsd)})` : ''} · ${esc(L('AI の利用料', 'AI'))} $${t.claudeUsd.toFixed(2)} · ${esc(L('ガス', 'gas'))} $${t.gasUsd.toFixed(3)}</p>`;
    const rows = p.byChainKind.map((g) => `<tr><td>${chainName(g.chain)}</td><td>${esc(KIND_LABEL[g.kind]())}</td><td class="num">${g.trades}</td><td class="num">${g.wins} / ${g.losses}</td><td class="num${tone(g.realizedUsd)}">${sgn(g.realizedUsd)}</td><td class="num${tone(g.unrealizedUsd)}">${sgn(g.unrealizedUsd)}</td></tr>`).join('');
    const group = rows
      ? `<table class="perf__table"><thead><tr><th>${L('チェーン', 'Chain')}</th><th>${L('対象', 'Kind')}</th><th class="num">${L('件数', 'Trades')}</th><th class="num">${L('勝ち / 負け', 'Won / lost')}</th><th class="num">${L('実現', 'Realized')}</th><th class="num">${L('含み', 'Unrealized')}</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="empty">${esc(L('まだ売買はありません。', 'No trades yet.'))}</p>`;
    const srcRows = (p.bySource || []).map((g) => `<tr><td>${esc((SOURCE_LABEL[g.source] || (() => g.source))())}</td><td class="num">${g.trades}</td><td class="num">${g.wins} / ${g.losses}</td><td class="num${tone(g.realizedUsd)}">${sgn(g.realizedUsd)}</td><td class="num${tone(g.unrealizedUsd)}">${sgn(g.unrealizedUsd)}</td></tr>`).join('');
    const bySource = srcRows
      ? `<table class="perf__table"><thead><tr><th>${L('候補の出どころ', 'Source')}</th><th class="num">${L('件数', 'Trades')}</th><th class="num">${L('勝ち / 負け', 'Won / lost')}</th><th class="num">${L('実現', 'Realized')}</th><th class="num">${L('含み', 'Unrealized')}</th></tr></thead><tbody>${srcRows}</tbody></table>`
      : '';
    const link = (u, label) => (u ? `<a class="settle__tx" href="${esc(u)}" target="_blank" rel="noopener">${esc(label)} ↗</a>` : '');
    const list = p.trades.length ? `<ul class="settle">${p.trades.map((x) => row({
      name: `<b>${esc(x.symbol || x.token.slice(0, 8))}</b> · ${chainName(x.chain)} · ${esc((SOURCE_LABEL[x.source] || KIND_LABEL[x.kind])())}${x.autonomous ? '' : ` · <span class="tag">${esc(L('手動指定', 'manual'))}</span>`}${x.usedNansen ? ' · <span class="tag">Nansen</span>' : ''}${x.usedEdinet ? ' · <span class="tag">SEC</span>' : ''}`,
      cost: `${sgn(x.pnlUsd)}${x.pnlPct == null ? '' : ` (${x.pnlPct > 0 ? '+' : ''}${x.pnlPct}%)`}`,
      tx: `${link(x.buyTxUrl, L('買い', 'buy'))} ${link(x.sellTxUrl, L('売り', 'sell'))}`,
      line: facts([when(x.boughtAt), `${L('買い', 'buy')} $${x.buyUsd.toFixed(2)}`, x.sellUsd == null ? L('保有中', 'open') : `${L('売り', 'sell')} $${x.sellUsd.toFixed(2)}`, x.exitReason ? (REASON_LABEL[x.exitReason] || (() => x.exitReason))() : null]) + `<div class="perf__why">${claimsHtml(x)}</div>`,
      art: { k: `${x.sellUsd == null ? L('保有中', 'Open') : L('決済済み', 'Closed')} · ${chainName(x.chain)}`, big: x.symbol || x.token.slice(0, 8), n: sgn(x.pnlUsd), tone: x.pnlUsd || 0, d: `$${x.buyUsd.toFixed(2)} · ${coverTime(x.boughtAt)}` },
    })).join('')}</ul>` : '';
    const pc = (p.perCycle || []).slice(-14);
    const perCycle = pc.length
      ? `<h4 class="perf__sub-title">${esc(L('1 回の判断あたりの Claude 代とデータ代', 'Claude and data per decision'))}</h4><div class="perf__scroll"><table class="perf__table"><thead><tr><th>${L('日付 (JST)', 'Day (JST)')}</th><th>${L('チェーン', 'Chain')}</th><th class="num">${L('選定', 'Cycles')}</th><th class="num">${L('判断', 'Decisions')}</th><th class="num">${L('渡した候補', 'Candidates given')}</th><th class="num">${L('入力トークン / 判断', 'Input tokens / decision')}</th><th class="num">${L('出し直し率', 'Retry rate')}</th><th class="num">${L('Claude / 判断', 'Claude / decision')}</th><th class="num">${L('データ / 判断', 'Data / decision')}</th></tr></thead><tbody>${pc.map((g) => `<tr><td class="mono">${esc(g.day)}</td><td>${chainName(g.chain)}</td><td class="num">${g.cycles}</td><td class="num">${g.decisions}</td><td class="num">${g.candidatesGiven == null ? '—' : g.candidatesGiven}</td><td class="num">${g.inputTokensPerDecision == null ? '—' : g.inputTokensPerDecision.toLocaleString('en-US')}</td><td class="num">${g.retryRate == null ? '—' : Math.round(g.retryRate * 100) + '%'}</td><td class="num">${g.claudePerDecisionUsd == null ? '—' : '$' + g.claudePerDecisionUsd.toFixed(3)}</td><td class="num">${g.dataPerDecisionUsd == null ? '—' : '$' + g.dataPerDecisionUsd.toFixed(3)}</td></tr>`).join('')}</tbody></table></div>`
      : '';
    const mo = p.morpho;
    const morphoLine = mo
      ? `<p class="perf__line">${esc(L(
          `待機中の USDC（Base）：Morpho の ${mo.vault ? mo.vault.name : 'vault'} に預け入れ $${mo.depositedUsd.toFixed(2)}・引き出し $${mo.withdrawnUsd.toFixed(2)}・いまの残高 ${mo.assetsUsd == null ? '—' : '$' + mo.assetsUsd.toFixed(2)}・利息 ${mo.interestUsd == null ? '—' : sgn(mo.interestUsd, 4)}${mo.apy == null ? '' : `・APY ${(mo.apy * 100).toFixed(2)}%`}`,
          `Idle USDC (Base) in Morpho's ${mo.vault ? mo.vault.name : 'vault'}: deposited $${mo.depositedUsd.toFixed(2)}, withdrawn $${mo.withdrawnUsd.toFixed(2)}, now ${mo.assetsUsd == null ? '—' : '$' + mo.assetsUsd.toFixed(2)}, interest ${mo.interestUsd == null ? '—' : sgn(mo.interestUsd, 4)}${mo.apy == null ? '' : `, APY ${(mo.apy * 100).toFixed(2)}%`}`
        ))}</p>`
      : '';
    const cf = p.citationFailures || { decisions: 0, firstAttempt: 0, secondAttempt: 0, byKind: {} };
    const KIND = { uncited_number: L('引用のない数字', 'uncited number'), unknown_id: L('存在しない ID', 'unknown id'), value_mismatch: L('値の食い違い', 'value mismatch'), no_citation: L('引用なし', 'no citation'), no_non_price_citation: L('価格以外の引用なし', 'no non-price citation') };
    const cfLine = `${esc(L(`引用の照合：照合した判断 ${cf.decisions} 回のうち、1 回目で外れた ${cf.firstAttempt} 回、出し直しでも外れて見送った ${cf.secondAttempt} 回`, `Citation check: of ${cf.decisions} decisions checked, ${cf.firstAttempt} failed the first time and ${cf.secondAttempt} again after the retry (not bought)`))}${Object.keys(cf.byKind).length ? ` (${Object.entries(cf.byKind).map(([k, n]) => `${esc(KIND[k] || k)} ${n}`).join(' · ')})` : ''}`;
    const declined = (p.declined || []).length
      ? `<h4 class="perf__sub-title">${esc(L('買わなかった判断', 'Decisions that bought nothing'))}</h4><ul class="settle">${p.declined.map((x) => row({
        name: `${chainName(x.chain)} · ${esc(x.action)}${x.citationCheck && x.citationCheck.retried ? ` · ${esc(L('出し直しあり', 'retried'))}` : ''}`,
        line: facts([when(x.at)]) + `<div class="perf__why">${claimsHtml(x)}</div>`,
        art: { k: `${L('判断', 'Decision')} · ${chainName(x.chain)}`, big: L('見送り', 'No buy'), n: L(`根拠 ${(x.evidence || []).length}`, `${(x.evidence || []).length} data points`), d: coverTime(x.at), off: true },
      })).join('')}</ul>`
      : '';
    body.innerHTML = `
      <div class="stats perf__stats">${stats}</div>
      <p class="perf__line">${esc(L('自律（Claude の判断）', 'Autonomous (Claude)'))}: ${esc(tally(p.autonomous))} · ${esc(L('実現', 'realized'))} ${sgn(p.autonomous.realizedUsd)} · ${esc(L('含み', 'unrealized'))} ${sgn(p.autonomous.unrealizedUsd)}<br>
      ${esc(L('手動指定', 'Manual'))}: ${esc(tally(p.manual))} · ${esc(L('実現', 'realized'))} ${sgn(p.manual.realizedUsd)} · ${esc(L('含み', 'unrealized'))} ${sgn(p.manual.unrealizedUsd)}<br>
      ${esc(L(`判断 ${t.decisions} 回（選定 ${t.cycles} 回）`, `${t.decisions} decisions (${t.cycles} cycles)`))}${p.byEvidence ? `<br>${esc(L('判断の根拠', 'Resting on'))}: Nansen ${esc(tally(p.byEvidence.nansen))} · ${esc(L('SEC 開示（EDINET402）', 'SEC filings (EDINET402)'))} ${esc(tally(p.byEvidence.edinet))}` : ''}</p>
      <p class="perf__line">${cfLine}</p>
      <p class="perf__line">${DATA_ATTR}</p>
      ${group}
      ${bySource}
      ${list}
      ${declined}
      ${perCycle}
      ${morphoLine}
      ${costLine}
      <p class="settle__note">${esc(L(
        `売買の損益 = 実現損益 + 含み損益（保有中の銘柄を売るときの見積りで評価、5 分ごとに更新）。起点より前の本番の売買（${p.earlier.trades} 件、実現 ${sgn(p.earlier.realizedUsd, 4)}）と dry-run は含めません。`,
        `Trading P&L = realized + unrealized (each open position valued at its sell quote, refreshed every 5 minutes). Live trades before the start (${p.earlier.trades}, realized ${sgn(p.earlier.realizedUsd, 4)}) and dry runs are not included.`))} ${esc(L('JSON:', 'JSON:'))} <a class="settle__tx" href="/api/trading/performance" target="_blank" rel="noopener">/api/trading/performance</a> · ${esc(L('判断の記録（判断ごとに公開）:', 'Every decision as it happens:'))} <a class="settle__tx" href="/decisions" target="_blank" rel="noopener">/decisions</a> (<a class="settle__tx" href="/decisions/feed.json" target="_blank" rel="noopener">JSON Feed</a> · <a class="settle__tx" href="/decisions/feed.xml" target="_blank" rel="noopener">RSS</a>)</p>`;
    body.querySelectorAll('ul.settle').forEach(coverFlow);
  } catch (e) {
    body.innerHTML = `<p class="empty">${esc(L(`読み込めなかった (${e})`, `Could not load (${e})`))}</p>`;
  }
}
loadPerf();

/* ── Scroll: solid nav, active section, reveal ──────────────────────────── */
const nav = document.getElementById('nav');
const onScroll = () => nav?.classList.toggle('is-solid', window.scrollY > 24);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();

const reveals = document.querySelectorAll('.reveal');
if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => entries.forEach((en) => {
    if (en.isIntersecting) { en.target.classList.add('is-in'); io.unobserve(en.target); }
  }), { rootMargin: '0px 0px -8% 0px' });
  reveals.forEach((el) => io.observe(el));
  const navLinks = [...document.querySelectorAll('.nav__links a')];
  const spy = new IntersectionObserver((entries) => entries.forEach((en) => {
    if (!en.isIntersecting) return;
    navLinks.forEach((a) => a.classList.toggle('is-active', a.getAttribute('href') === '#' + en.target.id));
  }), { rootMargin: '-45% 0px -50% 0px' });
  document.querySelectorAll('main .sec').forEach((s) => spy.observe(s));
} else {
  reveals.forEach((el) => el.classList.add('is-in'));
}

/* ── Menu ───────────────────────────────────────────────────────────────── */
const menu = document.getElementById('menu');
const openBtn = document.getElementById('menu-open');
const closeBtn = document.getElementById('menu-close');
const backdrop = document.getElementById('menu-backdrop');
const links = menu ? menu.querySelectorAll('.menu__link') : [];

function setMenu(open) {
  if (!menu || !openBtn) return;
  menu.classList.toggle('is-open', open);
  openBtn.setAttribute('aria-expanded', String(open));
  if (open) closeBtn?.focus({ preventScroll: true });
  else openBtn.focus({ preventScroll: true });
}

openBtn?.addEventListener('click', () => setMenu(true));
closeBtn?.addEventListener('click', () => setMenu(false));
backdrop?.addEventListener('click', () => setMenu(false));
links.forEach((link) => link.addEventListener('click', () => setMenu(false)));

/* ── Endpoints overlay ──────────────────────────────────────────────────── */
const sheet = document.getElementById('endpoints');
const sheetOpen = document.getElementById('endpoints-open');
const sheetClose = document.getElementById('endpoints-close');
const sheetBackdrop = document.getElementById('endpoints-backdrop');

let samplesLoaded = false;

function setSheet(open) {
  if (!sheet || !sheetOpen) return;
  sheet.classList.toggle('is-open', open);
  sheetOpen.setAttribute('aria-expanded', String(open));
  if (open) {
    // Fetch the captured responses the first time the catalog is opened.
    if (!samplesLoaded) {
      samplesLoaded = true;
      loadSamples();
    }
    sheetClose?.focus({ preventScroll: true });
  } else {
    sheetOpen.focus({ preventScroll: true });
  }
}

sheetOpen?.addEventListener('click', () => setSheet(true));
sheetClose?.addEventListener('click', () => setSheet(false));
sheetBackdrop?.addEventListener('click', () => setSheet(false));

// The menu's Endpoints entry hands off to the same overlay.
document.querySelectorAll('[data-open-endpoints]').forEach((el) =>
  el.addEventListener('click', (e) => {
    e.preventDefault();
    setMenu(false);
    setSheet(true);
  })
);

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (sheet?.classList.contains('is-open')) setSheet(false);
  else if (menu?.classList.contains('is-open')) setMenu(false);
});
