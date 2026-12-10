/* Swings: build a setup on the chart, manage it while it is open, review it
 * once it is closed. Price alerts go out through ntfy from the runner.
 *
 * Data: daily candles are built on a GitHub runner for the symbols listed in
 * data/alerts.json (Nasdaq refuses browsers) and read same-origin from
 * data/candles/. Prices come from data/tickers.json every 15 minutes, or
 * from Finnhub every minute when a key is set.
 */
'use strict';

/* ================================================================= utils */
const $ = (s, r = document) => r.querySelector(s);

const K = {
  setups: 'sw_setups', trades: 'sw_trades', alerts: 'sw_alerts',
  lines: 'sw_lines', recent: 'sw_recent', theme: 'sw_theme', watchlist: 'sw_watchlist',
  range: 'sw_range', rsi: 'sw_rsi', dirty: 'sw_dirty', synced: 'sw_synced',
  // Carried over from the previous app: the token, the risk settings, the key.
  risk: 'sa_risk', gh: 'sa_gh', api: 'sa_api',
  // Device sync: the encryption key, and the state as last agreed with the other device.
  skey: 'sw_skey', sbase: 'sw_sbase',
  mas: 'sw_mas', draws: 'sw_draws'
};
const OLD_KEYS = ['sa_alerts', 'sa_snap', 'sa_trades', 'sa_setups', 'sa_watch',
                  'sa_folds', 'sa_dirty', 'sa_guide'];

const store = {
  get(k, d) {
    try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); }
    catch (e) { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); }
    catch (e) { toast('אין מקום לשמור במכשיר'); }
  }
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function fmt(v, d = 2) {
  if (v == null || !isFinite(v)) return '—';
  return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
const usd = v => (v == null || !isFinite(v)) ? '—' : (v < 0 ? '−$' : '$') + fmt(Math.abs(v));
const signed = v => (v == null || !isFinite(v)) ? '—'
  : (v > 0 ? '+' : v < 0 ? '−' : '') + '$' + fmt(Math.abs(v));
const rFmt = v => (v == null || !isFinite(v)) ? '—'
  : (v > 0 ? '+' : v < 0 ? '−' : '') + fmt(Math.abs(v), 1) + 'R';
const pctFmt = (v, d = 1) => (v == null || !isFinite(v)) ? '—'
  : (v > 0 ? '+' : v < 0 ? '−' : '') + fmt(Math.abs(v), d) + '%';
const cls = v => v > 0 ? 'up' : v < 0 ? 'down' : '';
const r2 = v => Math.round(v * 100) / 100;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const ltr = s => '<span class="ltr">' + s + '</span>';
const ltrT = s => '\u2066' + s + '\u2069';      // the same for plain text (toasts)
const pad = n => String(n).padStart(2, '0');
const isoDay = (d = new Date()) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const dayMs = s => Date.parse(s + 'T12:00:00');
const daysBetween = (a, b) => Math.round((dayMs(b) - dayMs(a)) / 864e5);
function heDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return +d + '.' + +m + (+y !== new Date().getFullYear() ? '.' + y.slice(2) : '');
}
let lastId = 0;
function uid() { lastId = Math.max(Date.now(), lastId + 1); return lastId; }
function num(el) {
  const v = parseFloat(String(el && el.value || '').replace(/[,$\s]/g, ''));
  return isFinite(v) ? v : NaN;
}

/* iOS has no vibrate API, but toggling a native switch control plays the
   system selection haptic (iOS 18+). Only works inside a user gesture. */
let HAPTIC_SW = null;
function haptic(ms = 8) {
  try {
    if (navigator.vibrate) { navigator.vibrate(ms); return; }
    if (!HAPTIC_SW) {
      HAPTIC_SW = document.createElement('label');
      HAPTIC_SW.setAttribute('aria-hidden', 'true');
      HAPTIC_SW.style.display = 'none';
      HAPTIC_SW.innerHTML = '<input type="checkbox" switch tabindex="-1">';
      document.body.appendChild(HAPTIC_SW);
    }
    HAPTIC_SW.click();
  } catch (e) {}
}

let toastT = 0;
/* action: { label, fn } adds a button, e.g. Undo, and keeps the toast up longer. */
function toast(msg, action) {
  const el = $('#toast');
  el.textContent = '';
  const t = document.createElement('span');
  t.textContent = msg;
  el.appendChild(t);
  if (action) {
    const b = document.createElement('button');
    b.className = 'toast-act';
    b.textContent = action.label;
    b.onclick = () => { clearTimeout(toastT); el.classList.remove('show'); haptic(8); action.fn(); };
    el.appendChild(b);
  }
  el.classList.toggle('has-act', !!action);
  el.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('show'), action ? 5000 : 2400);
}

/* Stops a second tap landing while the first is still being handled. */
function busy(btn, ms = 700) {
  if (!btn || btn.disabled) return !!btn;
  btn.disabled = true;
  setTimeout(() => { btn.disabled = false; }, ms);
  return false;
}

/* Irreversible actions take two taps on the same button: the first relabels
   it, the second acts. Disarms itself after three seconds. */
let ARMED = null;
function confirmTap(btn, label) {
  if (ARMED && ARMED.btn === btn) { clearTimeout(ARMED.t); ARMED = null; return true; }
  if (ARMED) ARMED.reset();
  const html = btn.innerHTML;
  btn.classList.add('confirm');
  btn.textContent = label;
  const reset = () => {
    btn.classList.remove('confirm');
    btn.innerHTML = html;
    if (ARMED && ARMED.btn === btn) ARMED = null;
  };
  ARMED = { btn, reset, t: setTimeout(reset, 3000) };
  haptic(6);
  return false;
}

function getJson(url, ms = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .finally(() => clearTimeout(timer));
}

/* ================================================================= model */
let SETUPS = store.get(K.setups, []);
const SETUPS_OFF = SETUPS.filter(s => s.alert === false).length;   // synced on at boot
let TRADES = store.get(K.trades, []);
let ALERTS = store.get(K.alerts, []);     // manual: {id, s, p, d}
let LINES = store.get(K.lines, {});       // {SYM: [{id, p}]}
let RECENT = store.get(K.recent, {});     // {SYM: lastOpened}
let WATCHLIST = store.get(K.watchlist, []);   // [SYM, ...] persisted watchlist

function saveSetups() { store.set(K.setups, SETUPS); changed(); }
function saveTrades(quiet) { store.set(K.trades, TRADES); if (!quiet) changed(); else queueState(); }
function saveAlerts() { store.set(K.alerts, ALERTS); changed(); }
function saveLines() { store.set(K.lines, LINES); queueState(); }
let DRAWS = store.get(K.draws, {});       // {SYM: [{id, k: 'trend'|'ray', a: {t, o, p}, b}]}
function saveDraws() { store.set(K.draws, DRAWS); queueState(); }
const MA_DEFAULT = { on: ['e21', 's50', 's200'], hi: [] };
let MASET = store.get(K.mas, MA_DEFAULT);
function changed() { queueSync(); queueState(); paintDot(); }

function riskCfg() {
  const r = store.get(K.risk, {}) || {};
  return { acct: +r.acct || 0, pct: +r.pct || 0 };
}
const openTrades = () => TRADES.filter(t => t.status !== 'closed');
const closedTrades = () => TRADES.filter(t => t.status === 'closed')
  .sort((a, b) => (b.closed || '').localeCompare(a.closed || '') || b.id - a.id);
const findTrade = id => TRADES.find(t => t.id === id);
const findSetup = id => SETUPS.find(s => s.id === id);

const riskPS = t => t.entry - t.stop0;                       // initial R per share
const soldQty = t => (t.exits || []).reduce((a, e) => a + (e.q || 0), 0);
const openQty = t => t.qty ? Math.max(0, t.qty - soldQty(t)) : null;
const realized = t => (t.exits || []).reduce((a, e) => a + (e.q || 0) * (e.p - t.entry), 0);

/* Position size from the risk settings, capped at what the account can buy. */
function autoQty(entry, stop) {
  const c = riskCfg();
  const per = entry - stop;
  if (!c.acct || !c.pct || !(per > 0)) return null;
  const q = Math.min(Math.floor(c.acct * c.pct / 100 / per), Math.floor(c.acct / entry));
  return q > 0 ? q : null;
}

function tradeNow(t) {
  const p = priceOf(t.s);
  const R = riskPS(t);
  if (p == null) return { p: null };
  if (t.qty) {
    const total = realized(t) + openQty(t) * (p - t.entry);
    return { p, total, r: total / (t.qty * R) };
  }
  return { p, r: (p - t.entry) / R, pc: (p / t.entry - 1) * 100 };
}

function closedResult(t) {
  const R = riskPS(t);
  const ex = t.exits || [];
  if (t.qty && soldQty(t) > 0) {
    const v = realized(t);
    return { usd: v, r: v / (t.qty * R), exit: ex.reduce((a, e) => a + e.q * e.p, 0) / soldQty(t) };
  }
  const last = ex.length ? ex[ex.length - 1].p : t.entry;
  return { usd: null, r: (last - t.entry) / R, exit: last };
}

function createTrade(o) {
  const t = {
    id: uid(), s: o.s, entry: o.entry, stop0: o.stop, stop: o.stop,
    target: o.target || null, qty: o.qty || null,
    opened: o.opened || isoDay(), tag: o.tag || '', note: o.note || '',
    stops: [{ d: o.opened || isoDay(), p: o.stop }], exits: [], status: 'open'
  };
  TRADES.unshift(t);
  saveTrades();
  return t;
}

/* ================================================================ prices */
const PX = {};               // sym -> {p, at}
let TICK_AT = 0;
let PRICES_AT = 0;

function priceOf(sym) {
  if (PX[sym]) return PX[sym].p;
  const c = CANDLES[sym];
  return c && c.bars.length ? c.bars[c.bars.length - 1].close : null;
}
function setPx(sym, p, at, c, live) {
  const cur = PX[sym];
  if (cur && cur.at >= at) return false;
  PX[sym] = { p, at, c: c == null ? null : c, live: !!live };
  PRICES_AT = Math.max(PRICES_AT, at);
  return true;
}

async function loadTickers(force) {
  if (!force && Date.now() - TICK_AT < 55e3) return;
  TICK_AT = Date.now();
  try {
    const d = await getJson('data/tickers.json?t=' + Date.now());
    const at = Date.parse(d.generated) || Date.now();
    let any = false;
    for (const [s, q] of Object.entries(d.quotes || {})) {
      if (q && q.p != null && setPx(s, q.p, at, q.c)) any = true;
    }
    if (any) onPrices();
  } catch (e) { /* offline: keep what is on screen */ }
}

async function loadFinnhub() {
  const key = String(store.get(K.api, '') || '').trim();
  if (!key) return;
  const syms = [...new Set([CUR.sym, ...openTrades().map(t => t.s), ...SETUPS.map(s => s.s), ...WATCHLIST]
    .filter(Boolean))].slice(0, 25);
  const got = await Promise.all(syms.map(s =>
    getJson('https://finnhub.io/api/v1/quote?symbol=' + encodeURIComponent(s) +
            '&token=' + encodeURIComponent(key), 8000)
      .then(d => (d && d.c > 0 ? setPx(s, d.c, Date.now(), d.dp, true) : false))
      .catch(() => false)));
  if (got.some(Boolean)) onPrices();
}

function startPolling() {
  setInterval(() => { if (!document.hidden) { loadTickers(); loadFinnhub(); syncState(); } }, 60e3);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { loadTickers(true); loadFinnhub(); syncState(); }
  });
}

function onPrices() {
  paintChartLive();
  paintActiveLive();
  paintWatchlist();
  paintDot();
}

/* Today's move: from the bars when loaded (same basis as the chart header),
   else from the quote's own percentage. */
function dayChange(sym) {
  const p = priceOf(sym);
  if (p == null) return null;
  const bars = barsOf(sym);
  if (bars.length >= 2) {
    const prev = bars[bars.length - 2].close;
    return { pct: (p / prev - 1) * 100, abs: p - prev };
  }
  const c = PX[sym] && PX[sym].c;
  if (c == null || !isFinite(c)) return null;
  return { pct: c, abs: p - p / (1 + c / 100) };
}

/* NYSE regular session, 9:30-16:00 ET on weekdays.
   shortcut: ignores exchange holidays; add a holiday list if that matters. */
function marketStatus(now = Date.now()) {
  const et = etParts(now);
  let d = new Date(et.day + 'T12:00:00Z').getUTCDay();
  const weekday = d >= 1 && d <= 5;
  const open = weekday && et.min >= 570 && et.min < 960;
  let mins;
  if (open) mins = 960 - et.min;
  else if (weekday && et.min < 570) mins = 570 - et.min;
  else {
    mins = 1440 - et.min + 570;
    d = (d + 1) % 7;
    while (d === 0 || d === 6) { mins += 1440; d = (d + 1) % 7; }
  }
  return { open, mins, at: now + mins * 60e3 };
}

const HE_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const hm = ts => new Date(ts).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
/* "14:32" today, "5.12 14:32" on any other day, so Friday's price does not
   look fresh on Monday. */
const stamp = ts => ltrT((isoDay(new Date(ts)) === isoDay() ? '' : heDate(isoDay(new Date(ts))) + ' ') + hm(ts));
function marketLine() {
  const m = marketStatus();
  if (m.open) {
    const h = Math.floor(m.mins / 60), mm = m.mins % 60;
    return { open: true, text: 'השוק פתוח · נסגר בעוד ' + (h ? h + ':' + pad(mm) + ' שע׳' : mm + ' דק׳') };
  }
  const at = new Date(m.at), today = new Date();
  const dd = Math.round((new Date(at.toDateString()) - new Date(today.toDateString())) / 864e5);
  const when = dd === 0 ? 'היום' : dd === 1 ? 'מחר' : 'ביום ' + HE_DAYS[at.getDay()];
  return { open: false, text: 'השוק סגור · נפתח ' + when + ' ב-' + hm(m.at) };
}

/* =============================================================== candles */
const CANDLES = {};          // sym -> {bars:[{time,open,high,low,close,volume}], er, at}
const CANDLE_REQ = {};

/* Resolves to the data, or null when the runner has not built this symbol
   yet. Rejects only when the request itself failed (offline). */
function loadCandles(sym, force) {
  const c = CANDLES[sym];
  if (c && !force && Date.now() - c.at < 10 * 60e3) return Promise.resolve(c);
  if (CANDLE_REQ[sym]) return CANDLE_REQ[sym];
  const path = 'data/candles/' + encodeURIComponent(sym) + '.json';
  CANDLE_REQ[sym] = fetch(path + '?t=' + Date.now(), { cache: 'no-store' })
    // A symbol just built is in the repo ~40s before Pages redeploys it.
    // With a token, read it straight from the repo instead of waiting.
    .then(r => r.status !== 404 || !ghToken() ? r
      : fetch(GH_REPO_API + '/contents/' + path + '?t=' + Date.now(), { cache: 'no-store',
          headers: { ...ghHeaders(ghToken()), Accept: 'application/vnd.github.raw+json' } }))
    .then(r => {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(d => {
      if (!d || !d.bars || !d.bars.length) return null;
      const out = {
        bars: d.bars.map(b => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] || 0 })),
        er: d.er || null, at: Date.now()
      };
      CANDLES[sym] = out;
      snapClosed(sym);
      return out;
    })
    .catch(e => { if (CANDLES[sym]) return CANDLES[sym]; throw e; })
    .finally(() => { delete CANDLE_REQ[sym]; });
  return CANDLE_REQ[sym];
}

const ET = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
function etParts(ts) {
  const p = {};
  ET.formatToParts(new Date(ts)).forEach(x => { p[x.type] = x.value; });
  return { day: p.year + '-' + p.month + '-' + p.day, min: +p.hour * 60 + +p.minute };
}

/* The daily bars plus today's bar, built from live prices until the runner
   writes the real one after the close. */
const LIVEBAR = {};
function barsOf(sym) {
  const c = CANDLES[sym];
  if (!c) return [];
  const bars = c.bars;
  const px = PX[sym];
  if (!px || !bars.length) return bars;
  const et = etParts(px.at);
  const wd = new Date(et.day + 'T12:00:00Z').getUTCDay();
  if (et.day <= bars[bars.length - 1].time || et.min < 570 || wd === 0 || wd === 6) return bars;
  let lb = LIVEBAR[sym];
  if (!lb || lb.time !== et.day) {
    lb = LIVEBAR[sym] = { time: et.day, open: px.p, high: px.p, low: px.p, close: px.p, volume: 0, live: true };
  }
  lb.close = px.p;
  lb.high = Math.max(lb.high, px.p);
  lb.low = Math.min(lb.low, px.p);
  return bars.concat([lb]);
}

function smaArr(v, n) {
  const out = []; let s = 0;
  for (let i = 0; i < v.length; i++) {
    s += v[i]; if (i >= n) s -= v[i - n];
    out.push(i >= n - 1 ? s / n : null);
  }
  return out;
}
function emaArr(v, n) {
  const out = []; const k = 2 / (n + 1); let e = null;
  for (let i = 0; i < v.length; i++) {
    if (i < n - 1) { out.push(null); continue; }
    if (e == null) { e = 0; for (let j = 0; j < n; j++) e += v[j]; e /= n; }
    else e = v[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}
function rsiArr(closes, n = 14) {
  const r = new Array(closes.length).fill(null);
  if (closes.length <= n) return r;
  let gAvg = 0, lAvg = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gAvg += d; else lAvg -= d; }
  gAvg /= n; lAvg /= n;
  r[n] = lAvg === 0 ? 100 : 100 - 100 / (1 + gAvg / lAvg);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gAvg = (gAvg * (n - 1) + Math.max(d, 0)) / n;
    lAvg = (lAvg * (n - 1) + Math.max(-d, 0)) / n;
    r[i] = lAvg === 0 ? 100 : 100 - 100 / (1 + gAvg / lAvg);
  }
  return r;
}
function smaLast(bars, n) {
  if (bars.length < n) return null;
  let s = 0;
  for (let i = bars.length - n; i < bars.length; i++) s += bars[i].close;
  return s / n;
}
function atr(bars, n = 14) {
  if (bars.length < 2) return null;
  let s = 0, c = 0;
  for (let i = Math.max(1, bars.length - n); i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].close;
    s += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    c++;
  }
  return c ? s / c : null;
}

/* Swing highs and lows: a bar whose high (low) beats the k bars on each
   side. The last k bars cannot qualify yet - their right side is unknown. */
function pivots(bars, k, from = 0) {
  const hi = [], lo = [];
  for (let i = Math.max(from, k); i < bars.length - k; i++) {
    let h = true, l = true;
    for (let j = i - k; j <= i + k && (h || l); j++) {
      if (j === i) continue;
      const b = bars[j];
      if (j < i ? b.high > bars[i].high : b.high >= bars[i].high) h = false;
      if (j < i ? b.low < bars[i].low : b.low <= bars[i].low) l = false;
    }
    if (h) hi.push({ i, p: bars[i].high });
    if (l) lo.push({ i, p: bars[i].low });
  }
  return { hi, lo };
}

/* Support and resistance: swing points of the last ~9 months, merged when
   within 1.2% of each other. A level touched more than once is "strong". */
function srLevels(bars, ref) {
  const pv = pivots(bars, 5, Math.max(0, bars.length - 190));
  const raw = pv.hi.concat(pv.lo).map(x => x.p).sort((a, b) => a - b);
  const cl = [];
  raw.forEach(p => {
    const last = cl[cl.length - 1];
    if (last && p - last.p <= last.p * 0.012) { last.n++; last.sum += p; last.p = last.sum / last.n; }
    else cl.push({ p, sum: p, n: 1 });
  });
  const above = cl.filter(c => c.p > ref * 1.004).sort((a, b) => a.p - b.p).slice(0, 3);
  const below = cl.filter(c => c.p < ref * 0.996).sort((a, b) => b.p - a.p).slice(0, 3);
  return above.concat(below);
}

function firstIdx(bars, day) {
  for (let i = 0; i < bars.length; i++) if (bars[i].time >= day) return i;
  return -1;
}
function lastIdx(bars, day) {
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].time <= day) return i;
  return -1;
}

function erDays(er) {
  if (!er || !er.d) return null;
  const d = daysBetween(isoDay(), er.d);
  return d < 0 ? null : d;
}
const erWhen = d => d === 0 ? 'היום' : d === 1 ? 'מחר' : 'בעוד ' + d + ' ימים';

/* A closed trade keeps its own copy of the bars around it, so its review
   survives the runner dropping the symbol. Complete once 20 sessions after
   the exit are in. */
function snapClosed(sym) {
  const c = CANDLES[sym];
  if (!c) return;
  let dirty = false;
  TRADES.forEach(t => {
    if (t.s !== sym || t.status !== 'closed' || t.barsDone) return;
    const i0 = firstIdx(c.bars, t.opened);
    const i1 = lastIdx(c.bars, t.closed);
    if (i0 < 0 || i1 < 0) return;
    const after = c.bars.length - 1 - i1;
    const part = c.bars.slice(Math.max(0, i0 - 40), Math.min(c.bars.length, i1 + 21));
    t.bars = part.map(b => [b.time, b.open, b.high, b.low, b.close]);
    t.barsDone = after >= 20;
    dirty = true;
  });
  if (dirty) saveTrades(true);
}
const unpack = arr => arr.map(b => ({ time: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: 0 }));

/* ================================================================ charts */
function tokens() {
  const cs = getComputedStyle(document.documentElement);
  const v = n => cs.getPropertyValue(n).trim();
  return {
    bg: v('--surface'), text: v('--muted'), grid: v('--grid'), line: v('--line-strong'),
    up: v('--gain'), down: v('--loss'), entry: v('--entry'), alert: v('--alert-line'),
    ma1: v('--ma1'), ma2: v('--ma2'), ma3: v('--ma3'), ma4: v('--ma4'), ma5: v('--ma5'),
    ma6: v('--ma6'), ma7: v('--ma7'), volUp: v('--vol-up'),
    volDown: v('--vol-down'), ink: v('--ink-2'), muted: v('--muted'), primary: v('--primary')
  };
}

/* Moving averages you can show on the chart. The small charts keep two. */
const MAS = [
  { k: 'e9', kind: 'ema', n: 9, tok: 'ma4' }, { k: 's20', kind: 'sma', n: 20, tok: 'ma5' },
  { k: 'e21', kind: 'ema', n: 21, tok: 'ma1' }, { k: 's50', kind: 'sma', n: 50, tok: 'ma2' },
  { k: 's100', kind: 'sma', n: 100, tok: 'ma6' }, { k: 's150', kind: 'sma', n: 150, tok: 'ma7' },
  { k: 's200', kind: 'sma', n: 200, tok: 'ma3' }
];
const maName = m => (m.kind === 'ema' ? 'EMA ' : 'SMA ') + m.n;
const maArr = (m, cl) => m.kind === 'ema' ? emaArr(cl, m.n) : smaArr(cl, m.n);

function makeChart(el, { interactive = false, volume = true, mas = ['e21', 's50'] } = {}) {
  const T = tokens();
  const LC = LightweightCharts;
  const chart = LC.createChart(el, {
    autoSize: true,
    layout: { background: { type: 'solid', color: T.bg }, textColor: T.text, fontSize: 11,
              fontFamily: getComputedStyle(document.body).fontFamily },
    grid: { vertLines: { color: T.grid }, horzLines: { color: T.grid } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: volume ? 0.2 : 0.06 } },
    timeScale: { borderVisible: false, rightOffset: interactive ? 6 : 3, lockVisibleTimeRangeOnResize: true },
    crosshair: { mode: LC.CrosshairMode.Normal,
                 vertLine: { color: T.line, labelBackgroundColor: T.ink },
                 horzLine: { color: T.line, labelBackgroundColor: T.ink } },
    handleScroll: interactive ? { vertTouchDrag: false } : false,
    handleScale: interactive ? { axisPressedMouseMove: { time: true, price: false } } : false,
    localization: { locale: 'en-US', priceFormatter: p => fmt(p) }
  });
  const candles = chart.addCandlestickSeries({
    upColor: T.up, downColor: T.down, wickUpColor: T.up, wickDownColor: T.down,
    borderVisible: false, priceLineVisible: false, lastValueVisible: interactive
  });
  let vol = null;
  if (volume) {
    vol = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' },
                                     lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
  }
  const ma = MAS.filter(m => interactive || mas.includes(m.k)).map(m => Object.assign({}, m, {
    s: chart.addLineSeries({ color: T[m.tok], lineWidth: 1, priceLineVisible: false,
                             lastValueVisible: false, crosshairMarkerVisible: false })
  }));
  const stopStep = chart.addLineSeries({
    color: T.down, lineWidth: 2, lineType: LC.LineType.WithSteps,
    priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
  });
  let rsiSeries = null;
  if (interactive) {
    rsiSeries = chart.addLineSeries({
      priceScaleId: 'rsi', color: T.ma1, lineWidth: 1,
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
    });
    chart.priceScale('rsi').applyOptions({ scaleMargins: { top: 0.73, bottom: 0.02 }, drawTicks: false, borderVisible: false });
    rsiSeries.createPriceLine({ price: 70, color: T.muted, lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
    rsiSeries.createPriceLine({ price: 30, color: T.muted, lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
  }
  return { chart, candles, vol, ma, stopStep, rsi: rsiSeries, T, lines: [], pick: interactive,
           font: getComputedStyle(document.body).fontFamily };
}

function setBars(C, bars) {
  C.candles.setData(bars.map(b => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })));
  if (C.vol) {
    C.vol.setData(bars.map(b => ({ time: b.time, value: b.volume || 0,
                                   color: b.close >= b.open ? C.T.volUp : C.T.volDown })));
  }
  paintMas(C, bars);
  if (C.rsi) {
    if (store.get(K.rsi)) {
      const vals = rsiArr(bars.map(b => b.close));
      C.rsi.setData(bars.map((b, i) => vals[i] == null ? { time: b.time } : { time: b.time, value: vals[i] }));
    } else {
      C.rsi.setData([]);
    }
  }
}

/* The big chart shows the averages you picked; a highlighted one is thicker
   and labels its price on the axis. */
function paintMas(C, bars) {
  const cl = bars.map(b => b.close);
  C.ma.forEach(m => {
    const on = !C.pick || MASET.on.includes(m.k);
    const hi = C.pick && MASET.hi.includes(m.k);
    m.s.applyOptions({ lineWidth: hi ? 3 : 1, lastValueVisible: hi });
    if (!on) { m.s.setData([]); return; }
    const arr = maArr(m, cl);
    m.s.setData(bars.map((b, i) => (arr[i] == null ? { time: b.time } : { time: b.time, value: arr[i] })));
  });
}

function addLine(C, price, color, title, style = 0, width = 2, label = true) {
  const l = C.candles.createPriceLine({ price, color, lineWidth: width, lineStyle: style,
                                         axisLabelVisible: label, title: title || '' });
  C.lines.push(l);
  return l;
}
function clearLines(C) {
  C.lines.forEach(l => C.candles.removePriceLine(l));
  C.lines = [];
}

/* The stop as it stood on each day of the trade, drawn as a staircase. */
function stopSteps(t, bars) {
  const i0 = firstIdx(bars, t.opened);
  if (i0 < 0) return [];
  const end = t.closed ? lastIdx(bars, t.closed) : bars.length - 1;
  const st = (t.stops && t.stops.length) ? t.stops : [{ d: t.opened, p: t.stop }];
  const out = [];
  for (let i = i0; i <= end; i++) {
    let p = st[0].p;
    st.forEach(s => { if (s.d <= bars[i].time) p = s.p; });
    out.push({ time: bars[i].time, value: p });
  }
  return out;
}

function tradeMarkers(t, bars) {
  const C = tokens();
  const m = [];
  const i0 = firstIdx(bars, t.opened);
  if (i0 >= 0) m.push({ time: bars[i0].time, position: 'belowBar', color: C.entry, shape: 'arrowUp', text: 'כניסה' });
  (t.exits || []).forEach(e => {
    const i = lastIdx(bars, e.d);
    if (i >= 0) m.push({ time: bars[i].time, position: 'aboveBar', color: C.primary, shape: 'arrowDown', text: 'יציאה' });
  });
  return m.sort((a, b) => a.time.localeCompare(b.time));
}

/* ============================================================ chart tab */
const CUR = {
  sym: null, C: null, mode: 'view', S: null, lock: null, poll: 0,
  range: store.get(K.range, 63), pills: [],
  tool: null, draft: null, ruler: null, selDraw: null
};

function cleanSym(s) {
  s = String(s || '').trim().toUpperCase().replace(/^\$/, '');
  return /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s) ? s : '';
}

function submitSearch(e) {
  e.preventDefault();
  const v = $('#q').value;
  if (!cleanSym(v)) { toast('סימבול לא תקין'); return; }
  openSymbol(v);
}

function touchRecent(sym) {
  const before = chartSymbols().join();
  RECENT[sym] = Date.now();
  const cut = Date.now() - 7 * 864e5;
  Object.keys(RECENT).forEach(k => { if (RECENT[k] < cut) delete RECENT[k]; });
  store.set(K.recent, RECENT);
  if (chartSymbols().join() !== before) queueSync();
  renderRecent();
}

function renderRecent() {
  const syms = Object.keys(RECENT).sort((a, b) => RECENT[b] - RECENT[a]).slice(0, 8);
  $('#recent').innerHTML = syms.map(s =>
    `<button class="chip${s === CUR.sym ? ' on' : ''}" onclick="openSymbol('${s}')">${s}</button>`).join('') +
    (syms.length > 1 ? '<button class="chip clear" onclick="clearRecent(this)">נקה</button>' : '');
}

function setRecent(next) {
  const before = chartSymbols().join();
  RECENT = next;
  store.set(K.recent, RECENT);
  if (chartSymbols().join() !== before) queueSync();   // the server stops building them
  renderRecent();
}
function clearRecent(btn) {
  if (!confirmTap(btn, 'לנקות?')) return;
  const keep = CUR.sym && RECENT[CUR.sym];
  setRecent(keep ? { [CUR.sym]: keep } : {});
}

/* Adding or removing a symbol changes what the runner builds candles for. */
function setWatchlist(next) {
  const before = chartSymbols().join();
  WATCHLIST = next;
  store.set(K.watchlist, WATCHLIST);
  queueState();
  if (chartSymbols().join() !== before) queueSync();
}

function addToWatchlist(sym) {
  if (WATCHLIST.includes(sym)) return;
  setWatchlist([sym, ...WATCHLIST]);
}

function removeFromWatchlist(sym) {
  const i = WATCHLIST.indexOf(sym);
  if (i < 0) return;
  setWatchlist(WATCHLIST.filter(s => s !== sym));
  if (CUR.sym === sym && $('#chartBox').hidden === false) backToList();
  const row = document.querySelector('.wl-row[data-sym="' + sym + '"]');
  if (row) {
    row.style.height = row.offsetHeight + 'px';
    row.offsetHeight;                      // commit the start height for the collapse
    row.classList.add('gone');
  }
  haptic(12);
  setTimeout(renderWatchlist, row ? 260 : 0);
  toast(sym + ' הוסר מהרשימה', { label: 'ביטול', fn: () => {
    if (WATCHLIST.includes(sym)) return;
    const next = WATCHLIST.slice();
    next.splice(Math.min(i, next.length), 0, sym);
    setWatchlist(next);
    renderWatchlist();
    const back = document.querySelector('.wl-row[data-sym="' + sym + '"]');
    if (back) back.classList.add('wl-new');
  } });
}

/* Wide screens show the list and the chart side by side (style.css). */
const WIDE = matchMedia('(min-width: 1000px)');
function markCur() {
  document.querySelectorAll('.wl-row').forEach(r => r.classList.toggle('cur', r.dataset.sym === CUR.sym));
}

function backToList() {
  document.getElementById('chartHome').hidden = false;
  document.getElementById('chartBox').hidden = true;
  // Wide: the chart pane never sits empty while the list has something to show.
  if (WIDE.matches && !WATCHLIST.includes(CUR.sym)) {
    if (WATCHLIST.length) { openSymbol(WATCHLIST[0], { stay: true }); return; }
    $('#p-chart').classList.remove('has-sym');
  }
  renderWatchlist();
  paintTopbar();
}

/* ---- Watchlist rows, after the Apple Stocks list: symbol and status on one
   side, a month sparkline in the middle, price and a change capsule that
   flips between % and $ on the other. */
const WL_TRY = {};
const WL_NONE = {};            // the runner has no bars for these yet

function wlStatus(sym) {
  const out = [];
  const p = priceOf(sym);
  const trade = openTrades().find(t => t.s === sym);
  const setup = !trade && SETUPS.find(s => s.s === sym);
  if (trade) {
    const r = tradeNow(trade).r;
    out.push(`<span class="${cls(r)}">פעיל · ${ltr(rFmt(r))}</span>`);
  } else if (setup && p != null && setup.entry > 0) {
    const below = (setup.dir || 'above') === 'below';
    const hit = below ? p <= setup.entry : p >= setup.entry;
    const dist = Math.abs(setup.entry / p - 1) * 100;
    out.push((hit ? '<span class="warn-t">הגיע לכניסה</span>'
      : `סטאפ · ${ltr(fmt(dist, 1) + '%')} לכניסה`) + ' <span class="bell-t">' + BELL + '</span>');
  }
  const er = erDays(CANDLES[sym] && CANDLES[sym].er);
  if (er != null && er <= 14) out.push('<span class="warn-t">דוחות ' + erWhen(er) + '</span>');
  const al = ALERTS.filter(a => a.s === sym);
  if (al.length) out.push('<span class="bell-t">' + BELL + al.map(a => ltr(usd(a.p))).join(', ') + '</span>');
  return out.join(' · ');
}

/* A row as in TradingView's list: logo, symbol and a status line on one side;
   price over the day's change in % and points on the other. */
function wlMain(sym) {
  const p = priceOf(sym);
  const ch = dayChange(sym);
  const none = WL_NONE[sym] && p == null;
  const st = none ? 'הנתונים יגיעו בעדכון הבא' : wlStatus(sym);
  const pts = v => (v > 0 ? '+' : v < 0 ? '−' : '') + fmt(Math.abs(v));
  const chg = none ? '' : ch == null ? '<span class="wl-chg sk"></span>'
    : `<div class="wl-chg ${cls(ch.pct)}">${pctFmt(ch.pct, 2)}&ensp;${pts(ch.abs)}</div>`;
  return logoHtml(sym, 'lg') +
    `<div class="wl-l"><div class="wl-sym">${esc(sym)}</div>${st ? `<div class="wl-st">${st}</div>` : ''}</div>` +
    `<button class="wl-x" type="button" tabindex="-1" aria-hidden="true" title="הסר מהרשימה">✕</button>` +
    `<div class="wl-r">${none ? '<div class="wl-price">—</div>' : p == null ? '<span class="wl-price sk"></span>'
      : `<div class="wl-price">${fmt(p)}</div>`}${chg}</div>`;
}

function renderWatchlist() {
  const el = $('#watchlistCards');
  const emptyEl = $('#chartEmpty');
  if (!el) return;
  OPEN_ROW = null;
  emptyEl.hidden = WATCHLIST.length > 0;
  el.hidden = !WATCHLIST.length;
  el.innerHTML = WATCHLIST.map(sym => `<div class="wl-row" data-sym="${esc(sym)}" role="listitem">
      <button class="wl-act" type="button" tabindex="-1" aria-label="הסר את ${esc(sym)} מהרשימה">הסר</button>
      <div class="wl-main" role="button" tabindex="0" aria-label="פתח גרף ${esc(sym)}">${wlMain(sym)}</div>
    </div>`).join('');
  el.querySelectorAll('.wl-row').forEach(r => { r.dataset.p = priceOf(r.dataset.sym) ?? ''; });
  markCur();
  paintMarket();
  renderAlertList();
  // Rows without bars yet: fetch them, at most once a minute per symbol.
  WATCHLIST.forEach(sym => {
    if (CANDLES[sym] || CANDLE_REQ[sym] || Date.now() - (WL_TRY[sym] || 0) < 60e3) return;
    WL_TRY[sym] = Date.now();
    loadCandles(sym).then(c => { WL_NONE[sym] = !c; paintWatchlist(); }).catch(() => {});
  });
}

/* Repaint in place, so an open swipe or a scroll position survives a tick. */
function paintWatchlist() {
  const el = $('#watchlistCards');
  if (!el || $('#chartHome').hidden) return;
  el.querySelectorAll('.wl-row').forEach(row => {
    const sym = row.dataset.sym;
    const main = row.querySelector('.wl-main');
    main.innerHTML = wlMain(sym);
    const p = priceOf(sym), was = row.dataset.p === '' ? null : +row.dataset.p;
    if (p != null && was != null && p !== was) flash(main.querySelector('.wl-price'), p > was);
    row.dataset.p = p ?? '';
  });
  paintMarket();
}

function paintMarket() {
  const m = marketLine();
  const ln = $('#mktLine');
  if (ln) { ln.textContent = m.text; ln.classList.toggle('open', m.open); }
  const ft = $('#wlFoot');
  if (ft) ft.textContent = WATCHLIST.length && PRICES_AT ? 'עודכן ' + stamp(PRICES_AT) : '';
}

function flash(el, up) {
  if (!el) return;
  el.classList.remove('flash-up', 'flash-dn');
  el.offsetWidth;                          // restart the animation
  el.classList.add(up ? 'flash-up' : 'flash-dn');
}

/* Swipe toward the content's start (rightward in RTL) to reveal Remove;
   a full swipe removes. Long-press opens it too, for people who don't swipe. */
const SWIPE_W = 88;
let OPEN_ROW = null, SW = null, NO_CLICK = 0;
function setSwipe(row, x, animate) {
  const main = row.querySelector('.wl-main');
  main.style.transition = animate ? '' : 'none';
  main.style.transform = x ? `translateX(${x}px)` : '';
  row.querySelector('.wl-act').style.width = Math.max(SWIPE_W, x) + 'px';
  // The red action layer exists only while a row is pulled aside, so it never
  // tints the list's rounded corners at rest.
  clearTimeout(row.swT);
  if (x) row.classList.add('sw');
  else row.swT = setTimeout(() => row.classList.remove('sw'), animate ? 320 : 0);
}
function openSwipe(row) {
  if (OPEN_ROW && OPEN_ROW !== row) closeSwipe();
  setSwipe(row, SWIPE_W, true);
  row.classList.add('open');
  row.querySelector('.wl-act').tabIndex = 0;
  OPEN_ROW = row;
}
function closeSwipe() {
  const row = OPEN_ROW;
  OPEN_ROW = null;
  if (!row) return;
  setSwipe(row, 0, true);
  row.classList.remove('open', 'full');
  row.querySelector('.wl-act').tabIndex = -1;
}

function initWatchlist() {
  const el = $('#watchlistCards');
  el.addEventListener('touchstart', e => {
    const row = e.target.closest('.wl-row');
    if (!row || e.target.closest('.wl-act') || e.touches.length > 1) return;
    if (OPEN_ROW && OPEN_ROW !== row) closeSwipe();
    const t = e.touches[0];
    SW = { row, x0: t.clientX, y0: t.clientY, x: 0, axis: null, full: false,
           base: row.classList.contains('open') ? SWIPE_W : 0 };
    SW.lp = setTimeout(() => {
      if (!SW || SW.axis) return;
      SW.axis = 'lp';
      haptic(10);
      openSwipe(row);
    }, 500);
  }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (!SW || SW.axis === 'y' || SW.axis === 'lp') return;
    const t = e.touches[0], dx = t.clientX - SW.x0, dy = t.clientY - SW.y0;
    if (!SW.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      clearTimeout(SW.lp);
      SW.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (SW.axis === 'y') return;
    }
    const w = SW.row.offsetWidth;
    SW.x = clamp(SW.base + dx, 0, w);
    setSwipe(SW.row, SW.x, false);
    const full = SW.x > w * .55;
    if (full !== SW.full) { SW.full = full; SW.row.classList.toggle('full', full); if (full) haptic(10); }
  }, { passive: true });
  const end = () => {
    if (!SW) return;
    clearTimeout(SW.lp);
    const { row, axis, x, full } = SW;
    SW = null;
    if (axis === 'lp') { NO_CLICK = Date.now() + 350; return; }
    if (axis !== 'x') return;
    NO_CLICK = Date.now() + 350;
    if (full) { setSwipe(row, row.offsetWidth, true); removeFromWatchlist(row.dataset.sym); }
    else if (x > SWIPE_W / 2) openSwipe(row);
    else { OPEN_ROW = row; closeSwipe(); }
  };
  el.addEventListener('touchend', end, { passive: true });
  el.addEventListener('touchcancel', end, { passive: true });
  el.addEventListener('click', e => {
    if (Date.now() < NO_CLICK) return;
    const row = e.target.closest('.wl-row');
    if (!row) return;
    if (e.target.closest('.wl-act, .wl-x')) { removeFromWatchlist(row.dataset.sym); return; }
    if (OPEN_ROW) { closeSwipe(); return; }
    openSymbol(row.dataset.sym);
  });
  el.addEventListener('keydown', e => {
    const main = e.target.closest('.wl-main');
    if (!main) return;
    const row = main.parentNode;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSymbol(row.dataset.sym); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeFromWatchlist(row.dataset.sym); }
  });
  // Mouse: right-click reveals Remove, like a long-press.
  el.addEventListener('contextmenu', e => {
    const row = e.target.closest('.wl-row');
    if (!row) return;
    e.preventDefault();
    openSwipe(row);
  });
  document.addEventListener('touchstart', e => {
    if (OPEN_ROW && !OPEN_ROW.contains(e.target)) closeSwipe();
  }, { passive: true, capture: true });
  document.addEventListener('mousedown', e => {
    if (OPEN_ROW && !OPEN_ROW.contains(e.target)) closeSwipe();
  }, true);
}

async function openSymbol(raw, opts = {}) {
  const sym = cleanSym(raw);
  if (!sym) return;
  if (!opts.stay) goTab('chart');
  if (CUR.sym !== sym) { CUR.mode = 'view'; CUR.S = null; CUR.ruler = null; CUR.selDraw = null; if (CUR.tool) cancelTool(); }
  CUR.sym = sym;
  $('#q').value = '';
  $('#q').blur();
  touchRecent(sym);           // also asks the runner to build its candles
  if (CANDLES[sym]) addToWatchlist(sym);
  $('#chartHome').hidden = true;
  $('#chartBox').hidden = false;
  $('#p-chart').classList.add('has-sym');
  markCur();
  paintTopbar();
  clearTimeout(CUR.poll);
  ensureChart();
  paintHead();
  renderSetupPanel();
  if (!CANDLES[sym]) showMsg('<div class="spinner"></div>טוען גרף…');
  try {
    const c = await loadCandles(sym, true);
    if (CUR.sym !== sym) return;
    if (!c) { clearChart(); waitForCandles(sym, 0); return; }
    addToWatchlist(sym);
    hideMsg();
    drawMain(true);
    if (opts.edit) startSetup(opts.edit);
  } catch (e) {
    if (CUR.sym === sym && !CANDLES[sym]) {
      showMsg('<b>אין חיבור</b>לא הצלחתי לטעון את הגרף. נסה שוב כשיש רשת.');
    }
  }
  loadFinnhub();
}

/* Forget a symbol that has no data: out of the recent chips and the list. */
function dropSymbol(sym) {
  clearTimeout(CUR.poll);
  const rest = Object.assign({}, RECENT);
  delete rest[sym];
  setRecent(rest);
  if (WATCHLIST.includes(sym)) setWatchlist(WATCHLIST.filter(s => s !== sym));
  backToList();
  toast(sym + ' הוסר');
}
const dropBtn = sym => `<button class="btn sm ghost" onclick="dropSymbol('${sym}')">הסר את ${sym}</button>`;

function waitForCandles(sym, n) {
  if (!ghToken()) {
    showMsg(`<div><b>אין עדיין נתונים ל-${sym}</b>כדי שהשרת יבנה נרות למניה חדשה, צריך לחבר את GitHub בהגדרות.` +
            `<div class="msg-btns"><button class="btn sm" onclick="goTab('settings')">להגדרות</button>${dropBtn(sym)}</div></div>`);
    return;
  }
  if (SYNC.state === 'err') {
    showMsg(`<div><b>הבקשה לשרת נכשלה</b>${esc(SYNC.msg)}` +
            `<div class="msg-btns"><button class="btn sm" onclick="syncNow().then(()=>openSymbol('${sym}'))">נסה שוב</button>${dropBtn(sym)}</div></div>`);
    return;
  }
  if (n > 40) {
    const rest = Object.assign({}, RECENT);
    delete rest[sym];
    setRecent(rest);
    if (WATCHLIST.includes(sym)) setWatchlist(WATCHLIST.filter(s => s !== sym));
    showMsg(`<div><b>לא נמצאו נתונים ל-${sym}</b>ייתכן שהסימבול לא קיים, או שהשרת עוד לא רץ.` +
            `<div class="msg-btns"><button class="btn sm" onclick="openSymbol('${sym}')">נסה שוב</button>${dropBtn(sym)}</div></div>`);
    return;
  }
  const secs = n * 8;
  showMsg(`<div><div class="spinner"></div><b>בונה נרות ל-${sym}</b>השרת מכין את הנתונים, בדרך כלל תוך פחות מדקה` +
          (secs >= 16 ? ` (עברו ${secs} שניות)` : '') + `. אפשר להמשיך להשתמש באפליקציה בינתיים.` +
          `<div class="msg-btns">${dropBtn(sym)}</div></div>`);
  CUR.poll = setTimeout(async () => {
    if (CUR.sym !== sym) return;
    let c = null;
    try { c = await loadCandles(sym, true); } catch (e) {}
    if (CUR.sym !== sym) return;
    if (!c) { waitForCandles(sym, n + 1); return; }
    addToWatchlist(sym);
    hideMsg();
    drawMain(true);
    toast('הגרף של ' + sym + ' מוכן');
  }, 8000);
}

function showMsg(html) { const m = $('#chartMsg'); m.innerHTML = html; m.hidden = false; setTools(false); }
function hideMsg() { $('#chartMsg').hidden = true; setTools(true); }
function setTools(on) {
  document.querySelectorAll('.toolbar button').forEach(b => { b.disabled = !on; });
  $('.toolbar').classList.toggle('off', !on);
}

function ensureChart() {
  if (CUR.C) return;
  const C = CUR.C = makeChart($('#chart'), { interactive: true });
  C.candles.applyOptions({
    autoscaleInfoProvider: orig => {
      const r = orig();
      const ex = CUR.lock || keyPrices();
      if (!r || !ex.length) return r;
      let lo = r.priceRange.minValue, hi = r.priceRange.maxValue;
      ex.forEach(p => { lo = Math.min(lo, p); hi = Math.max(hi, p); });
      return { priceRange: { minValue: lo, maxValue: hi }, margins: r.margins };
    }
  });
  C.chart.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(layoutPills));
  C.candles.attachPrimitive(DRAW);
  bindChartTaps();
  C.chart.subscribeCrosshairMove(onChartMove);
}

function clearChart() {
  if (!CUR.C) return;
  setBars(CUR.C, []);
  CUR.C.candles.setMarkers([]);
  CUR.C.stopStep.setData([]);
  clearLines(CUR.C);
  CUR.pills = [];
  $('#pills').innerHTML = '';
  $('#cLegend').innerHTML = '';
}

/* Prices the chart must keep in view: the setup being built, or this
   symbol's trade and setup. */
function keyPrices() {
  if (CUR.mode === 'setup' && CUR.S) return [CUR.S.entry, CUR.S.stop, CUR.S.target];
  const out = [];
  openTrades().filter(t => t.s === CUR.sym).forEach(t => { out.push(t.stop, t.entry); if (t.target) out.push(t.target); });
  SETUPS.filter(s => s.s === CUR.sym).forEach(s => out.push(s.entry, s.stop, s.target));
  return out;
}

function drawMain(resetRange) {
  const C = CUR.C, sym = CUR.sym;
  if (!C || !CANDLES[sym]) return;
  const bars = barsOf(sym);
  setBars(C, bars);
  const pv = pivots(bars, 5, Math.max(0, bars.length - 260));
  const marks = pv.hi.map(x => ({ time: bars[x.i].time, position: 'aboveBar', color: C.T.muted, shape: 'circle', size: 0.35 }))
    .concat(pv.lo.map(x => ({ time: bars[x.i].time, position: 'belowBar', color: C.T.muted, shape: 'circle', size: 0.35 })));
  const t = openTrades().find(x => x.s === sym);
  if (t) marks.push(...tradeMarkers(t, bars));
  C.candles.setMarkers(marks.sort((a, b) => a.time.localeCompare(b.time)));
  C.stopStep.setData(t ? stopSteps(t, bars) : []);
  if (resetRange) setRange(CUR.range);
  drawOverlays();
  paintHead();
  paintLegend();
}

function setRange(n) {
  CUR.range = n;
  store.set(K.range, n);
  const len = barsOf(CUR.sym).length;
  if (CUR.C && len) {
    // A chart with no width (its page hidden, e.g. rebuilt by a theme change)
    // drops the range; apply it again when the chart is shown.
    CUR.needRange = !$('#chart').clientWidth;
    CUR.C.chart.timeScale().setVisibleLogicalRange({ from: len - n, to: len + 5 });
  }
  document.querySelectorAll('#range button').forEach(b => b.classList.toggle('on', +b.dataset.n === n));
}

function toggleRsi() {
  const on = !store.get(K.rsi);
  store.set(K.rsi, on);
  renderMaMenu();
  const C = CUR.C;
  if (!C || !C.rsi) return;
  if (on) {
    const bars = barsOf(CUR.sym);
    const vals = rsiArr(bars.map(b => b.close));
    C.rsi.setData(bars.map((b, i) => vals[i] == null ? { time: b.time } : { time: b.time, value: vals[i] }));
  } else {
    C.rsi.setData([]);
  }
}

/* Lines on the chart. Fixed ones are price lines with a title; the ones you
   can move also get a pill on the left that is dragged by touch. */
function drawOverlays() {
  const C = CUR.C, sym = CUR.sym;
  if (!C || !CANDLES[sym]) return;
  clearLines(C);
  const pills = [];
  const bars = barsOf(sym);
  const ref = priceOf(sym);

  srLevels(bars, ref).forEach(l => addLine(C, l.p, C.T.ink, '', l.n > 1 ? 2 : 1, 1, false));

  if (CUR.mode === 'setup' && CUR.S) {
    const S = CUR.S;
    [['entry', 'כניסה', C.T.entry], ['stop', 'סטופ', C.T.down], ['target', 'יעד', C.T.up]].forEach(([k, name, col]) => {
      pills.push({ kind: k, name, p: S[k], line: addLine(C, S[k], col, '', 0, 2, false), drag: true });
    });
  } else {
    openTrades().filter(t => t.s === sym).forEach(t => {
      addLine(C, t.entry, C.T.entry, 'כניסה', 2, 1);
      addLine(C, t.stop, C.T.down, 'סטופ', 0, 2);
      if (t.target) addLine(C, t.target, C.T.up, 'יעד', 0, 2);
    });
    SETUPS.filter(s => s.s === sym).forEach(s => {
      addLine(C, s.entry, C.T.entry, 'כניסה', 0, 2);
      addLine(C, s.stop, C.T.down, 'סטופ', 2, 1);
      addLine(C, s.target, C.T.up, 'יעד', 2, 1);
    });
  }
  (LINES[sym] || []).forEach(l => {
    pills.push({ kind: 'user', id: l.id, p: l.p, line: addLine(C, l.p, C.T.ink, '', 0, 1, false), drag: true, del: true });
  });
  ALERTS.filter(a => a.s === sym).forEach(a => {
    pills.push({ kind: 'alert', id: a.id, p: a.p, line: addLine(C, a.p, C.T.alert, '', 2, 1, false), drag: true, del: true });
  });
  renderPills(pills);
  renderSetupPanel();
}

function pillText(p) {
  if (p.kind === 'user') return '$' + fmt(p.p);
  if (p.kind === 'alert') return '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-.1em;margin-left:4px"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg> $' + fmt(p.p);
  return p.name + ' $' + fmt(p.p);
}

function renderPills(list) {
  const box = $('#pills');
  box.innerHTML = '';
  CUR.pills = list.map(p => {
    const el = document.createElement('div');
    el.className = 'pill ' + p.kind;
    el.innerHTML = '<span class="grip" aria-hidden="true">⋮⋮</span><span class="lab"></span>' +
      (p.del ? '<button class="x" aria-label="מחק">✕</button>' : '');
    el.querySelector('.lab').innerHTML = pillText(p);
    if (p.del) el.querySelector('.x').addEventListener('click', e => {
      e.stopPropagation();
      if (confirmTap(e.currentTarget, 'מחק')) deletePill(p);
    });
    if (p.drag) {
      bindDrag(el, p);
      // Keyboard and screen readers: arrows move the line one tick.
      el.tabIndex = 0;
      el.setAttribute('role', 'slider');
      el.setAttribute('aria-valuetext', pillText(p));
      el.addEventListener('keydown', e => {
        const d = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        movePill(p, p.p + d * tickSize(p.p));
      });
      el.addEventListener('keyup', e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') commitPill(p); });
    }
    box.appendChild(el);
    p.el = el;
    return p;
  });
  requestAnimationFrame(layoutPills);
}

function layoutPills() {
  const C = CUR.C;
  if (!C || $('#chartBox').hidden) return;
  const h = C.chart.paneSize().height;
  const placed = [];
  CUR.pills.map(p => ({ p, y: C.candles.priceToCoordinate(p.p) }))
    .sort((a, b) => a.y - b.y)
    .forEach(({ p, y }) => {
      const show = y != null && y > 8 && y < h - 8;
      p.el.style.display = show ? '' : 'none';
      if (!show) return;
      p.el.style.top = y + 'px';
      // Close prices would stack pills on top of each other; set them side by side.
      let x = 6;
      placed.filter(q => Math.abs(q.y - y) < 32).sort((a, b) => a.x - b.x)
        .forEach(q => { if (q.x < x + 1 && q.x + q.w + 6 > x) x = q.x + q.w + 6; });
      p.el.style.left = x + 'px';
      placed.push({ y, x, w: p.el.offsetWidth });
    });
}

function bindDrag(el, p) {
  let active = false;
  el.addEventListener('pointerdown', e => {
    if (e.target.closest('.x')) return;
    e.preventDefault();
    active = true;
    el.setPointerCapture(e.pointerId);
    el.classList.add('drag');
    CUR.lock = keyPrices().concat(CUR.pills.map(x => x.p));
    haptic(5);
  });
  el.addEventListener('pointermove', e => {
    if (!active) return;
    const C = CUR.C;
    const rect = $('#chart').getBoundingClientRect();
    const h = C.chart.paneSize().height;
    const y = clamp(e.clientY - rect.top, 10, h - 10);
    const price = C.candles.coordinateToPrice(y);
    if (price == null) return;
    movePill(p, price);
  });
  const end = () => {
    if (!active) return;
    active = false;
    el.classList.remove('drag');
    CUR.lock = null;
    commitPill(p);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function movePill(p, price) {
  if (p.kind === 'entry' || p.kind === 'stop' || p.kind === 'target') {
    const S = CUR.S;
    if (p.kind === 'entry') price = clamp(price, S.stop + 0.01, S.target - 0.01);
    if (p.kind === 'stop') price = clamp(price, 0.01, S.entry - 0.01);
    if (p.kind === 'target') price = Math.max(price, S.entry + 0.01);
    S[p.kind] = r2(price);
    if (!S.qtyTouched) S.qty = autoQty(S.entry, S.stop);
    paintSetupNums();
  }
  p.p = r2(Math.max(0.01, price));
  p.line.applyOptions({ price: p.p });
  p.el.querySelector('.lab').innerHTML = pillText(p);
  p.el.setAttribute('aria-valuetext', pillText(p));
  layoutPills();
}

function commitPill(p) {
  if (p.kind === 'user') {
    const l = (LINES[CUR.sym] || []).find(x => x.id === p.id);
    if (l) { l.p = p.p; saveLines(); }
  } else if (p.kind === 'alert') {
    const a = ALERTS.find(x => x.id === p.id);
    if (a) {
      a.p = p.p;
      const ref = priceOf(a.s);
      a.d = ref != null && a.p < ref ? 'below' : 'above';
      saveAlerts();
      toast('ההתראה עודכנה ל-' + ltrT('$' + fmt(a.p)));
    }
  }
  CUR.C.candles.applyOptions({});      // re-run autoscale with the new prices
  requestAnimationFrame(layoutPills);
}

function deletePill(p) {
  if (p.kind === 'user') {
    LINES[CUR.sym] = (LINES[CUR.sym] || []).filter(x => x.id !== p.id);
    saveLines();
  } else if (p.kind === 'alert') {
    ALERTS = ALERTS.filter(x => x.id !== p.id);
    saveAlerts();
    toast('ההתראה נמחקה');
  }
  drawOverlays();
}

/* New lines start in the middle of what is on screen, ready to drag. */
function midPrice() {
  const C = CUR.C;
  const y = C.chart.paneSize().height / 2;
  const p = C.candles.coordinateToPrice(y);
  return p == null ? priceOf(CUR.sym) : r2(p);
}
function addUserLine() {
  if (!CUR.C || !CANDLES[CUR.sym]) return;
  (LINES[CUR.sym] = LINES[CUR.sym] || []).push({ id: uid(), p: midPrice() });
  saveLines();
  drawOverlays();
  toast('גרור את הקו למקום');
}
function addAlertLine() {
  if (!CUR.C || !CANDLES[CUR.sym]) return;
  const ref = priceOf(CUR.sym);
  // One ATR above the price: close enough to drag, and a typical breakout level.
  const a = atr(barsOf(CUR.sym));
  const p = ref != null && a ? r2(ref + a) : midPrice();
  ALERTS.push({ id: uid(), s: CUR.sym, p, d: ref != null && p < ref ? 'below' : 'above' });
  saveAlerts();
  drawOverlays();
  toast(ghToken() ? 'גרור את ההתראה למחיר הרצוי' : 'התראה נוספה — חבר GitHub כדי שתגיע ל-ntfy');
}

/* ------------------------------------------------------- averages menu */
function renderMaMenu() {
  const box = $('#maMenu .more-m');
  if (!box) return;
  const row = (on, label, sw, act, hi) =>
    `<div class="ma-row"><button type="button" class="ma-on${on ? ' on' : ''}" aria-pressed="${on}" onclick="${act}">` +
    `<span class="ck" aria-hidden="true"></span>${sw ? `<i style="background:var(--${sw})"></i>` : ''}${label}</button>${hi || ''}</div>`;
  box.innerHTML = MAS.map(m => {
    const on = MASET.on.includes(m.k), hi = MASET.hi.includes(m.k);
    return row(on, maName(m), m.tok, `toggleMa('${m.k}')`,
      `<button type="button" class="ma-hi${hi ? ' on' : ''}" aria-pressed="${hi}" onclick="toggleMaHi('${m.k}')">הדגש</button>`);
  }).join('') + row(!!store.get(K.rsi), 'RSI 14', '', 'toggleRsi()');
}
function setMas(on, hi) {
  MASET = { on: MAS.map(m => m.k).filter(k => on.includes(k)), hi: hi.filter(k => on.includes(k)) };
  store.set(K.mas, MASET);
  queueState();
  renderMaMenu();
  if (CUR.C && CANDLES[CUR.sym]) { paintMas(CUR.C, barsOf(CUR.sym)); paintLegend(); }
}
function toggleMa(k) {
  const on = MASET.on.includes(k) ? MASET.on.filter(x => x !== k) : MASET.on.concat(k);
  setMas(on, MASET.hi);
}
function toggleMaHi(k) {
  const hi = MASET.hi.includes(k) ? MASET.hi.filter(x => x !== k) : MASET.hi.concat(k);
  setMas(MASET.on.includes(k) ? MASET.on : MASET.on.concat(k), hi);
}

/* ------------------------------------------------------------- drawings
   Trend lines and rays are kept per symbol; the ruler is only for now.
   A point is a bar (its date, plus bars past the last one) and a price, so
   it stays put as new days come in. The magnet pulls a tap to the bar's
   high, low, open or close when one is close. */
const TOOL_HINT = { trend: 'קו מגמה', ray: 'קרן', ruler: 'סרגל' };
const DRAW = {
  req: null,
  attached(p) { DRAW.req = p.requestUpdate; },
  detached() { DRAW.req = null; },
  updateAllViews() {},
  paneViews() { return DRAW.views; },
  views: [{ zOrder: () => 'top',
            renderer: () => ({ draw: tgt => tgt.useMediaCoordinateSpace(s => paintDraws(s.context, s.mediaSize)) }) }]
};
const redraw = () => { if (DRAW.req) DRAW.req(); };

function toAnchor(i, p) {
  const bars = barsOf(CUR.sym), last = bars.length - 1;
  const j = clamp(i, 0, last);
  return { t: bars[j].time, o: i - j, p: Math.round(p * 1e4) / 1e4 };
}
function anchorIdx(a) {
  const bars = barsOf(CUR.sym);
  let lo = 0, hi = bars.length - 1;            // first bar on or after the date
  while (lo < hi) { const m = (lo + hi) >> 1; if (bars[m].time < a.t) lo = m + 1; else hi = m; }
  return lo + (a.o || 0);
}
function anchorXY(a) {
  const C = CUR.C;
  const x = C.chart.timeScale().logicalToCoordinate(anchorIdx(a));
  const y = C.candles.priceToCoordinate(a.p);
  return x == null || y == null ? null : { x, y };
}
function pointAnchor(param) {
  const C = CUR.C, bars = barsOf(CUR.sym);
  if (!param.point || param.logical == null || !bars.length) return null;
  const i = Math.round(param.logical);
  let p = C.candles.coordinateToPrice(param.point.y);
  if (p == null) return null;
  const b = bars[i];
  if (b) {
    let best = 16;
    [b.high, b.low, b.open, b.close].forEach(v => {
      const d = Math.abs(C.candles.priceToCoordinate(v) - param.point.y);
      if (d < best) { best = d; p = v; }
    });
  }
  return toAnchor(i, p);
}
/* Where a drawing starts and ends on screen; a ray runs off the edge. */
function drawEnds(d) {
  const a = anchorXY(d.a), b = anchorXY(d.b);
  if (!a || !b) return null;
  let e = b;
  if (d.k === 'ray') {
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    if (len) e = { x: a.x + dx / len * 1e4, y: a.y + dy / len * 1e4 };
  }
  return { a, b, e };
}
function segDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  const t = L ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / L, 0, 1) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function paintDraws(ctx, size) {
  const C = CUR.C;
  if (!C || !CUR.sym || !CANDLES[CUR.sym]) return;
  const T = C.T;
  const dot = (pt, col) => {
    ctx.beginPath(); ctx.arc(pt.x, pt.y, 4.5, 0, 7);
    ctx.fillStyle = T.bg; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
  };
  let del = null;
  const list = (DRAWS[CUR.sym] || []).concat(CUR.draft && CUR.draft.k !== 'ruler' ? [CUR.draft] : []);
  list.forEach(d => {
    const g = drawEnds(d);
    if (!g) return;
    const sel = d.id && d.id === CUR.selDraw;
    ctx.strokeStyle = T.ink;
    ctx.lineWidth = sel ? 2.5 : 1.5;
    ctx.setLineDash(d === CUR.draft ? [6, 4] : []);
    ctx.beginPath(); ctx.moveTo(g.a.x, g.a.y); ctx.lineTo(g.e.x, g.e.y); ctx.stroke();
    ctx.setLineDash([]);
    if (sel || d === CUR.draft) { dot(g.a, T.ink); if (d.a !== d.b) dot(g.b, T.ink); }
    if (sel) del = { x: (g.a.x + g.b.x) / 2, y: (g.a.y + g.b.y) / 2 };
  });
  const r = CUR.ruler || (CUR.draft && CUR.draft.k === 'ruler' ? CUR.draft : null);
  if (r) paintRuler(ctx, size, r, T, C.font);
  // The delete button follows the selected line.
  const btn = $('#drawDel');
  btn.hidden = !del;
  if (del) {
    btn.style.left = clamp(del.x, 40, size.width - 40) + 'px';
    btn.style.top = clamp(del.y - 30, 18, size.height - 18) + 'px';
  }
}

function paintRuler(ctx, size, r, T, font) {
  const a = anchorXY(r.a), b = anchorXY(r.b);
  if (!a || !b) return;
  const up = r.b.p >= r.a.p, col = up ? T.up : T.down;
  const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
  ctx.globalAlpha = 0.14; ctx.fillStyle = col; ctx.fillRect(x0, y0, w, h);
  ctx.globalAlpha = 1; ctx.strokeStyle = col; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  if (r.a === r.b) return;
  const dp = r.b.p - r.a.p, pct = r.a.p ? dp / r.a.p * 100 : 0;
  const n = Math.round(anchorIdx(r.b) - anchorIdx(r.a));
  const at = atr(barsOf(CUR.sym));
  const l1 = (dp >= 0 ? '+' : '−') + fmt(Math.abs(dp)) + '  (' + (pct >= 0 ? '+' : '−') + fmt(Math.abs(pct)) + '%)';
  const l2 = Math.abs(n) + ' נרות' + (at ? ' · ' + fmt(Math.abs(dp) / at, 1) + ' ATR' : '');
  ctx.font = '600 12px ' + font;
  const bw = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 20, bh = 40;
  const bx = clamp((a.x + b.x) / 2 - bw / 2, 4, size.width - bw - 4);
  const by = clamp(up ? y0 - bh - 6 : y0 + h + 6, 4, size.height - bh - 4);
  ctx.fillStyle = col;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 8); else ctx.rect(bx, by, bw, bh);
  ctx.fill();
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(l1, bx + bw / 2, by + 13);
  ctx.direction = 'rtl';
  ctx.fillText(l2, bx + bw / 2, by + 28);
  ctx.direction = 'ltr';
}

function drawHint(text) {
  const el = $('#drawHint');
  el.hidden = !text;
  if (text) el.querySelector('span').textContent = text;
}
function pickTool(k) {
  document.querySelectorAll('details.more[open]').forEach(d => { d.open = false; });
  if (!CUR.C || !CANDLES[CUR.sym]) return;
  CUR.tool = k; CUR.draft = null; CUR.ruler = null; CUR.selDraw = null;
  drawHint(TOOL_HINT[k] + ': ' + (WIDE.matches ? 'לחץ' : 'הקש') + ' על נקודת ההתחלה');
  redraw();
}
function cancelTool() {
  CUR.tool = null; CUR.draft = null;
  drawHint('');
  redraw();
}
function onChartClick(param) {
  if (!CUR.C || !CANDLES[CUR.sym]) return;
  const pt = pointAnchor(param);
  const shift = param.sourceEvent && param.sourceEvent.shiftKey;
  if (!CUR.tool && shift && pt) pickTool('ruler');     // Shift+click measures, as on most chart sites
  if (CUR.tool) {
    if (!pt) return;
    if (!CUR.draft) {
      CUR.draft = { k: CUR.tool, a: pt, b: pt };
      drawHint(TOOL_HINT[CUR.tool] + ': ' + (WIDE.matches ? 'לחץ' : 'הקש') + ' על נקודת הסיום');
      haptic(5);
    } else {
      const d = CUR.draft;
      if (d.k === 'ruler') CUR.ruler = { k: 'ruler', a: d.a, b: pt };
      else if (pt.t !== d.a.t || pt.o !== d.a.o || pt.p !== d.a.p) {
        (DRAWS[CUR.sym] = DRAWS[CUR.sym] || []).push({ id: uid(), k: d.k, a: d.a, b: pt });
        saveDraws();
      }
      haptic(8);
      cancelTool();
    }
    redraw();
    return;
  }
  // No tool: a tap clears the ruler, or picks the line under it.
  CUR.ruler = null;
  CUR.selDraw = null;
  if (param.point) {
    let best = 12;
    (DRAWS[CUR.sym] || []).forEach(d => {
      const g = drawEnds(d);
      const dist = g ? segDist(param.point, g.a, g.e) : 1e9;
      if (dist < best) { best = dist; CUR.selDraw = d.id; }
    });
  }
  redraw();
}
/* The chart's own click event drops a second click that comes quickly, so
   taps are read here: a short press that did not move (a drag pans). */
function bindChartTaps() {
  const el = $('#chart');
  if (el.dataset.taps) return;
  el.dataset.taps = '1';
  let down = null;
  el.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; CUR.touch = e.pointerType === 'touch'; }, true);
  el.addEventListener('pointerup', e => {
    const d = down;
    down = null;
    if (!d || !CUR.C || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8 || Date.now() - d.t > 600) return;
    const r = el.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const pane = CUR.C.chart.paneSize();
    if (x > pane.width || y > pane.height) return;
    onChartClick({ point: { x, y }, logical: CUR.C.chart.timeScale().coordinateToLogical(x), sourceEvent: e });
  }, true);
}
function onChartMove(param) {
  if (!CUR.draft || !param.point || CUR.touch) return;     // by touch the line waits for the second tap
  const pt = pointAnchor(param);
  if (pt) { CUR.draft.b = pt; redraw(); }
}
function deleteDraw() {
  DRAWS[CUR.sym] = (DRAWS[CUR.sym] || []).filter(d => d.id !== CUR.selDraw);
  if (!DRAWS[CUR.sym].length) delete DRAWS[CUR.sym];
  CUR.selDraw = null;
  saveDraws();
  redraw();
  toast('הקו נמחק');
}
function clearDraws(btn) {
  const n = (DRAWS[CUR.sym] || []).length + (CUR.ruler ? 1 : 0);
  if (!n) { btn.closest('details').open = false; toast('אין ציורים בגרף הזה'); return; }
  if (!confirmTap(btn, 'למחוק ' + n + '?')) return;
  btn.closest('details').open = false;
  delete DRAWS[CUR.sym];
  CUR.ruler = null; CUR.selDraw = null;
  saveDraws();
  redraw();
  toast('הציורים נמחקו');
}
document.addEventListener('keydown', e => {
  if (TAB !== 'chart' || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  if (e.key === 'Escape' && (CUR.tool || CUR.ruler || CUR.selDraw)) { CUR.ruler = null; CUR.selDraw = null; cancelTool(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && CUR.selDraw) { e.preventDefault(); deleteDraw(); }
});

function paintHead() {
  const sym = CUR.sym;
  if (!sym) return;
  $('#cSym').textContent = sym;
  const bars = barsOf(sym);
  const p = priceOf(sym);
  const px = $('#cPx');
  px.textContent = p == null ? '' : '$' + fmt(p);
  if (p != null && CUR.pxSym === sym && CUR.px != null && p !== CUR.px) flash(px, p > CUR.px);
  CUR.px = p; CUR.pxSym = sym;
  const n = bars.length;
  const prev = n >= 2 ? bars[n - 2].close : null;
  const chg = (p != null && prev) ? (p / prev - 1) * 100 : null;
  const el = $('#cChg');
  el.textContent = chg == null ? '' : pctFmt(chg, 2);
  el.className = 'chg ' + cls(chg);
  const last = n ? bars[n - 1] : null;
  // "Live" only for a fresh Finnhub quote; the runner's prices can be 15 minutes behind.
  const q = PX[sym];
  const live = q && q.live && Date.now() - q.at < 120e3;
  paintPos();
  $('#cSub').textContent = !last ? ''
    : (q ? (live ? 'מחיר חי' : 'מחיר מ-' + stamp(q.at)) : 'נר אחרון ' + heDate(last.time)) +
      (last.live ? ' · נר יומי בבנייה' : '');
}

function paintLegend() {
  const C = CUR.C, sym = CUR.sym;
  const bars = barsOf(sym);
  if (!bars.length) { $('#cLegend').innerHTML = ''; return; }
  const cl = bars.map(b => b.close);
  // Tap an average to highlight it.
  const parts = MAS.filter(m => MASET.on.includes(m.k)).map(m => {
    const arr = maArr(m, cl);
    const v = arr[arr.length - 1];
    const hi = MASET.hi.includes(m.k);
    return v == null ? '' : `<button type="button" class="lg${hi ? ' hi' : ''}" aria-pressed="${hi}" onclick="toggleMaHi('${m.k}')">` +
      `<i style="background:${C.T[m.tok]}"></i>${maName(m)} ${fmt(v)}</button>`;
  });
  const a = atr(bars);
  if (a) parts.push(`<span>ATR ${fmt(a)}</span>`);
  const d = erDays(CANDLES[sym] && CANDLES[sym].er);
  if (d != null && d <= 30) parts.push(`<span class="er">דוח ${erWhen(d)}</span>`);
  $('#cLegend').innerHTML = parts.join('');
}

function paintChartLive() {
  if (!CUR.sym || !CUR.C || !CANDLES[CUR.sym]) return;
  const bars = barsOf(CUR.sym);
  const last = bars[bars.length - 1];
  if (last && last.live) {
    try { CUR.C.candles.update({ time: last.time, open: last.open, high: last.high, low: last.low, close: last.close }); }
    catch (e) { drawMain(false); }
  }
  paintHead();
  if (CUR.mode === 'setup') paintSetupNums();
}

/* ------------------------------------------------------------ setup editor */
function startSetup(rec) {
  const sym = CUR.sym;
  const bars = barsOf(sym);
  if (!bars.length) return;
  if (rec) {
    CUR.S = { entry: rec.entry, stop: rec.stop, target: rec.target, qty: rec.qty,
              qtyTouched: rec.qty != null, tag: rec.tag, note: rec.note,
              editId: rec.id };
  } else {
    const p = priceOf(sym);
    const a = atr(bars) || p * 0.02;
    const entry = r2(p);
    // The nearest swing low that is a sensible distance away, else 2 ATR.
    const lows = pivots(bars, 3, Math.max(0, bars.length - 60)).lo.map(x => x.p)
      .filter(x => x < entry - 0.8 * a && x > entry - 4 * a).sort((x, y) => y - x);
    const stop = r2(Math.max(0.01, lows.length ? lows[0] - 0.1 * a : entry - 2 * a));
    const target = r2(entry + 2 * (entry - stop));
    CUR.S = { entry, stop, target, qty: autoQty(entry, stop), qtyTouched: false,
              tag: '', note: '', editId: null };
  }
  CUR.mode = 'setup';
  drawOverlays();
  CUR.C.candles.applyOptions({});
  $('#chartWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
  haptic(10);
}

function cancelSetup() {
  CUR.mode = 'view';
  CUR.S = null;
  drawOverlays();
}

function tickSize(p) { return p < 10 ? 0.01 : p < 100 ? 0.05 : 0.1; }

function nudge(k, dir) {
  const S = CUR.S;
  if (!S) return;
  const p = CUR.pills.find(x => x.kind === k);
  if (p) movePill(p, S[k] + dir * tickSize(S[k]));
  CUR.C.candles.applyOptions({});
}

function tagOptions() {
  const seen = new Set();
  TRADES.concat(SETUPS).forEach(x => { if (x.tag) seen.add(x.tag); });
  return [...seen].sort().map(t => `<option value="${esc(t)}">`).join('');
}

/* The chart's main action sits in a bar that stays above the tab bar, so it
   is never below the fold on a phone. */
function paintCta() {
  const bar = $('#ctaBar'), sym = CUR.sym;
  if (!sym || !CANDLES[sym]) bar.innerHTML = '';
  else if (CUR.mode === 'setup' && CUR.S) {
    bar.innerHTML = `<div class="btns"><button class="btn" onclick="saveSetup(this)">שמור סטאפ</button>
      <button class="btn text" onclick="cancelSetup()">בטל</button></div>`;
  } else if (!openTrades().some(x => x.s === sym) && !SETUPS.some(x => x.s === sym)) {
    bar.innerHTML = `<button class="btn" onclick="startSetup()">סטאפ חדש על ${sym}</button>`;
  } else bar.innerHTML = '';
}

function renderSetupPanel() {
  paintCta();
  paintPos();
  const box = $('#setupPanel');
  const sym = CUR.sym;
  if (!sym) { box.innerHTML = ''; return; }
  if (CUR.mode === 'setup' && CUR.S) {
    const S = CUR.S;
    box.innerHTML = `<section class="card" aria-label="בניית סטאפ">
      <h2 class="card-t">${S.editId ? 'עריכת סטאפ' : 'סטאפ חדש'} · ${sym}</h2>
      <p class="hint">גרור את התגיות על הגרף. ± לכוונון עדין.</p>
      <div id="setupNums"></div>
      <div class="frow">
        <label class="fld"><span>כמות מניות</span>
          <input id="su-qty" inputmode="decimal" value="${S.qty || ''}"
                 oninput="CUR.S.qtyTouched = this.value !== ''; CUR.S.qty = parseFloat(this.value) || null; paintSetupNums(true)"></label>
        <label class="fld"><span>סוג סטאפ</span>
          <input id="su-tag" list="tagList" value="${esc(S.tag)}" placeholder="פריצה" autocomplete="off"
                 oninput="CUR.S.tag = this.value"></label>
      </div>
      ${riskCfg().acct ? '' : `<p class="hint">כדי שהכמות תחושב לבד לפי הסיכון,
        <button class="lnk" onclick="goTab('settings', 's-acct')">הגדר גודל תיק</button>.</p>`}
      <datalist id="tagList">${tagOptions()}</datalist>
      <div class="frow">
        <label class="fld"><span>הערה</span>
          <input id="su-note" value="${esc(S.note)}" placeholder="למה הסטאפ הזה" autocomplete="off"
                 oninput="CUR.S.note = this.value"></label>
      </div>
      <p class="hint bell-hint">${BELL} מחיר הכניסה הוא גם התראה: ${ghToken()
        ? 'תקבל הודעה ב-ntfy כשהמחיר מגיע אליו.' : 'חבר GitHub בהגדרות כדי שההודעה תגיע ל-ntfy.'}</p>
      <div class="btns"><button class="btn ghost" onclick="enterNow(this)">כבר נכנסתי, פתח עסקה</button></div>
    </section>`;
    paintSetupNums();
    return;
  }
  box.innerHTML = '';
}

/* A trade or setup on this symbol shows as a capsule beside its name; the
   chart already draws its levels. Tapping it opens the trade or the setup. */
function paintPos() {
  const el = $('#cPos'), sym = CUR.sym;
  if (!el) return;
  const t = sym && CUR.mode !== 'setup' && openTrades().find(x => x.s === sym);
  const s = sym && CUR.mode !== 'setup' && !t && SETUPS.find(x => x.s === sym);
  let html = '';
  if (t) {
    const n = tradeNow(t);
    const v = n.p == null ? '' : ' · ' + ltr(rFmt(n.r)) + (n.total != null ? ' · ' + ltr(signed(n.total)) : '');
    html = `<button class="pos-pill ${n.p == null ? '' : cls(n.r)}" type="button" onclick="openDetail('t', ${t.id})">עסקה פתוחה${v}</button>`;
  } else if (s) {
    html = `<button class="pos-pill setup" type="button" onclick="startSetup(findSetup(${s.id}))">סטאפ ממתין · כניסה ${ltr(usd(s.entry))} · ערוך</button>`;
  }
  if (el.innerHTML !== html) el.innerHTML = html;
}

function guardsFor(sym, e, s, t, qty) {
  const out = [];
  const bars = barsOf(sym);
  const R = e - s;
  const rr = (t - e) / R;
  if (rr < 1.5) out.push(['bad', `יחס סיכוי/סיכון ${fmt(rr, 1)}:1 — נמוך מדי`]);
  else if (rr < 2) out.push(['warn', `יחס סיכוי/סיכון ${fmt(rr, 1)}:1 — גבולי`]);
  const a = atr(bars);
  if (a) {
    const k = R / a;
    if (k < 1) out.push(['bad', `הסטופ במרחק ${fmt(k, 1)} ATR — בתוך התנודה היומית, ייצא מרעש`]);
    else if (k > 4) out.push(['warn', `הסטופ במרחק ${fmt(k, 1)} ATR — רחב, הכמות תצא קטנה`]);
  }
  const d = erDays(CANDLES[sym] && CANDLES[sym].er);
  if (d != null && d <= 14) out.push([d <= 5 ? 'bad' : 'warn', `דוח ${erWhen(d)} — גאפ יכול לדלג מעל הסטופ`]);
  const s50 = smaLast(bars, 50), s200 = smaLast(bars, 200);
  if (s200 && e < s200) out.push(['warn', 'הכניסה מתחת לממוצע 200 — נגד המגמה הראשית']);
  else if (s50 && e < s50) out.push(['warn', 'הכניסה מתחת לממוצע 50']);
  const c = riskCfg();
  if (c.acct && qty && qty * e > c.acct) out.push(['warn', 'הפוזיציה גדולה מהתיק']);
  if (openTrades().some(x => x.s === sym)) out.push(['warn', 'כבר יש עסקה פתוחה ב-' + sym]);
  return out;
}
function guardsHtml(list) {
  return list.map(g => `<div class="guard ${g[0]}"><i>${g[0] === 'bad' ? '!' : 'i'}</i><span>${esc(g[1])}</span></div>`).join('');
}

function paintSetupNums(fromQty) {
  const S = CUR.S, box = $('#setupNums');
  if (!S || !box) return;
  const p = priceOf(CUR.sym);
  const a = atr(barsOf(CUR.sym));
  const R = S.entry - S.stop;
  const rr = (S.target - S.entry) / R;
  const c = riskCfg();
  const dist = v => (p ? pctFmt((v / p - 1) * 100) + ' מהמחיר' : '');
  const lv = (k, name, sub) => `<div class="lv ${k}"><div class="k">${name}</div>
      <div class="val">${usd(S[k])}</div><div class="d">${sub}</div>
      <div class="nudge"><button onclick="nudge('${k}',-1)" aria-label="הורד ${name}">−</button>
        <button onclick="nudge('${k}',1)" aria-label="העלה ${name}">+</button></div></div>`;
  const risk = S.qty ? S.qty * R : null;
  box.innerHTML = `<div class="levels3">
      ${lv('entry', 'כניסה', dist(S.entry))}
      ${lv('stop', 'סטופ', pctFmt((S.stop / S.entry - 1) * 100) + (a ? ' · ' + fmt(R / a, 1) + ' ATR' : ''))}
      ${lv('target', 'יעד', pctFmt((S.target / S.entry - 1) * 100))}
    </div>
    <div class="metrics">
      <div class="metric"><div class="k">סיכוי / סיכון</div><div class="v ${rr >= 2 ? 'up' : rr < 1.5 ? 'down' : ''}">${fmt(rr, 1)} : 1</div></div>
      <div class="metric"><div class="k">סיכון למניה</div><div class="v">${usd(R)}</div></div>
      <div class="metric"><div class="k">סיכון כולל</div><div class="v">${risk == null ? '—' : usd(risk)}
        ${risk != null && c.acct ? `<small>${fmt(risk / c.acct * 100, 1)}%</small>` : ''}</div></div>
      <div class="metric"><div class="k">גודל פוזיציה</div><div class="v">${S.qty ? usd(S.qty * S.entry) : '—'}
        ${S.qty && c.acct ? `<small>${fmt(S.qty * S.entry / c.acct * 100, 0)}%</small>` : ''}</div></div>
    </div>
    <div class="guards">${guardsHtml(guardsFor(CUR.sym, S.entry, S.stop, S.target, S.qty))}</div>`;
  const q = $('#su-qty');
  if (q && !fromQty && !S.qtyTouched) q.value = S.qty || '';
}

function readSetupForm() {
  const S = CUR.S;
  if (!(S.stop < S.entry && S.target > S.entry)) { toast('הסטופ מתחת לכניסה והיעד מעליה'); return null; }
  const qty = parseFloat($('#su-qty').value);
  return {
    s: CUR.sym, entry: S.entry, stop: S.stop, target: S.target,
    qty: qty > 0 ? qty : null, tag: $('#su-tag').value.trim(), note: $('#su-note').value.trim(),
    alert: true                  // every setup's entry is an alert
  };
}

function saveSetup(btn) {
  if (busy(btn)) return;
  const f = readSetupForm();
  if (!f) return;
  const ref = priceOf(f.s);
  const old = CUR.S.editId ? findSetup(CUR.S.editId) : null;
  const rec = Object.assign({ id: old ? old.id : uid(), created: old ? old.created : isoDay() }, f,
                            { dir: ref != null && f.entry < ref ? 'below' : 'above' });
  SETUPS = old ? SETUPS.map(s => (s.id === old.id ? rec : s)) : [rec].concat(SETUPS);
  saveSetups();
  CUR.mode = 'view';
  CUR.S = null;
  drawOverlays();
  haptic(12);
  toast(ghToken() ? 'הסטאפ נשמר · התראה על ' + ltrT(usd(f.entry)) + ' פעילה' : 'הסטאפ נשמר · חבר GitHub כדי לקבל את ההתראה');
}

function enterNow(btn) {
  if (busy(btn)) return;
  const f = readSetupForm();
  if (!f) return;
  if (CUR.S.editId) SETUPS = SETUPS.filter(s => s.id !== CUR.S.editId);
  const t = createTrade(f);
  saveSetups();
  CUR.mode = 'view';
  CUR.S = null;
  drawMain(false);
  haptic(14);
  toast('עסקה ב-' + t.s + ' נפתחה');
}

/* =========================================================== active tab */
const MINIS = new Map();      // key -> chart bundle
const PANEL = {};             // card key -> panel kind

function destroyMinis(prefix) {
  for (const [k, C] of MINIS) {
    if (k.startsWith(prefix)) { try { C.chart.remove(); } catch (e) {} MINIS.delete(k); }
  }
}

/* Trades closest to their stop first, then setups closest to their entry:
   what may need a decision soonest is at the top. */
function stopRoom(t) {
  const p = priceOf(t.s);
  return p == null ? Infinity : (p - t.stop) / riskPS(t);
}
function entryGap(s) {
  const p = priceOf(s.s);
  if (p == null) return Infinity;
  const hit = s.dir === 'below' ? p <= s.entry : p >= s.entry;
  return hit ? -1 : Math.abs(s.entry / p - 1);
}

function renderActive() {
  destroyMinis('a');
  for (const k in TRAIL_HTML) delete TRAIL_HTML[k];   // the cards below are new DOM
  const open = openTrades().slice().sort((a, b) => stopRoom(a) - stopRoom(b));
  const setups = SETUPS.slice().sort((a, b) => entryGap(a) - entryGap(b));
  $('#tradesList').innerHTML = open.length ? '<div class="tiles">' + open.map(t => tileHtml('t', t)).join('') + '</div>'
    : '<div class="empty-card">אין עסקאות פתוחות.<br>כשתיכנס לסטאפ, העסקה תופיע כאן עם המלצות לסטופ נגרר.</div>';
  $('#setupsList').innerHTML = setups.length ? '<div class="tiles">' + setups.map(s => tileHtml('s', s)).join('') + '</div>'
    : `<div class="empty-card">אין סטאפים ממתינים.
         <button class="btn tinted" onclick="goTab('chart'); $('#q').focus()">בנה סטאפ על הגרף</button></div>`;
  renderSheet();
  paintActiveLive();
  // Tiles draw from the daily bars; fetch any not loaded yet.
  [...new Set([...open, ...setups].map(o => o.s))].forEach(sym => {
    if (!CANDLES[sym]) loadCandles(sym).then(c => { if (c) paintActiveLive(); }).catch(() => {});
  });
}

/* ---- Tiles, after the Stocks widget: symbol, price, where it stands, and a
   month of closes with the entry level dashed across it. */
const BELL = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
function monoHue(sym) { let h = 0; for (const c of sym) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

/* The company logo the runner saved to data/logos, over a letter circle that
   stays when there is none. A miss is remembered so repaints don't refetch. */
const LOGO_MISS = new Set();
const LOGO_DARK = new Map();          // sym -> the logo is white on clear, so it needs a dark disc
function logoHtml(sym, size) {
  return `<span class="mono ${size || ''}${LOGO_DARK.get(sym) ? ' logo-dark' : ''}" style="--h:${monoHue(sym)}" aria-hidden="true">${esc(sym[0])}` +
    (LOGO_MISS.has(sym) ? '' : `<img src="data/logos/${encodeURIComponent(sym)}.png" alt="" ` +
      `onload="logoLoad(this, '${esc(sym)}')" onerror="logoMiss(this, '${esc(sym)}')">`) + '</span>';
}
function logoMiss(img, sym) { LOGO_MISS.add(sym); img.remove(); }
/* Once per symbol: a logo with a clear background whose visible pixels are
   nearly all white would vanish on the white disc. */
function logoLoad(img, sym) {
  if (LOGO_DARK.has(sym)) return;
  let dark = false;
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 24;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    let shown = 0, clear = 0, lum = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 32) { clear++; continue; }
      if (d[i + 3] > 128) { shown++; lum += d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114; }
    }
    dark = clear > 576 * .2 && shown > 0 && lum / shown > 225;
  } catch (e) {}
  LOGO_DARK.set(sym, dark);
  if (dark) img.parentNode.classList.add('logo-dark');
}

function tileHtml(k, o) {
  return `<button class="tile" type="button" data-tile="${k}${o.id}" onclick="openDetail('${k}', ${o.id})">${tileInner(k, o)}</button>`;
}

function tileInner(k, o) {
  const p = priceOf(o.s);
  let line = '', tone = '', flag = '';
  if (k === 't') {
    const n = tradeNow(o);
    if (n.p != null) {
      tone = cls(n.r);
      line = ltr(rFmt(n.r)) + (n.total != null ? ' <small>' + ltr(signed(n.total)) + '</small>' : '');
      if (n.p <= o.stop) flag = '<span class="tile-flag bad" title="מתחת לסטופ">!</span>';
      else if (o.stop >= o.entry) flag = '<span class="tile-flag ok">מוגנת</span>';
    }
  } else {
    tone = 'setup';
    if (p != null) {
      const hit = o.dir === 'below' ? p <= o.entry : p >= o.entry;
      line = hit ? '<span class="warn-t">הגיע לכניסה</span>' : ltr(pctFmt((o.entry / p - 1) * 100)) + ' לכניסה';
    }
    flag = '<span class="tile-flag" title="התראה על מחיר הכניסה">' + BELL + '</span>';
  }
  const er = erDays(CANDLES[o.s] && CANDLES[o.s].er);
  if (er != null && er <= 7) flag = '<span class="tile-flag warn">דוח ' + erWhen(er) + '</span>' + flag;
  return `<span class="tile-h">${logoHtml(o.s)}` +
      `<span class="tile-sym">${esc(o.s)}</span>${flag}</span>` +
    `<span class="tile-px">${p == null ? '<span class="sk" style="width:72px;height:20px"></span>' : '<small>USD</small> ' + fmt(p)}</span>` +
    `<span class="tile-ch ${tone}">${line || '&nbsp;'}</span>` +
    tileSpark(k, o, tone);
}

function tileSpark(k, o, tone) {
  const v = barsOf(o.s).slice(-30).map(b => b.close);
  if (v.length < 2) return '<span class="tile-spark"><span class="sk"></span></span>';
  const lo = Math.min(...v, o.entry), hi = Math.max(...v, o.entry), span = hi - lo || 1;
  const H = 48, X = 94;
  const y = c => (4 + (1 - (c - lo) / span) * (H - 8)).toFixed(1);
  const pts = v.map((c, i) => (i / (v.length - 1) * X).toFixed(1) + ',' + y(c)).join(' ');
  const gid = 'g' + k + o.id;
  return `<span class="tile-spark ${tone}"><svg viewBox="0 0 100 ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".22"/>` +
    `<stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>` +
    `<line class="lvl" x1="0" x2="100" y1="${y(o.entry)}" y2="${y(o.entry)}"/>` +
    `<polygon fill="url(#${gid})" points="0,${H} ${pts} ${X},${H}"/><polyline points="${pts}"/></svg>` +
    `<i class="dot" style="left:${X}%;top:${(y(v.at(-1)) / H * 100).toFixed(1)}%"></i></span>`;
}

/* ---- The full card, in a sheet over the tiles. */
let DETAIL = null;                       // {k: 't' | 's', id}
function renderSheet() {
  if (!DETAIL) return;
  const o = DETAIL.k === 't' ? openTrades().find(t => t.id === DETAIL.id) : findSetup(DETAIL.id);
  if (!o) { closeDetail(); return; }
  $('#sheetBody').innerHTML = DETAIL.k === 't' ? tradeCard(o) : setupCard(o);
  $('#sheetCard').setAttribute('aria-label', o.s);
  mountMini((DETAIL.k === 't' ? 'at' : 'as') + o.id, o.s, DETAIL.k === 't' ? { trade: o } : { setup: o });
}
function openDetail(k, id) {
  DETAIL = { k, id };
  const sh = $('#sheet');
  sh.hidden = false;
  $('#sheetCard').style.transform = '';
  renderSheet();
  paintActiveLive();
  requestAnimationFrame(() => requestAnimationFrame(() => sh.classList.add('on')));
  haptic(6);
  $('#sheetX').focus({ preventScroll: true });
}
function closeDetail() {
  if (!DETAIL) return;
  const key = DETAIL.k + DETAIL.id;
  DETAIL = null;
  destroyMinis('a');
  for (const k in PANEL) delete PANEL[k];
  const sh = $('#sheet');
  sh.classList.remove('on');
  setTimeout(() => { if (!DETAIL) { sh.hidden = true; $('#sheetBody').innerHTML = ''; } }, 320);
  const tile = document.querySelector(`[data-tile="${key}"]`);
  if (tile) tile.focus({ preventScroll: true });
}
function initSheet() {
  const card = $('#sheetCard');
  let y0 = null, dy = 0;
  // Drag the sheet down by its top bar to dismiss it.
  $('#sheetHead').addEventListener('touchstart', e => { y0 = e.touches[0].clientY; dy = 0; card.style.transition = 'none'; }, { passive: true });
  $('#sheetHead').addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    card.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  $('#sheetHead').addEventListener('touchend', () => {
    if (y0 == null) return;
    y0 = null;
    card.style.transition = '';
    if (dy > 90) closeDetail(); else card.style.transform = '';
  }, { passive: true });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && DETAIL) closeDetail(); });
  // A ⋯ menu closes when you tap anywhere else.
  document.addEventListener('click', e => {
    if (!e.target.isConnected) return;     // a menu that re-rendered under the tap stays open
    document.querySelectorAll('details.more[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; });
  });
}

/* ⋯ menu for the less common actions. items: [label, onclick code, class?] */
const moreMenu = items => `<details class="more"><summary class="btn tinted more-b" aria-label="עוד פעולות">` +
  `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></summary>` +
  `<div class="more-m" role="menu">${items.filter(Boolean).map(([l, f, c]) =>
    `<button type="button" role="menuitem" class="${c || ''}" onclick="this.closest('details').open = false; ${f}">${l}</button>`).join('')}</div></details>`;

/* Manual alerts live with the watchlist now: a bell on the symbol's row, and
   here only the ones whose symbol is not in the list. */
function renderAlertList() {
  const list = ALERTS.filter(a => !WATCHLIST.includes(a.s));
  const sec = $('#alertsSec');
  if (sec) sec.hidden = !list.length;
  const rows = list.map(a => {
    const p = priceOf(a.s);
    return `<div class="arow">
      <button class="sym-btn" onclick="openSymbol('${a.s}')">${a.s}</button>
      <div class="cond">${a.d === 'above' ? 'עולה מעל' : 'יורדת מתחת ל-'} <b>${usd(a.p)}</b>
        ${p != null ? `<div class="kind">כעת ${ltr(usd(p))} · ${ltr(pctFmt((a.p / p - 1) * 100))}</div>` : ''}</div>
      <button class="icon-x" onclick="deleteAlert(${a.id})" aria-label="מחק התראה">✕</button>
    </div>`;
  }).join('');
  $('#alertsList').innerHTML = rows;
}

function deleteAlert(id) {
  const i = ALERTS.findIndex(a => a.id === id);
  if (i < 0) return;
  const gone = ALERTS[i];
  ALERTS = ALERTS.filter(a => a.id !== id);
  saveAlerts();
  renderWatchlist();
  toast('ההתראה נמחקה', { label: 'ביטול', fn: () => {
    ALERTS.splice(Math.min(i, ALERTS.length), 0, gone);
    saveAlerts();
    renderWatchlist();
  } });
}

function tradeCard(t) {
  const id = t.id;
  return `<article class="card pos" id="t-${id}">
    <div class="pos-h">
      <button class="sym-btn" onclick="openSymbol('${t.s}')">${t.s}</button>
      ${t.tag ? `<span class="tag">${esc(t.tag)}</span>` : ''}
      <div class="pos-pl"><div class="pl" data-l="pl${id}"></div><div class="r" data-l="r${id}"></div></div>
    </div>
    <div class="pos-meta" data-l="meta${id}"></div>
    <div class="mini" id="m-at${id}"></div>
    <div class="lvrow">
      <span class="s">סטופ ${ltr(usd(t.stop))}</span>
      <span class="e">כניסה ${ltr(usd(t.entry))}</span>
      <span class="t">${t.target ? 'יעד ' + ltr(usd(t.target)) : 'ללא יעד'}</span>
    </div>
    <div class="trail" data-l="trail${id}"></div>
    <div data-l="act${id}">${tradeActions(t)}</div>
  </article>`;
}

function tradeActions(t) {
  const kind = PANEL['t' + t.id];
  if (kind) return tradePanel(t, kind);
  const left = openQty(t);
  return `<div class="btns">
    <button class="btn" onclick="openPanel('t',${t.id},'close')">סגור עסקה</button>
    <button class="btn tinted" onclick="openPanel('t',${t.id},'stop')">שנה סטופ</button>
    ${moreMenu([left > 1 && ['מכור חלק', `openPanel('t',${t.id},'sell')`], ['ערוך עסקה', `openPanel('t',${t.id},'edit')`]])}
  </div>`;
}

function tradePanel(t, kind) {
  const p = priceOf(t.s);
  const px = p == null ? '' : p.toFixed(2);
  const left = openQty(t);
  const cancel = `<button class="btn text" onclick="closePanel('t',${t.id})">בטל</button>`;
  if (kind === 'sell') {
    return `<div class="panel"><div class="panel-t">מכירה חלקית · ${left} מניות פתוחות</div>
      <div class="frow">
        <label class="fld"><span>כמות</span><input id="pq${t.id}" inputmode="decimal" value="${+(left / 2).toFixed(4)}"></label>
        <label class="fld"><span>מחיר</span><input id="pp${t.id}" inputmode="decimal" value="${px}"></label>
      </div>
      <div class="frow">${exitDateField(t)}</div><div class="fld-err" id="pe${t.id}"></div>
      <div class="btns"><button class="btn" onclick="doSell(${t.id}, this)">מכור</button>${cancel}</div></div>`;
  }
  if (kind === 'stop') {
    return `<div class="panel"><div class="panel-t">שינוי סטופ · עכשיו ${ltr(usd(t.stop))}</div>
      <div class="frow"><label class="fld"><span>סטופ חדש</span>
        <input id="es${t.id}" inputmode="decimal" value="${t.stop}" oninput="stopHint(${t.id})"></label></div>
      <p class="hint" id="sh${t.id}">${stopHintText(t, t.stop)}</p>
      <div class="fld-err" id="pe${t.id}"></div>
      <div class="btns"><button class="btn" onclick="doStop(${t.id}, this)">שמור סטופ</button>${cancel}</div></div>`;
  }
  if (kind === 'close') {
    return `<div class="panel"><div class="panel-t">סגירת העסקה${left ? ' · ' + left + ' מניות' : ''}</div>
      <div class="frow">
        <label class="fld"><span>מחיר יציאה</span><input id="pp${t.id}" inputmode="decimal" value="${px}"></label>
        ${exitDateField(t)}
      </div>${mistakeChips(t)}<div class="fld-err" id="pe${t.id}"></div>
      <div class="btns"><button class="btn" onclick="doClose(${t.id}, this)">סגור עסקה</button>${cancel}</div></div>`;
  }
  return `<div class="panel"><div class="panel-t">עריכה</div>
    <div class="frow">
      <label class="fld"><span>סטופ</span><input id="es${t.id}" inputmode="decimal" value="${t.stop}"></label>
      <label class="fld"><span>יעד</span><input id="et${t.id}" inputmode="decimal" value="${t.target || ''}"></label>
    </div>
    <div class="frow">
      <label class="fld"><span>סוג סטאפ</span><input id="eg${t.id}" value="${esc(t.tag)}" list="tagList2"></label>
      <label class="fld"><span>כמות</span><input id="eq${t.id}" inputmode="decimal" value="${t.qty || ''}" ${soldQty(t) ? 'disabled' : ''}></label>
    </div>
    <datalist id="tagList2">${tagOptions()}</datalist>
    <div class="frow"><label class="fld"><span>הערה</span><input id="en${t.id}" value="${esc(t.note)}"></label></div>
    <div class="fld-err" id="pe${t.id}"></div>
    <div class="btns"><button class="btn" onclick="doEdit(${t.id}, this)">שמור</button>${cancel}</div>
    <div class="btns"><button class="btn danger" onclick="if (confirmTap(this,'למחוק לגמרי? לחץ שוב')) deleteTrade(${t.id})">מחק עסקה</button></div>
  </div>`;
}

function openPanel(kind, id, panel) {
  PANEL[kind + id] = panel;
  const el = document.querySelector(`[data-l="act${kind === 't' ? '' : 's'}${id}"]`);
  if (!el) return;
  el.innerHTML = kind === 't' ? tradeActions(findTrade(id)) : setupActions(findSetup(id));
  const inp = el.querySelector('input');
  if (inp && panel !== 'edit') inp.focus();
}
function closePanel(kind, id) {
  delete PANEL[kind + id];
  const el = document.querySelector(`[data-l="act${kind === 't' ? '' : 's'}${id}"]`);
  if (el) el.innerHTML = kind === 't' ? tradeActions(findTrade(id)) : setupActions(findSetup(id));
}
function panelErr(id, msg) { const e = $('#pe' + id); if (e) e.textContent = msg; return false; }

function exitDateField(t) {
  return `<label class="fld"><span>תאריך</span><input id="pd${t.id}" type="date" value="${isoDay()}"
    min="${t.opened}" max="${isoDay()}"></label>`;
}
function exitDate(t) {
  const d = $('#pd' + t.id).value;
  return d && d >= t.opened && d <= isoDay() ? d : null;
}
const lastExit = t => t.exits.reduce((m, x) => (x.d > m ? x.d : m), t.opened);

function doSell(id, btn) {
  if (busy(btn)) return;
  const t = findTrade(id);
  const q = parseFloat($('#pq' + id).value), p = num($('#pp' + id));
  const left = openQty(t);
  if (!(q > 0)) return panelErr(id, 'צריך כמות גדולה מאפס');
  if (q > left) return panelErr(id, 'יש רק ' + left + ' מניות פתוחות');
  if (!(p > 0)) return panelErr(id, 'צריך מחיר');
  const d = exitDate(t);
  if (!d) return panelErr(id, 'התאריך צריך להיות בין ' + heDate(t.opened) + ' להיום');
  t.exits.push({ d, p, q });
  if (openQty(t) <= 0) { t.status = 'closed'; t.closed = lastExit(t); }
  delete PANEL['t' + id];
  saveTrades();
  snapClosed(t.s);
  renderActive();
  haptic(12);
  toast(t.status === 'closed' ? 'העסקה ב-' + t.s + ' נסגרה' : q + ' מניות ' + t.s + ' נמכרו');
}

function doClose(id, btn) {
  if (busy(btn)) return;
  const t = findTrade(id);
  const p = num($('#pp' + id));
  if (!(p > 0)) return panelErr(id, 'צריך מחיר יציאה');
  const d = exitDate(t);
  if (!d) return panelErr(id, 'התאריך צריך להיות בין ' + heDate(t.opened) + ' להיום');
  t.exits.push({ d, p, q: openQty(t) });
  t.status = 'closed';
  t.closed = lastExit(t);
  delete PANEL['t' + id];
  saveTrades();
  snapClosed(t.s);
  renderActive();
  haptic(14);
  const res = closedResult(t);
  toast('נסגרה ב-' + rFmt(res.r) + ' · התחקור מחכה בלשונית תחקור');
}

function doEdit(id, btn) {
  if (busy(btn)) return;
  const t = findTrade(id);
  const s = num($('#es' + id)), tg = num($('#et' + id)), q = parseFloat($('#eq' + id).value);
  const p = priceOf(t.s);
  if (!(s > 0)) return panelErr(id, 'צריך סטופ');
  if (p != null && s >= p) return panelErr(id, 'הסטופ מעל המחיר הנוכחי — העסקה הייתה נסגרת');
  if (isFinite(tg) && tg <= t.entry) return panelErr(id, 'היעד צריך להיות מעל הכניסה');
  if (s !== t.stop) { t.stop = s; t.stops.push({ d: isoDay(), p: s }); }
  t.target = isFinite(tg) ? tg : null;
  if (!soldQty(t)) t.qty = q > 0 ? q : null;
  t.tag = $('#eg' + id).value.trim();
  t.note = $('#en' + id).value.trim();
  delete PANEL['t' + id];
  saveTrades();
  renderActive();
  toast('נשמר · ההתראות עודכנו');
}

/* What getting stopped out at s would mean, while typing it. */
function stopHintText(t, s) {
  if (!(s > 0)) return '';
  const left = openQty(t);
  return 'ביציאה בסטופ: ' + ltr(rFmt((s - t.entry) / riskPS(t))) +
    (left ? ' · ' + ltr(signed((s - t.entry) * left)) : '') +
    (s < t.stop ? ' · <b class="down">מרחיב את הסיכון</b>' : '');
}
function stopHint(id) { $('#sh' + id).innerHTML = stopHintText(findTrade(id), num($('#es' + id))); }

function doStop(id, btn) {
  const t = findTrade(id);
  const s = num($('#es' + id)), p = priceOf(t.s);
  if (!(s > 0)) return panelErr(id, 'צריך מחיר סטופ');
  if (p != null && s >= p) return panelErr(id, 'הסטופ צריך להיות מתחת למחיר הנוכחי (' + ltrT(usd(p)) + ')');
  if (busy(btn)) return;
  delete PANEL['t' + id];
  if (s !== t.stop) {
    t.stop = s;
    t.stops.push({ d: isoDay(), p: s, why: 'manual' });
    saveTrades();
    haptic(12);
    toast('הסטופ הוזז ל-' + ltrT(usd(s)) + (ghToken() ? ' · ההתראה עודכנה' : ''));
  }
  renderActive();
}

function deleteTrade(id) {
  TRADES = TRADES.filter(t => t.id !== id);
  delete PANEL['t' + id];
  saveTrades();
  renderActive();
  renderReview();
  toast('העסקה נמחקה');
}

/* Trailing stop suggestions. Never below the current stop, never at or
   above the price. */
function trailFor(t) {
  const bars = barsOf(t.s);
  const p = priceOf(t.s);
  if (!bars.length || p == null) return [];
  const R = riskPS(t);
  const i0 = firstIdx(bars, t.opened);
  const since = i0 < 0 ? [] : bars.slice(i0);
  const hi = Math.max(p, t.entry, ...since.map(b => b.high));
  const a = atr(bars);
  const room = p - 0.5 * (a || 0);   // a stop closer than half an ATR is noise, not a trail
  const out = [];
  if (t.stop < t.entry && hi >= t.entry + R && t.entry < room) {
    out.push({ k: 'be', p: t.entry, label: 'Breakeven' });
  }
  if (a) {
    const c = r2(hi - 3 * a);
    if (c > t.stop && c < room) out.push({ k: 'atr', p: c, label: 'Chandelier 3ATR' });
  }
  if (a && i0 >= 0) {
    const lows = pivots(bars, 2, i0).lo;
    const last = lows[lows.length - 1];
    if (last) {
      const s = r2(last.p - 0.1 * a);
      if (s > t.stop && s < room) out.push({ k: 'swing', p: s, label: 'שפל מבני' });
    }
  }
  return out.sort((x, y) => y.p - x.p);
}

/* What to do with a position before a report. Same wording as the runner's
   notification (check_alerts.py earnings_advice). */
function earningsAdvice(t, p) {
  const r = (p - t.entry) / riskPS(t);
  const at = 'כרגע ' + ltr(rFmt(r));
  if (t.stop >= t.entry) return at + ', הסטופ כבר מעל הכניסה. שים לב: פער בדוח יכול לדלג מעל הסטופ.';
  if (r >= 1) return at + '. שקול למכור חלק או להעלות את הסטופ לכניסה לפני הדוח.';
  if (r > 0) return at + '. שקול להקטין את הפוזיציה: פער בדוח יכול לדלג מעל הסטופ.';
  return at + '. שקול לצאת או להקטין: פער בדוח יכול לדלג מעל הסטופ ולהפסיד יותר מ-1R.';
}

function applyTrail(btn, id, p, k) {
  if (!confirmTap(btn, 'אשר סטופ ' + usd(p))) return;
  const t = findTrade(id);
  if (!t || p <= t.stop) return;
  t.stop = p;
  t.stops.push({ d: isoDay(), p, why: k });
  saveTrades();
  renderActive();
  haptic(12);
  toast('הסטופ הוזז ל-' + ltrT(usd(p)) + (ghToken() ? ' · ההתראה עודכנה' : ''));
}

const TRAIL_HTML = {};
const TRAIL_MORE = {};
function paintActiveLive() {
  if (!$('#p-active').classList.contains('on')) return;
  const open = openTrades();
  let pnl = 0, risk = 0, hasPnl = false, sized = 0;
  open.forEach(t => {
    const n = tradeNow(t);
    const id = t.id;
    // Totals cover every open trade; only the one open in the sheet has a card.
    const left = openQty(t);
    // Open profit is the shares still held; what partial sales banked counts in the review.
    if (n.p != null && left) { pnl += left * (n.p - t.entry); hasPnl = true; }
    if (left) { risk += Math.max(0, left * (t.entry - t.stop)); sized++; }
    const pl = document.querySelector(`[data-l="pl${id}"]`);
    if (!pl) return;
    if (n.p != null) {
      pl.textContent = n.total != null ? signed(n.total) : pctFmt(n.pc);
      pl.className = 'pl ' + cls(n.total != null ? n.total : n.pc);
      const r = document.querySelector(`[data-l="r${id}"]`);
      r.textContent = rFmt(n.r);
      r.className = 'r ' + cls(n.r);
    }
    const days = daysBetween(t.opened, isoDay());
    document.querySelector(`[data-l="meta${id}"]`).innerHTML =
      (n.p != null ? '<b>' + ltr(usd(n.p)) + '</b> · ' : '') +
      (days === 0 ? 'נפתחה היום' : days + ' ימים') +
      (left ? ' · ' + (soldQty(t) ? left + ' מתוך ' + t.qty : left) + ' מניות' : '') +
      (t.stop >= t.entry ? ' · <b class="up">מוגנת</b>' : '');
    const sug = trailFor(t);
    const er = erDays(CANDLES[t.s] && CANDLES[t.s].er);
    const html = (er != null && er <= 3 && n.p != null
      ? `<div class="guard warn"><i>i</i><span>דוח ${erWhen(er)}. ${earningsAdvice(t, n.p)}</span></div>` : '') +
      ((n.p != null && n.p <= t.stop)
      ? `<div class="guard bad"><i>!</i><span>המחיר ${ltr(usd(n.p))} מתחת לסטופ. אם יצאת, סגור את העסקה.</span></div>`
      : ((n.p != null && t.target && n.p >= t.target)
        ? `<div class="guard warn"><i>i</i><span>המחיר מעל היעד. אפשר למכור חלק או להדק את הסטופ.</span></div>` : '')) +
      (sug.length ? `<div class="trail-t">הצעה לסטופ נגרר</div><div class="chips">` +
      sug.slice(0, TRAIL_MORE[id] ? sug.length : 1).map(s => `<button class="chip sug" onclick="applyTrail(this, ${id}, ${s.p}, '${s.k}')">` +
        `הזז ל-${ltr(usd(s.p))} <small>${s.label} · ${ltr(rFmt((s.p - t.entry) / riskPS(t)))}</small></button>`).join('') +
      (sug.length > 1 && !TRAIL_MORE[id] ? `<button class="chip more-sug" onclick="TRAIL_MORE[${id}] = 1; paintActiveLive()">עוד ${sug.length - 1}</button>` : '') +
      '</div>' : '');
    if (TRAIL_HTML[id] !== html) {
      TRAIL_HTML[id] = html;
      document.querySelector(`[data-l="trail${id}"]`).innerHTML = html;
    }
    const C = MINIS.get('at' + id);
    if (C) liveMini(C, t.s);
  });

  SETUPS.forEach(s => {
    const el = document.querySelector(`[data-l="d${s.id}"]`);
    if (!el) return;
    const p = priceOf(s.s);
    if (p == null) { el.textContent = ''; return; }
    const d = (s.entry / p - 1) * 100;
    const hit = s.dir === 'below' ? p <= s.entry : p >= s.entry;
    el.innerHTML = hit ? '<span class="up">הגיע לכניסה</span>'
      : ltr(pctFmt(d)) + ' <span style="color:var(--muted);font-weight:600">לכניסה</span>';
    const C = MINIS.get('as' + s.id);
    if (C) liveMini(C, s.s);
  });

  document.querySelectorAll('[data-tile]').forEach(el => {
    const k = el.dataset.tile[0], id = +el.dataset.tile.slice(1);
    const o = k === 't' ? findTrade(id) : findSetup(id);
    if (o) el.innerHTML = tileInner(k, o);
  });

  const c = riskCfg();
  $('#kpis').innerHTML = `
    <div class="kpi"><div class="kpi-k">עסקאות</div><div class="kpi-v">${open.length}</div></div>
    <div class="kpi"><div class="kpi-k">רווח פתוח</div><div class="kpi-v ${cls(pnl)}">${hasPnl ? signed(Math.round(pnl)).replace('.00', '') : '—'}</div></div>
    <div class="kpi"><div class="kpi-k">בסיכון${c.acct && risk ? ' · ' + fmt(risk / c.acct * 100, 1) + '%' : ''}</div>
      <div class="kpi-v ${risk ? 'down' : ''}">${sized ? (risk ? '−' + usd(Math.round(risk)).replace('.00', '') : 'מוגן') : '—'}</div></div>`;
  $('#actStamp').textContent = PRICES_AT ? 'מחירים מ-' + stamp(PRICES_AT) : '';
}

function setupCard(s) {
  const R = s.entry - s.stop;
  const rr = (s.target - s.entry) / R;
  return `<article class="card pos" id="s-${s.id}">
    <div class="pos-h">
      <button class="sym-btn" onclick="openSymbol('${s.s}')">${s.s}</button>
      ${s.tag ? `<span class="tag">${esc(s.tag)}</span>` : ''}
      <div class="pos-pl"><div class="r" data-l="d${s.id}"></div></div>
    </div>
    <div class="pos-meta">יחס ${ltr(fmt(rr, 1) + ':1')}${s.qty ? ' · ' + s.qty + ' מניות · סיכון ' + ltr(usd(s.qty * R)) : ''}
      · נבנה ${heDate(s.created)} <span class="bell-t" title="התראה על מחיר הכניסה">${BELL}</span></div>
    <div class="mini" id="m-as${s.id}"></div>
    <div class="lvrow">
      <span class="s">סטופ ${ltr(usd(s.stop))}</span>
      <span class="e">כניסה ${ltr(usd(s.entry))}</span>
      <span class="t">יעד ${ltr(usd(s.target))}</span>
    </div>
    ${s.note ? `<div class="note">${esc(s.note)}</div>` : ''}
    <div data-l="acts${s.id}">${setupActions(s)}</div>
  </article>`;
}

function setupActions(s) {
  const kind = PANEL['s' + s.id];
  if (kind === 'enter') {
    const p = priceOf(s.s);
    const fill = p != null && Math.abs(p / s.entry - 1) < 0.03 ? p : s.entry;
    return `<div class="panel"><div class="panel-t">נכנסתי ל-${s.s}</div>
      <div class="frow">
        <label class="fld"><span>מחיר כניסה בפועל</span><input id="ip${s.id}" inputmode="decimal" value="${fill.toFixed(2)}"></label>
        <label class="fld"><span>כמות</span><input id="iq${s.id}" inputmode="decimal" value="${s.qty || ''}"></label>
      </div><div class="fld-err" id="pe${s.id}"></div>
      <div class="btns"><button class="btn" onclick="doEnter(${s.id}, this)">פתח עסקה</button>
        <button class="btn text" onclick="closePanel('s',${s.id})">בטל</button></div></div>`;
  }
  return `<div class="btns">
    <button class="btn" onclick="openPanel('s',${s.id},'enter')">נכנסתי</button>
    <button class="btn tinted" onclick="openSymbol('${s.s}', { edit: findSetup(${s.id}) })">ערוך בגרף</button>
    ${moreMenu([['מחק סטאפ', `deleteSetup(${s.id})`, 'danger']])}
  </div>`;
}

function doEnter(id, btn) {
  if (busy(btn)) return;
  const s = findSetup(id);
  const p = num($('#ip' + id)), q = parseFloat($('#iq' + id).value);
  if (!(p > 0)) return panelErr(id, 'צריך מחיר כניסה');
  if (p <= s.stop) return panelErr(id, 'המחיר מתחת לסטופ של הסטאפ');
  SETUPS = SETUPS.filter(x => x.id !== id);
  delete PANEL['s' + id];
  const t = createTrade({ s: s.s, entry: p, stop: s.stop, target: s.target, qty: q > 0 ? q : null, tag: s.tag, note: s.note });
  if (DETAIL && DETAIL.k === 's' && DETAIL.id === id) DETAIL = { k: 't', id: t.id };
  saveSetups();
  renderActive();
  haptic(14);
  toast('עסקה ב-' + s.s + ' נפתחה · התראות סטופ ויעד פעילות');
}

function deleteSetup(id) {
  const i = SETUPS.findIndex(s => s.id === id);
  if (i < 0) return;
  const gone = SETUPS[i];
  SETUPS = SETUPS.filter(s => s.id !== id);
  delete PANEL['s' + id];
  saveSetups();
  renderActive();
  toast('הסטאפ נמחק', { label: 'ביטול', fn: () => {
    SETUPS.splice(Math.min(i, SETUPS.length), 0, gone);
    saveSetups();
    renderActive();
  } });
}

/* Small, non-interactive charts on the cards. */
async function mountMini(key, sym, o) {
  let el = document.getElementById('m-' + key);
  if (!el) return;
  let data;
  if (o.bars) data = { bars: o.bars };
  else {
    data = CANDLES[sym];
    if (!data) {
      el.innerHTML = '<div class="mini-msg">טוען גרף…</div>';
      try { data = await loadCandles(sym); } catch (e) { data = undefined; }
    }
  }
  el = document.getElementById('m-' + key);
  if (!el || MINIS.has(key)) return;
  if (!data) {
    el.innerHTML = `<div class="mini-msg">${data === null
      ? 'הנרות עוד לא מוכנים. הם ייבנו בריצה הבאה של השרת.' : 'אין חיבור לטעינת הגרף'}</div>`;
    return;
  }
  el.innerHTML = '';
  const C = makeChart(el, { volume: false });
  MINIS.set(key, C);
  if (!o.bars) requestAnimationFrame(paintActiveLive);   // trail chips need these candles
  const bars = o.bars || barsOf(sym);
  setBars(C, bars);
  const n = bars.length;
  if (o.trade) {
    const t = o.trade;
    addLine(C, t.entry, C.T.entry, '', 2, 1, false);
    addLine(C, t.stop, C.T.down, 'סטופ', 0, 2, true);
    if (t.target) addLine(C, t.target, C.T.up, 'יעד', 0, 1, true);
    C.stopStep.setData(stopSteps(t, bars));
    C.candles.setMarkers(tradeMarkers(t, bars));
    const i0 = firstIdx(bars, t.opened);
    const from = o.bars ? Math.max(0, i0 - 25) : Math.max(0, Math.min(i0 < 0 ? n : i0, n - 15) - 25);
    C.chart.timeScale().setVisibleLogicalRange({ from, to: n + 2 });
  } else if (o.setup) {
    const s = o.setup;
    addLine(C, s.entry, C.T.entry, 'כניסה', 0, 2, true);
    addLine(C, s.stop, C.T.down, '', 0, 1, false);
    addLine(C, s.target, C.T.up, '', 0, 1, false);
    C.candles.applyOptions({
      autoscaleInfoProvider: orig => {
        const r = orig();
        if (!r) return r;
        return { priceRange: { minValue: Math.min(r.priceRange.minValue, s.stop),
                               maxValue: Math.max(r.priceRange.maxValue, s.target) }, margins: r.margins };
      }
    });
    C.chart.timeScale().setVisibleLogicalRange({ from: n - 60, to: n + 3 });
  }
  if (o.trade && !o.bars) paintActiveLive();
}

function liveMini(C, sym) {
  const bars = barsOf(sym);
  const last = bars[bars.length - 1];
  if (last && last.live) {
    try { C.candles.update({ time: last.time, open: last.open, high: last.high, low: last.low, close: last.close }); } catch (e) {}
  }
}

/* Dot on the tab when a setup has reached its entry. */
function paintDot() {
  const hit = SETUPS.some(s => {
    const p = PX[s.s] && PX[s.s].p;
    return p != null && (s.dir === 'below' ? p <= s.entry : p >= s.entry);
  });
  $('#actDot').hidden = !hit;
}

/* =========================================================== review tab */
let REV_OPEN = null;

function tradeStats(list) {
  const rs = list.map(t => Object.assign({ t }, closedResult(t)));
  const n = rs.length;
  const wins = rs.filter(x => x.r > 0), losses = rs.filter(x => x.r <= 0);
  const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
  const avg = (a, f) => a.length ? sum(a, f) / a.length : null;
  const useUsd = rs.length && rs.every(x => x.usd != null);
  const gw = useUsd ? sum(wins, x => x.usd) : sum(wins, x => x.r);
  const gl = Math.abs(useUsd ? sum(losses, x => x.usd) : sum(losses, x => x.r));
  return {
    n, rs,
    win: n ? wins.length / n : null,
    avgR: avg(rs, x => x.r),
    sumR: sum(rs, x => x.r),
    best: n ? Math.max(...rs.map(x => x.r)) : null,
    avgWin: avg(wins, x => x.r),
    avgLoss: avg(losses, x => x.r),
    pf: gl > 0 ? gw / gl : null,
    totalUsd: rs.some(x => x.usd != null) ? sum(rs, x => x.usd || 0) : null,
    days: avg(rs, x => daysBetween(x.t.opened, x.t.closed))
  };
}

function renderReview() {
  destroyMinis('r');
  const list = closedTrades();
  const st = tradeStats(list);
  // Realized money: closed trades plus what partial sales of open trades banked.
  const part = openTrades().filter(t => t.qty && soldQty(t));
  const usdAll = st.totalUsd == null && !part.length ? null
    : (st.totalUsd || 0) + part.reduce((a, t) => a + realized(t), 0);
  $('#revStamp').textContent = !part.length ? '' : 'כולל מכירות חלקיות ' +
    (part.length === 1 ? 'מעסקה פתוחה אחת' : 'מ-' + part.length + ' עסקאות פתוחות');
  $('#revKpis').innerHTML = list.length || part.length ? `
    <div class="kpi"><div class="kpi-k">עסקאות סגורות</div><div class="kpi-v">${list.length}</div></div>
    <div class="kpi"><div class="kpi-k">סה״כ רווח</div><div class="kpi-v ${cls(usdAll)}">${usdAll == null ? '—' : signed(Math.round(usdAll)).replace('.00', '')}</div></div>
    <div class="kpi"><div class="kpi-k">סה״כ R</div><div class="kpi-v ${cls(st.sumR)}">${list.length ? rFmt(st.sumR) : '—'}</div></div>` : '';
  if (!list.length) {
    $('#stats').innerHTML = '';
    $('#byTag').innerHTML = '';
    $('#table').innerHTML = '';
    $('#mkSum').innerHTML = '';
    $('#closedList').innerHTML = '<div class="empty-card">עוד אין עסקאות סגורות.<br>כשתסגור עסקה, תראה כאן את הגרף שלה, כמה היא הלכה לטובתך ונגדך, ומה קרה אחרי היציאה.</div>';
    return;
  }
  const circ = 2 * Math.PI * 42;
  const stat = (k, v, c = '') => `<div class="stat"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`;
  $('#stats').innerHTML = `<section class="card"><div class="stats-top">
      <div class="ring" role="img" aria-label="אחוז הצלחה ${Math.round(st.win * 100)}%">
        <svg viewBox="0 0 100 100"><circle class="bg" cx="50" cy="50" r="42"/>
          <circle class="fg" cx="50" cy="50" r="42" stroke-dasharray="${circ}" stroke-dashoffset="${circ * (1 - st.win)}"/></svg>
        <div class="ring-c"><b>${Math.round(st.win * 100)}%</b><span>הצלחה</span></div>
      </div>
      <div class="stat-grid">
        ${stat('R ממוצע (תוחלת)', rFmt(st.avgR), cls(st.avgR))}
        ${stat('הכי טובה', rFmt(st.best), cls(st.best))}
        ${stat('רווח ממוצע', rFmt(st.avgWin), 'up')}
        ${stat('הפסד ממוצע', rFmt(st.avgLoss), 'down')}
        ${stat('Profit factor', st.pf == null ? '∞' : fmt(st.pf, 2))}
        ${stat('ימים בעסקה', fmt(st.days, 0))}
      </div></div></section>`;

  $('#table').innerHTML = tableCard(list);
  paintMistakes(list);

  const tags = {};
  list.forEach(t => { (tags[t.tag || 'ללא סוג'] = tags[t.tag || 'ללא סוג'] || []).push(t); });
  const keys = Object.keys(tags);
  $('#byTag').innerHTML = keys.length > 1 || (keys.length === 1 && keys[0] !== 'ללא סוג')
    ? `<section class="card"><h2 class="card-t">לפי סוג סטאפ</h2><table class="tagtbl">
        <thead><tr><th>סוג</th><th>עסקאות</th><th>הצלחה</th><th>R ממוצע</th></tr></thead><tbody>
        ${keys.map(k => ({ k, s: tradeStats(tags[k]) })).sort((a, b) => b.s.avgR - a.s.avgR).map(x =>
          `<tr><td>${esc(x.k)}</td><td>${x.s.n}</td><td>${Math.round(x.s.win * 100)}%</td>
           <td class="${cls(x.s.avgR)}">${ltr(rFmt(x.s.avgR))}</td></tr>`).join('')}
        </tbody></table></section>` : '';

  $('#closedList').innerHTML = st.rs.map(({ t, usd: u, r }) => {
    const open = REV_OPEN === t.id;
    return `<button class="crow${open ? ' open' : ''}" onclick="toggleReview(${t.id})" aria-expanded="${open}">
        <i class="dot ${r > 0 ? 'w' : 'l'}"></i>
        <span class="s">${t.s}</span>
        <span class="m">${t.tag ? esc(t.tag) + ' · ' : ''}${heDate(t.opened)}–${heDate(t.closed)} · ${daysBetween(t.opened, t.closed)} ימים</span>
        <span class="res"><b class="${cls(r)}">${u != null ? signed(u) : rFmt(r)}</b>${u != null ? `<span class="${cls(r)}">${rFmt(r)}</span>` : ''}</span>
      </button>${open ? `<div class="detail" id="rd${t.id}">${reviewDetail(t)}</div>` : ''}`;
  }).join('');

  if (REV_OPEN) mountReview(findTrade(REV_OPEN));
}

function toggleReview(id) {
  REV_OPEN = REV_OPEN === id ? null : id;
  renderReview();
  if (REV_OPEN) {
    const t = findTrade(id);
    if (t && !t.barsDone) loadCandles(t.s).then(() => { if (REV_OPEN === id) renderReview(); }).catch(() => {});
  }
}

function reviewBars(t) {
  if (t.bars && t.bars.length) return unpack(t.bars);
  return CANDLES[t.s] ? barsOf(t.s) : null;   // with today's bar while it is being built
}

function excursion(t, bars) {
  const R = riskPS(t);
  const i0 = firstIdx(bars, t.opened), i1 = lastIdx(bars, t.closed);
  if (i0 < 0 || i1 < i0) return null;
  let hi = -Infinity, lo = Infinity;
  for (let i = i0; i <= i1; i++) { hi = Math.max(hi, bars[i].high); lo = Math.min(lo, bars[i].low); }
  const res = closedResult(t);
  const after = bars.slice(i1 + 1, i1 + 21);
  const afterHi = after.length ? Math.max(...after.map(b => b.high)) : null;
  const afterLo = after.length ? Math.min(...after.map(b => b.low)) : null;
  return {
    mfe: (hi - t.entry) / R, mae: (t.entry - lo) / R, res,
    after: after.length, afterHi: afterHi == null ? null : (afterHi / res.exit - 1) * 100,
    afterLo: afterLo == null ? null : (afterLo / res.exit - 1) * 100
  };
}

function reviewDetail(t) {
  const bars = reviewBars(t);
  const res = closedResult(t);
  let ex = '';
  if (bars) {
    const x = excursion(t, bars);
    if (x) {
      const scale = Math.max(x.mfe, x.mae, Math.abs(res.r), 1);
      const row = (k, v, col, w) => `<div class="ex-row"><span class="k">${k}</span>
        <div class="bar"><i style="width:${clamp(w / scale * 100, 0, 100)}%;background:${col}"></i></div><span class="v">${v}</span></div>`;
      const caught = x.mfe > 0 ? Math.round(clamp(res.r / x.mfe, -9, 9) * 100) : null;
      ex = `<div class="excursion">
        ${row('שיא לטובה', rFmt(x.mfe), 'var(--gain)', x.mfe)}
        ${row('שפל נגדך', rFmt(-x.mae), 'var(--loss)', x.mae)}
        ${row('התוצאה', rFmt(res.r), res.r > 0 ? 'var(--primary)' : 'var(--loss)', Math.abs(res.r))}
        </div>
        <p class="hint">${caught != null && res.r > 0 ? `מימשת ${caught}% מהתנועה המקסימלית. ` : ''}${
          x.after >= 20 ? `ב-20 הימים אחרי היציאה המניה הגיעה עד ${ltr(pctFmt(x.afterHi))} ממחיר היציאה (שפל ${ltr(pctFmt(x.afterLo))}).`
          : x.after > 0 ? `${x.after} ימי מסחר מאז היציאה: עד ${ltr(pctFmt(x.afterHi))} ממחיר היציאה. התמונה תושלם אחרי 20.`
          : 'הנתונים שאחרי היציאה יתווספו בימים הקרובים.'}${
          t.opened === t.closed ? ' בעסקה של יום אחד הנר היומי כולל גם את התנועה שלפני הכניסה ואחרי היציאה, אז השיא והשפל הם הערכה.' : ''}</p>`;
    } else {
      ex = `<p class="hint">השיא לטובה והשפל נגדך יופיעו כשיהיה נר יומי ל-${heDate(t.opened)}${
        t.closed && t.closed !== t.opened ? '–' + heDate(t.closed) : ''}. השרת מוסיף אותו אחרי סגירת המסחר.</p>`;
    }
  }
  const last = t.stops && t.stops.length ? t.stops[t.stops.length - 1].p : t.stop;
  return `<div class="mini" id="m-r${t.id}">${bars ? '' : '<div class="mini-msg">טוען גרף…</div>'}</div>
    ${ex}
    ${mistakeChips(t)}
    <div class="facts">
      <span>כניסה <b>${ltr(usd(t.entry))}</b></span><span>יציאה ממוצעת <b>${ltr(usd(res.exit))}</b></span>
      <span>סטופ התחלתי <b>${ltr(usd(t.stop0))}</b></span><span>סטופ אחרון <b>${ltr(usd(last))}</b></span>
      <span>יעד <b>${t.target ? ltr(usd(t.target)) : '—'}</b></span><span>כמות <b>${t.qty || '—'}</b></span>
    </div>
    ${t.note ? `<div class="note">${esc(t.note)}</div>` : ''}
    <div class="btns"><button class="btn text" onclick="if (confirmTap(this,'למחוק? לחץ שוב')) deleteTrade(${t.id})">מחק עסקה</button></div>`;
}

/* ---- Left on the table: how much of the move the exits kept, and what a
   mechanical 3ATR chandelier from the entry would have done instead. */
function simTrail(t, bars) {
  const R = riskPS(t);
  const i0 = firstIdx(bars, t.opened);
  if (i0 < 0 || !(R > 0)) return null;
  let stop = t.stop0, hi = t.entry;   // the entry day's high may predate the entry
  for (let i = i0 + 1; i < bars.length; i++) {
    const b = bars[i];
    if (b.low <= stop) return { r: (Math.min(b.open, stop) - t.entry) / R, open: false };
    hi = Math.max(hi, b.high);
    const a = atr(bars.slice(0, i + 1));
    if (a) stop = Math.max(stop, hi - 3 * a);
  }
  return { r: (bars[bars.length - 1].close - t.entry) / R, open: true };
}

function tableCard(list) {
  const rows = [];
  list.forEach(t => {
    const bars = reviewBars(t);
    const x = bars && excursion(t, bars);
    if (x) rows.push({ x, r: x.res.r, sim: simTrail(t, bars) });
  });
  if (!rows.length) return '';
  const avg = a => a.reduce((s, v) => s + v, 0) / a.length;
  const wins = rows.filter(o => o.r > 0 && o.x.mfe > 0);
  const caught = wins.length ? Math.round(avg(wins.map(o => Math.min(1, o.r / o.x.mfe))) * 100) : null;
  const sims = rows.filter(o => o.sim);
  const simR = sims.length ? avg(sims.map(o => o.sim.r)) : null;
  const realR = sims.length ? avg(sims.map(o => o.r)) : null;
  const still = sims.filter(o => o.sim.open).length;
  const diff = simR == null ? 0 : simR - realR;
  const verdict = simR == null ? ''
    : diff > 0.2 ? `סטופ נגרר מכני היה נותן בערך ${ltr(rFmt(diff))} יותר לעסקה.`
    : diff < -0.2 ? `היציאות שלך טובות מסטופ נגרר מכני, ב-${ltr(rFmt(-diff))} לעסקה.`
    : 'היציאות שלך קרובות למה שסטופ נגרר היה נותן.';
  const stat = (k, v, c = '') => `<div class="stat"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`;
  return `<section class="card"><h2 class="card-t">מה נשאר על השולחן</h2>
    <div class="stat-grid">
      ${stat('מימשת מהתנועה', caught == null ? '—' : caught + '%')}
      ${stat('שיא ממוצע לטובתך', rFmt(avg(rows.map(o => o.x.mfe))), 'up')}
      ${stat('יצאת בממוצע', rFmt(avg(rows.map(o => o.r))), cls(avg(rows.map(o => o.r))))}
      ${stat('סטופ נגרר 3ATR', rFmt(simR), cls(simR))}
    </div>
    <p class="hint">${verdict}${still ? ` ${still === 1 ? 'עסקה אחת עדיין הייתה פתוחה' : still + ' עסקאות עדיין היו פתוחות'} בסימולציה, לפי הסגירה האחרונה.` : ''}${
      rows.length < list.length ? ` מבוסס על ${rows.length} מתוך ${list.length} עסקאות; לשאר עוד אין נרות.` : ''}</p>
  </section>`;
}

/* ---- Mistakes: tagged at close or in the review, summed by what they cost
   against the trades with none. */
const MISTAKES = ['נכנסתי מוקדם', 'רדפתי אחרי המחיר', 'הזזתי סטופ למטה', 'יצאתי מפחד', 'יצאתי מאוחר', 'גודל לא נכון', 'בלי תוכנית'];
function mistakeChips(t) {
  const on = t.mistakes || [];
  return `<div class="mk"><div class="trail-t">מה השתבש? (רשות)</div><div class="chips">${MISTAKES.map((m, i) =>
    `<button type="button" class="chip${on.includes(m) ? ' on' : ''}" aria-pressed="${on.includes(m)}" onclick="toggleMistake(${t.id}, ${i}, this)">${m}</button>`).join('')}</div></div>`;
}
function toggleMistake(id, i, btn) {
  const t = findTrade(id), m = MISTAKES[i];
  if (!t) return;
  const set = new Set(t.mistakes || []);
  set.has(m) ? set.delete(m) : set.add(m);
  t.mistakes = MISTAKES.filter(x => set.has(x));
  btn.classList.toggle('on', set.has(m));
  btn.setAttribute('aria-pressed', set.has(m));
  saveTrades(true);
  haptic(8);
  if (t.status === 'closed') paintMistakes(closedTrades());
}
function paintMistakes(list) {
  const el = $('#mkSum');
  const clean = list.filter(t => !(t.mistakes || []).length).map(t => closedResult(t).r);
  const cleanR = clean.length ? clean.reduce((a, v) => a + v, 0) / clean.length : null;
  const rows = MISTAKES.map(m => {
    const rs = list.filter(t => (t.mistakes || []).includes(m)).map(t => closedResult(t).r);
    if (!rs.length) return null;
    const a = rs.reduce((s, v) => s + v, 0) / rs.length;
    return { m, n: rs.length, a, cost: cleanR == null ? null : (a - cleanR) * rs.length };
  }).filter(Boolean).sort((x, y) => (x.cost ?? 0) - (y.cost ?? 0));
  el.innerHTML = rows.length ? `<section class="card"><h2 class="card-t">טעויות</h2><table class="tagtbl">
      <thead><tr><th>טעות</th><th>עסקאות</th><th>R ממוצע</th><th>עלות</th></tr></thead><tbody>
      ${rows.map(x => `<tr><td>${x.m}</td><td>${x.n}</td><td class="${cls(x.a)}">${ltr(rFmt(x.a))}</td>
        <td class="${cls(x.cost)}">${x.cost == null ? '—' : ltr(rFmt(x.cost))}</td></tr>`).join('')}
      </tbody></table>
      <p class="hint">${cleanR == null ? 'העלות תחושב כשיהיו גם עסקאות בלי טעות.'
        : `עלות: כמה R הטעות עלתה בסך הכול, לעומת עסקה בלי טעויות (ממוצע ${ltr(rFmt(cleanR))}).`}</p></section>` : '';
}

function mountReview(t) {
  if (!t) return;
  const bars = reviewBars(t);
  if (!bars) return;
  mountMini('r' + t.id, t.s, { trade: t, bars });
}

/* ========================================================== settings tab */
function renderSettings() {
  const c = store.get(K.risk, {}) || {};
  $('#s-acct').value = c.acct || '';
  $('#s-pct').value = c.pct || '';
  paintRiskHint();
  $('#s-api').value = store.get(K.api, '') || '';
  const th = store.get(K.theme, 'auto');
  document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === th));
  renderGh();
  const v = /[?&]v=([0-9a-f]+)/.exec(($('script[src*="app.js"]') || {}).src || '');
  $('#about').innerHTML = 'גרסה ' + (v ? v[1].slice(0, 7) : 'פיתוח') +
    ' · גרפים: <a href="https://www.tradingview.com/lightweight-charts/" target="_blank" rel="noopener">TradingView Lightweight Charts</a>';
}


function paintRiskHint() {
  const c = riskCfg();
  $('#riskHint').textContent = c.acct && c.pct
    ? 'סיכון לעסקה: ' + usd(c.acct * c.pct / 100) + '. הכמות בכל סטאפ מחושבת מזה.'
    : 'בלי גודל תיק ואחוז סיכון, הכמות לא תחושב אוטומטית.';
}

function saveRisk() {
  const a = num($('#s-acct')), p = num($('#s-pct'));
  if (isFinite(p) && (p <= 0 || p > 10)) { toast('אחוז סיכון בין 0.1 ל-10'); return; }
  store.set(K.risk, { acct: isFinite(a) && a > 0 ? a : null, pct: isFinite(p) ? p : null });
  queueState();
  paintRiskHint();
  toast('נשמר');
}

function saveApi() {
  store.set(K.api, $('#s-api').value.trim());
  queueState();
  toast($('#s-api').value.trim() ? 'מפתח נשמר' : 'המפתח הוסר');
  loadFinnhub();
}

function setTheme(v) {
  store.set(K.theme, v);
  applyTheme();
  renderSettings();
}

function applyTheme() {
  const v = store.get(K.theme, 'auto');
  if (v === 'dark' || v === 'light') document.documentElement.dataset.theme = v;
  else delete document.documentElement.dataset.theme;
  $('#themeColor').setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--surface').trim());
  // Charts take their colours at creation, so they are rebuilt.
  if (CUR.C) {
    CUR.C.chart.remove();
    CUR.C = null;
    if (CUR.sym) { ensureChart(); if (CANDLES[CUR.sym]) drawMain(true); }
  }
  destroyMinis('');
}

/* ================================================================ github */
const GH_REPO_API = 'https://api.github.com/repos/eladnizri/Stocksapp';
const GH_PATH = 'data/alerts.json';
const GH_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
const ghToken = () => store.get(K.gh, '') || '';
let SYNC = { state: 'none', msg: '', at: 0 };

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let out = '';
  bytes.forEach(b => { out += String.fromCharCode(b); });
  return btoa(out);
}
function b64decode(b64) {
  const bin = atob((b64 || '').replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}
const ghHeaders = token => ({
  'Authorization': 'Bearer ' + token,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28'
});
function ghError(status) {
  const m = status === 401 ? 'הטוקן לא תקף או שפג תוקפו'
    : status === 403 ? 'לטוקן אין הרשאת כתיבה (' + ltrT('Contents: Read and write') + ')'
    : status === 404 ? 'ה-repo לא נמצא — ודא שהטוקן משויך ל-Stocksapp'
    : status === 409 ? 'הקובץ השתנה בינתיים'
    : 'שגיאה מ-GitHub (' + status + ')';
  const e = new Error(m);
  e.status = status;
  return e;
}
function ghGet(token, path = GH_PATH) {
  const url = GH_REPO_API + '/contents/' + path + '?t=' + Date.now();
  return fetch(url, { headers: ghHeaders(token), cache: 'no-store' })
    .then(r => {
      if (r.status === 404) return { sha: null, text: null };
      if (!r.ok) throw ghError(r.status);
      return r.json().then(d => d.content || !d.size ? { sha: d.sha, text: b64decode(d.content) }
        // Over 1MB the API leaves content out; the raw form still serves it.
        : fetch(url, { headers: { ...ghHeaders(token), Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' })
            .then(x => { if (!x.ok) throw ghError(x.status); return x.text(); })
            .then(text => ({ sha: d.sha, text })));
    });
}
function ghPut(token, text, sha, path = GH_PATH, message = 'Update alerts from the app') {
  const body = { message, content: b64encode(text) };
  if (sha) body.sha = sha;
  return fetch(GH_REPO_API + '/contents/' + path, {
    method: 'PUT', headers: ghHeaders(token), body: JSON.stringify(body)
  }).then(r => { if (!r.ok) throw ghError(r.status); return r.json(); });
}
function ghVerify(token) {
  return fetch(GH_REPO_API + '?t=' + Date.now(), { headers: ghHeaders(token), cache: 'no-store' })
    .then(r => { if (!r.ok) throw ghError(r.status); return r.json(); })
    .then(d => { if (d && d.permissions && d.permissions.push === false) throw ghError(403); });
}

/* Symbols the runner should keep candles for. */
function chartSymbols() {
  const set = new Set();
  SETUPS.forEach(s => set.add(s.s));
  openTrades().forEach(t => set.add(t.s));
  const cut = isoDay(new Date(Date.now() - 45 * 864e5));
  TRADES.forEach(t => { if (t.status === 'closed' && !t.barsDone && (t.closed || '') >= cut) set.add(t.s); });
  const recentCut = Date.now() - 7 * 864e5;
  Object.keys(RECENT).forEach(s => { if (RECENT[s] >= recentCut) set.add(s); });
  WATCHLIST.forEach(s => set.add(s));
  return [...set].sort();
}

function syncPayload() {
  const alerts = [];
  const seen = new Set();
  const add = (s, d, p, m) => {
    const k = s + '|' + d + '|' + p;
    if (!seen.has(k) && p > 0) { seen.add(k); alerts.push({ s, d, p, m }); }
  };
  SETUPS.forEach(s => add(s.s, s.dir || 'above', s.entry, 'כניסה לסטאפ'));
  openTrades().forEach(t => {
    add(t.s, 'below', t.stop, 'סטופ');
    if (t.target) add(t.s, 'above', t.target, 'יעד');
  });
  ALERTS.forEach(a => add(a.s, a.d, a.p, 'התראת מחיר'));
  const positions = openTrades().map(t => ({ id: t.id, s: t.s, entry: t.entry, qty: openQty(t), stop: t.stop, stop0: t.stop0, target: t.target, opened: t.opened }));
  return JSON.stringify({ alerts, positions, charts: chartSymbols() }, null, 1) + '\n';
}

let syncTimer = 0;
function queueSync() {
  if (!ghToken()) return;
  if (syncPayload() === store.get(K.synced, '')) return;
  store.set(K.dirty, true);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, 1200);
}

let SYNCING = null;
function syncNow() {
  const token = ghToken();
  if (!token) return Promise.resolve(false);
  if (SYNCING) return SYNCING.then(() => syncNow());
  const want = syncPayload();
  SYNC = { state: 'syncing', msg: '' };
  paintSync();
  const attempt = retry => ghGet(token).then(cur =>
    (cur.text != null && cur.text.trim() === want.trim()) ? true : ghPut(token, want, cur.sha)
  ).catch(e => {
    if (e.status === 409 && !retry) return attempt(true);
    throw e;
  });
  SYNCING = attempt(false).then(() => {
    store.set(K.synced, want);
    store.set(K.dirty, false);
    SYNC = { state: 'ok', msg: '', at: Date.now() };
  }, e => {
    SYNC = { state: 'err', msg: e.message || 'אין חיבור' };
  }).finally(() => {
    SYNCING = null;
    paintSync();
  });
  return SYNCING;
}

function paintSync() {
  const b = $('#syncBadge');
  if (b) {
    const map = { none: ['', ''], syncing: ['מסנכרן…', ''], ok: ['מסונכרן', 'ok'], err: ['שגיאה', 'err'],
                  needcode: ['חסר קוד חיבור', 'warn'], badkey: ['חסר קוד חיבור', 'warn'] };
    // The worse of the two syncs: the alert file and the device state.
    const rank = ['err', 'needcode', 'badkey', 'syncing', 'ok', 'none'];
    const st = rank.indexOf(SST.state) < rank.indexOf(SYNC.state) ? SST.state : SYNC.state;
    const [txt, c] = ghToken() ? (map[st] || map.none) : ['לא מחובר', 'warn'];
    b.textContent = txt;
    b.className = 'badge ' + c;
  }
  if ($('#p-settings').classList.contains('on')) renderGh();
}

function renderGh() {
  const box = $('#ghBox');
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;   // mid-paste
  if (!ghToken()) {
    box.innerHTML = `<p class="hint">החיבור שולח את ההתראות לשרת, שמעביר אותן ל-ntfy, מבקש ממנו נרות למניות חדשות
      ומסנכרן את הנתונים בין הטלפון למחשב. צריך טוקן מסוג fine-grained עם הרשאת ${ltr('<b>Contents: Read and write</b>')} ל-repo של האפליקציה.
      במכשיר שני, הדבק כאן את <b>קוד החיבור</b> מההגדרות של המכשיר הראשון.</p>
      <div class="frow"><label class="fld"><span>טוקן או קוד חיבור</span>
        <input id="ghTok" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_… או SW1.…"></label></div>
      <div class="fld-err" id="ghErr"></div>
      <div class="btns"><button class="btn" onclick="connectGh(this)">חבר</button>
        <a class="btn ghost" href="${GH_TOKEN_URL}" target="_blank" rel="noopener">צור טוקן</a></div>`;
    return;
  }
  const at = Math.max(SYNC.at || 0, SST.at || 0);
  const when = at ? ' · ' + new Date(at).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '';
  const err = SYNC.state === 'err' ? SYNC.msg : SST.state === 'err' ? SST.msg : '';
  const busyNow = SYNC.state === 'syncing' || SST.state === 'syncing';
  const pair = SST.state === 'needcode' || SST.state === 'badkey'
    ? `<div class="pair"><div class="trail-t">חיבור למכשיר השני</div>
        <p class="hint">${SST.state === 'needcode'
          ? 'יש כבר נתונים מסונכרנים ממכשיר אחר. כדי לקבל אותם כאן, הדבק את קוד החיבור מההגדרות שם.'
          : 'הנתונים המסונכרנים נעולים במפתח אחר. הדבק את קוד החיבור מהמכשיר שבו הנתונים שלך.'}</p>
        <div class="frow"><label class="fld"><span>קוד חיבור</span>
          <input id="pairIn" autocomplete="off" spellcheck="false" placeholder="SW1.…"></label></div>
        <div class="fld-err" id="pairErr"></div>
        <div class="btns"><button class="btn" onclick="usePair(this)">חבר את המכשיר</button></div></div>`
    : store.get(K.skey, '') ? `<div class="pair"><div class="trail-t">מכשיר נוסף</div>
        <p class="hint">לסנכרון עם מחשב או טלפון נוסף: העתק את קוד החיבור והדבק אותו שם בהגדרות, בשדה הטוקן.
          הקוד נותן גישה מלאה לנתונים, אז שלח אותו רק לעצמך.</p>
        <div class="btns"><button class="btn ghost" onclick="copyPair(this)">העתק קוד חיבור</button></div>
        <input id="pairOut" class="pair-out" readonly hidden aria-label="קוד חיבור"></div>` : '';
  box.innerHTML = `<div class="gh-state">${err ? '<span class="down">' + esc(err) + '</span>'
      : busyNow ? 'מסנכרן…' : 'מחובר' + (SYNC.state === 'ok' || SST.state === 'ok' ? ' · סונכרן' + when : '')}</div>
    <div class="btns"><button class="btn ghost" onclick="syncNow(); syncState()">סנכרן עכשיו</button>
      <button class="btn text" onclick="if (confirmTap(this,'לנתק? לחץ שוב')) disconnectGh()">נתק</button></div>${pair}`;
}

function connectGh(btn) {
  if (busy(btn, 3000)) return;
  const v = $('#ghTok').value.trim();
  const err = $('#ghErr');
  if (!v) { err.textContent = 'הדבק טוקן'; return; }
  const pair = readPairCode(v);
  if (v.startsWith(PAIR_PREFIX) && !pair) { err.textContent = 'קוד החיבור לא תקין. העתק אותו שוב מהמכשיר השני'; return; }
  const token = pair ? pair.t : v;
  err.textContent = '';
  btn.textContent = 'בודק…';
  ghVerify(token).then(() => {
    store.set(K.gh, token);
    store.set(K.synced, '');
    if (pair) { store.set(K.skey, pair.k); store.set(K.sbase, null); }
    toast(pair ? 'מחובר · מביא את הנתונים מהמכשיר השני' : 'GitHub מחובר');
    return syncState().then(() => syncNow());
  }).catch(e => { err.textContent = e.message || 'אין חיבור'; })
    .finally(() => { renderGh(); paintSync(); });
}

function disconnectGh() {
  store.set(K.gh, '');
  SYNC = { state: 'none', msg: '' };
  SST = { state: 'none', msg: '' };
  renderGh();
  paintSync();
}


/* ======================================================= device sync
   The phone and the computer share one file in the repo, data/state.enc:
   setups, trades, alerts, the watchlist, chart lines and the settings that
   belong to the person (risk, Finnhub key) rather than to the screen.

   The repo is public, so the file is encrypted (AES-GCM) with a random key
   that only the devices hold. The first device to sync makes the key; the
   other gets it, with the GitHub token, from a pairing code in Settings.

   Each sync merges three ways, per record, against the copy both devices
   last agreed on (K.sbase): a change on either side since then is kept, a
   record changed on both keeps this device's version, and an edit beats a
   delete, so nothing typed on one device is lost to the other. */
const STATE_PATH = 'data/state.enc';
const PAIR_PREFIX = 'SW1.';
let SST = { state: 'none', msg: '' };      // none | ok | syncing | needcode | badkey | err
let SST_RUN = null, SST_AGAIN = false, SST_TIMER = 0;

function localState() {
  return { setups: SETUPS, trades: TRADES, alerts: ALERTS, watchlist: WATCHLIST, lines: LINES,
           draws: DRAWS, mas: MASET, risk: store.get(K.risk, null), api: store.get(K.api, '') || '' };
}

const J = v => v === undefined ? undefined : JSON.stringify(v);
/* One value, three ways. `first` (no base yet: this device is joining)
   lets the other device's copy win a conflict instead of this one's. */
function pick3(b, l, r, first) {
  const jb = J(b), jl = J(l), jr = J(r);
  if (jl === jr || jr === jb) return l;
  if (jl === jb) return r;
  if (l === undefined) return r;
  if (r === undefined) return l;
  return first ? r : l;
}
/* A list, by key. Order follows this device unless only the other changed;
   records new from the other device go first, where the app adds its own. */
function merge3List(b, l, r, key, first) {
  b = b || []; l = l || []; r = r || [];
  if (J(l) === J(b) && !first) return r;
  if (J(r) === J(b) || J(l) === J(r)) return l;
  const map = a => new Map(a.map(x => [key(x), x]));
  const B = map(b), L = map(l), R = map(r);
  const fresh = r.filter(x => !L.has(key(x)) && !B.has(key(x)));
  const order = fresh.concat(l, r.filter(x => !L.has(key(x)) && B.has(key(x))));
  const seen = new Set(), out = [];
  order.forEach(x => {
    const k = key(x);
    if (seen.has(k)) return;
    seen.add(k);
    const v = pick3(B.get(k), L.get(k), R.get(k), first);
    if (v !== undefined) out.push(v);
  });
  return out;
}
function mergeState(base, local, remote) {
  const first = !base;
  base = base || {};
  const id = x => x.id, self = x => x;
  const perSym = k => {
    const out = {};
    // A device still on an older version leaves the key out: that is no change, not a delete.
    const rem = (remote[k] === undefined ? base[k] : remote[k]) || {};
    new Set([...Object.keys(local[k] || {}), ...Object.keys(rem)]).forEach(sym => {
      const v = merge3List((base[k] || {})[sym], (local[k] || {})[sym], rem[sym], id, first);
      if (v.length) out[sym] = v;
    });
    return out;
  };
  return {
    setups: merge3List(base.setups, local.setups, remote.setups, id, first),
    trades: merge3List(base.trades, local.trades, remote.trades, id, first),
    alerts: merge3List(base.alerts, local.alerts, remote.alerts, id, first),
    watchlist: merge3List(base.watchlist, local.watchlist, remote.watchlist, self, first),
    lines: perSym('lines'),
    draws: perSym('draws'),
    mas: pick3(base.mas, local.mas, remote.mas, first) || MA_DEFAULT,
    risk: pick3(base.risk, local.risk, remote.risk, first) ?? null,
    api: pick3(base.api, local.api, remote.api, first) ?? ''
  };
}

function applyState(st) {
  SETUPS = st.setups; TRADES = st.trades; ALERTS = st.alerts; LINES = st.lines; WATCHLIST = st.watchlist;
  store.set(K.setups, SETUPS); store.set(K.trades, TRADES); store.set(K.alerts, ALERTS);
  store.set(K.lines, LINES); store.set(K.watchlist, WATCHLIST);
  DRAWS = st.draws || {}; MASET = st.mas || MA_DEFAULT;
  store.set(K.draws, DRAWS); store.set(K.mas, MASET);
  renderMaMenu();
  store.set(K.risk, st.risk); store.set(K.api, st.api);
  queueSync();                     // the alert file follows what changed
  paintDot();
  if (DETAIL && !(DETAIL.k === 't' ? findTrade(DETAIL.id) : findSetup(DETAIL.id))) closeDetail();
  goTab(TAB, null, true);
  if (TAB === 'chart' && CUR.sym && CANDLES[CUR.sym] && CUR.mode === 'view') drawMain(false);
}

/* ---- the key and the file */
const toB64 = buf => { let s = ''; new Uint8Array(buf).forEach(b => { s += String.fromCharCode(b); }); return btoa(s); };
const fromB64 = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const b64url = b64 => b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unurl = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); return s + '='.repeat((4 - s.length % 4) % 4); };

function cryptoKey(raw) {
  return crypto.subtle.importKey('raw', fromB64(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
async function seal(obj, raw) {
  let data = new TextEncoder().encode(JSON.stringify(obj));
  const z = typeof CompressionStream === 'function';
  if (z) data = await pipe(data, new CompressionStream('gzip'));   // trades carry their bars; this shrinks them ~5x
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cryptoKey(raw), data);
  return JSON.stringify({ v: 1, z: z ? 1 : 0, iv: toB64(iv), ct: toB64(ct) }) + '\n';
}
async function unseal(text, raw) {
  const env = JSON.parse(text);
  let data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(env.iv) }, await cryptoKey(raw), fromB64(env.ct)));
  if (env.z) data = await pipe(data, new DecompressionStream('gzip'));
  return JSON.parse(new TextDecoder().decode(data));
}

function queueState() {
  if (!ghToken()) return;
  clearTimeout(SST_TIMER);
  SST_TIMER = setTimeout(syncState, 1500);
}

function syncState() {
  const token = ghToken();
  if (!token || !window.crypto || !crypto.subtle) return Promise.resolve();
  if (SST_RUN) { SST_AGAIN = true; return SST_RUN; }
  clearTimeout(SST_TIMER);
  const run = async () => {
    for (let tries = 0; tries < 3; tries++) {
      const cur = await ghGet(token, STATE_PATH);
      let raw = store.get(K.skey, '');
      let remote = null;
      if (cur.text) {
        if (!raw) { SST = { state: 'needcode', msg: '' }; return; }
        try { remote = await unseal(cur.text, raw); }
        catch (e) { SST = { state: 'badkey', msg: '' }; return; }
      } else if (!raw) {
        raw = toB64(crypto.getRandomValues(new Uint8Array(32)));
        store.set(K.skey, raw);
      }
      const local = localState();
      const merged = remote ? mergeState(store.get(K.sbase, null), local, remote) : local;
      if (J(merged) !== J(local)) {
        // Someone is typing: apply the other device's changes on the next round.
        if (/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '')) {
          SST_TIMER = setTimeout(syncState, 5000);
          return;
        }
        applyState(merged);
      }
      if (!remote || J(merged) !== J(remote)) {
        try { await ghPut(token, await seal(merged, raw), cur.sha, STATE_PATH, 'Sync app data'); }
        catch (e) { if ((e.status === 409 || e.status === 422) && tries < 2) continue; throw e; }
      }
      store.set(K.sbase, merged);
      SST = { state: 'ok', msg: '', at: Date.now() };
      return;
    }
  };
  if (SST.state !== 'ok') SST = { state: 'syncing', msg: '' };
  SST_RUN = run().catch(e => { SST = { state: 'err', msg: e.message || 'אין חיבור' }; })
    .finally(() => {
      SST_RUN = null;
      paintSync();
      if (SST_AGAIN) { SST_AGAIN = false; queueState(); }
    });
  return SST_RUN;
}

/* One string carrying the token and the key, for the other device. It is
   the whole of the access, so it goes only to the person's own devices. */
function pairCode() {
  return PAIR_PREFIX + b64url(btoa(JSON.stringify({ t: ghToken(), k: store.get(K.skey, '') })));
}
function readPairCode(v) {
  if (!v.startsWith(PAIR_PREFIX)) return null;
  try {
    const o = JSON.parse(atob(unurl(v.slice(PAIR_PREFIX.length))));
    return o && o.t && o.k && fromB64(o.k).length === 32 ? o : null;
  } catch (e) { return null; }
}
function copyPair(btn) {
  const code = pairCode();
  const done = () => { haptic(10); toast('הקוד הועתק. הדבק אותו בהגדרות במכשיר השני'); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done, () => showPair());
  else showPair();
}
function showPair() {
  const f = $('#pairOut');
  if (!f) return;
  f.hidden = false;
  f.value = pairCode();
  f.focus();
  f.select();
}
/* Paste a code on a device already connected with its own token. */
function usePair(btn) {
  const o = readPairCode($('#pairIn').value.trim());
  if (!o) { $('#pairErr').textContent = 'הקוד לא תקין. העתק אותו שוב מהמכשיר השני'; return; }
  if (busy(btn, 3000)) return;
  store.set(K.gh, o.t);
  store.set(K.skey, o.k);
  store.set(K.sbase, null);
  SST = { state: 'syncing', msg: '' };
  renderGh();
  syncState().then(() => { if (SST.state === 'ok') toast('המכשירים מסונכרנים'); });
}

/* ============================================================ navigation */
let TAB = 'chart';
const TAB_ORDER = ['chart', 'active', 'review', 'settings'];

function moveTabInd(name) {
  const ind = $('#tabInd');
  const btn = document.querySelector('.tab[data-tab="' + name + '"]');
  if (!ind || !btn) return;
  const bar = btn.parentElement.getBoundingClientRect();
  const b = btn.getBoundingClientRect();
  // The desktop rail stacks the tabs, so the pill moves down instead of across.
  if (getComputedStyle(btn.parentElement).flexDirection === 'column') {
    ind.style.width = '';
    ind.style.height = b.height + 'px';
    ind.style.transform = 'translateY(' + (b.top - bar.top) + 'px)';
    return;
  }
  ind.style.height = '';
  const w = b.width;
  ind.style.width = w + 'px';
  ind.style.transform = 'translateX(' + (b.left - bar.left + (b.width - w) / 2) + 'px)';
}

function goTab(name, focusId, fromHistory) {
  const changedTab = TAB !== name;
  const prevIdx = TAB_ORDER.indexOf(TAB);
  const dir = TAB_ORDER.indexOf(name) > prevIdx ? 'slide-fwd' : 'slide-back';
  TAB = name;
  // Back returns to the previous tab instead of leaving the app.
  if (!fromHistory && (changedTab || !history.state)) {
    history[history.state ? 'pushState' : 'replaceState']({ tab: name }, '');
  }
  document.querySelectorAll('.page').forEach(p => {
    const on = p.id === 'p-' + name;
    p.classList.toggle('on', on);
    p.classList.remove('slide-fwd', 'slide-back');
    if (on && changedTab) p.classList.add(dir);
  });
  if (!focusId && changedTab) { const pg = document.getElementById('p-' + name); if (pg) pg.scrollTop = 0; }
  document.querySelectorAll('.tab').forEach(b => {
    b.classList.toggle('on', b.dataset.tab === name);
    if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  moveTabInd(name);
  if (name === 'active') renderActive();
  if (name === 'review') renderReview();
  if (name === 'settings') renderSettings();
  if (name === 'chart') {
    renderWatchlist();
    requestAnimationFrame(() => {
      if (CUR.needRange && !$('#chartBox').hidden && CANDLES[CUR.sym]) setRange(CUR.range);
      layoutPills();
    });
  }
  if (focusId) {
    requestAnimationFrame(() => {
      const el = document.getElementById(focusId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  if (changedTab) haptic(6);
  if (name !== 'active') closeDetail();
  paintTopbar();
}

/* ---- Large titles collapse into a small glass bar as the page scrolls,
   as on iOS. Tapping the bar scrolls back to the top. */
let TOPBAR_RAF = 0;
function paintTopbar() {
  TOPBAR_RAF = 0;
  const pg = document.querySelector('.page.on'), bar = $('#topbar');
  if (!pg || !bar) return;
  const barB = bar.getBoundingClientRect().bottom;
  let title = '', head = null;
  if (pg.id === 'p-chart' && !$('#chartBox').hidden) { title = CUR.sym || ''; head = $('.sym-head'); }
  else { head = pg.querySelector('.top h1'); title = head ? head.textContent : ''; }
  bar.classList.toggle('on', pg.scrollTop > 2);
  bar.classList.toggle('titled', !!head && head.getBoundingClientRect().bottom < barB);
  const t = $('#topTitle');
  if (t.textContent !== title) t.textContent = title;
}
function topbarSoon() { if (!TOPBAR_RAF) TOPBAR_RAF = requestAnimationFrame(paintTopbar); }

/* ---- Pull to refresh on the list pages. The page follows the finger with
   resistance; past the threshold a tick plays and letting go refreshes. */
const PTR_AT = 64;
let REFRESHING = false;
function canPull(pg, target) {
  if (!pg || REFRESHING || pg.scrollTop > 0) return false;
  if (pg.id === 'p-active') return !target.closest('.mini, .chart-wrap, input, textarea');
  return pg.id === 'p-chart' && $('#chartBox').hidden && !target.closest('input');
}
function initPullRefresh() {
  const ptr = $('#ptr');
  let P = null;
  const set = (pg, y, animate) => {
    pg.style.transition = ptr.style.transition = animate ? '' : 'none';
    pg.style.transform = y ? `translateY(${y}px)` : '';
    ptr.style.opacity = Math.min(1, y / PTR_AT);
    ptr.style.transform = `translate(-50%, ${Math.min(y, PTR_AT) - PTR_AT}px) rotate(${y * 4}deg)`;
  };
  document.addEventListener('touchstart', e => {
    const pg = e.target.closest('.page.on');
    P = canPull(pg, e.target) && e.touches.length === 1
      ? { pg, x0: e.touches[0].clientX, y0: e.touches[0].clientY, y: 0, armed: false, axis: null } : null;
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!P) return;
    const dx = e.touches[0].clientX - P.x0, dy = e.touches[0].clientY - P.y0;
    if (!P.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      P.axis = dy > Math.abs(dx) && P.pg.scrollTop <= 0 ? 'pull' : 'no';
    }
    if (P.axis !== 'pull' || (SW && (SW.axis === 'x' || SW.axis === 'lp'))) return;
    P.y = clamp(dy * .5, 0, 110);
    set(P.pg, P.y, false);
    const armed = P.y >= PTR_AT;
    if (armed !== P.armed) { P.armed = armed; if (armed) haptic(10); }
  }, { passive: true });
  const end = () => {
    if (!P) return;
    const { pg, armed, axis } = P;
    P = null;
    if (axis !== 'pull') return;
    if (!armed) { set(pg, 0, true); return; }
    set(pg, PTR_AT - 8, true);
    ptr.classList.add('spin');
    refreshAll().finally(() => { ptr.classList.remove('spin'); set(pg, 0, true); });
  };
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', end, { passive: true });
}

async function refreshAll() {
  REFRESHING = true;
  const t0 = Date.now();
  const syms = [...new Set([...WATCHLIST, ...openTrades().map(t => t.s), ...SETUPS.map(s => s.s)])];
  try {
    const res = await Promise.allSettled([loadTickers(true), loadFinnhub(), ...syms.map(s => loadCandles(s, true))]);
    if (!navigator.onLine || (res.length > 2 && res.every(r => r.status === 'rejected' || r.value == null)))
      toast('לא הצלחתי לרענן. בדוק את החיבור');
    // Long enough for the spinner to register as a refresh.
    await new Promise(r => setTimeout(r, Math.max(0, 600 - (Date.now() - t0))));
  } finally {
    REFRESHING = false;
  }
  onPrices();
  if (TAB === 'active') renderActive(); else paintWatchlist();
}

/* ======================================================== update / boot */
function checkForUpdate() {
  if (navigator.serviceWorker && navigator.serviceWorker.controller) return;
  const el = $('script[src*="app.js"]');
  const m = el && /[?&]v=([0-9a-f]+)/.exec(el.getAttribute('src') || '');
  if (!m) return;
  getJson('version.json?t=' + Date.now()).then(v => {
    if (!v || !v.app || v.app === m[1]) return;
    let tried = null;
    try { tried = sessionStorage.getItem('sw_updated_to'); } catch (e) {}
    if (tried === v.app) return;
    try { sessionStorage.setItem('sw_updated_to', v.app); } catch (e) {}
    location.replace(location.pathname + '?build=' + v.app);
  }).catch(() => {});
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
  navigator.serviceWorker.register('sw.js').then(reg => {
    const modal = $('#update-modal');
    const offer = worker => {
      modal.hidden = false;
      $('#update-btn').onclick = () => { $('#update-btn').disabled = true; worker.postMessage('SKIP_WAITING'); };
      $('#update-later').onclick = () => { modal.hidden = true; };
    };
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const fresh = reg.installing;
      if (!fresh) return;
      fresh.addEventListener('statechange', () => {
        if (fresh.state === 'installed' && navigator.serviceWorker.controller) offer(fresh);
      });
    });
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      reloading = true;
      location.reload();
    });
    setInterval(() => reg.update().catch(() => {}), 30 * 60e3);
  }).catch(() => {});
}

function boot() {
  OLD_KEYS.forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
  checkForUpdate();
  registerServiceWorker();
  applyTheme();
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (store.get(K.theme, 'auto') === 'auto') { applyTheme(); goTab(TAB); }
    });
  } catch (e) {}
  document.querySelectorAll('#range button').forEach(b => b.addEventListener('click', () => setRange(+b.dataset.n)));
  document.querySelectorAll('#themeSeg button').forEach(b => b.addEventListener('click', () => setTheme(b.dataset.v)));
  new ResizeObserver(() => requestAnimationFrame(layoutPills)).observe($('#chartWrap'));
  renderRecent();
  initWatchlist();
  initPullRefresh();
  initSheet();
  renderWatchlist();
  document.addEventListener('scroll', topbarSoon, { capture: true, passive: true });
  $('#topbar').addEventListener('click', () => {
    const pg = document.querySelector('.page.on');
    if (pg) pg.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  setInterval(paintMarket, 30e3);
  window.addEventListener('popstate', e => { if (e.state && e.state.tab) goTab(e.state.tab, null, true); });
  goTab(openTrades().length || SETUPS.length ? 'active' : 'chart');
  requestAnimationFrame(() => { $('#tabInd').dataset.ready = '1'; });
  window.addEventListener('resize', () => moveTabInd(TAB));
  const wide = () => { if (WIDE.matches && !CUR.sym && WATCHLIST.length) openSymbol(WATCHLIST[0], { stay: true }); };
  WIDE.addEventListener('change', wide);
  wide();
  document.addEventListener('keydown', e => {   // "/" jumps to the symbol search, as on most sites
    if (e.key !== '/' || e.metaKey || e.ctrlKey || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    e.preventDefault();
    goTab('chart');
    if (!WIDE.matches) backToList();
    $('#q').focus();
  });
  renderMaMenu();
  paintSync();
  syncState();
  loadTickers(true);
  loadFinnhub();
  startPolling();
  if (SETUPS_OFF) { SETUPS.forEach(s => { s.alert = true; }); saveSetups(); }
  queueSync();   // a build that adds fields to the payload sends them without waiting for an edit
  if (ghToken() && store.get(K.dirty, false)) syncNow();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
