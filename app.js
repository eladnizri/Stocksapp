/* Stock analysis app.
 *
 * Two data planes, because each source only works from one place:
 *   - data/screener.json  : built nightly on a runner from SEC EDGAR filings
 *                           and Nasdaq price history. Covers ~600 companies.
 *   - Yahoo, live         : fetched from the device. Yahoo blocks datacenter
 *                           IPs, so this only works here, on the phone.
 * The snapshot carries the analysis; Yahoo refreshes the price and supplies
 * analyst targets on top.
 */
'use strict';

var $ = function (s) { return document.querySelector(s); };

/* Stops a second tap landing while the first is still being handled. A
   double tap on "הוסף התראה" used to add the alert twice, and on "חבר" it
   sent two token checks. Re-enabled on a timer rather than in a callback, so
   a handler that throws cannot leave the button dead. */
function busy(btn, ms) {
  if (!btn || btn.tagName !== 'BUTTON') return false;
  if (btn.disabled) return true;
  btn.disabled = true;
  setTimeout(function () { btn.disabled = false; }, ms || 700);
  return false;
}

var LS = {
  alerts: 'sa_alerts',
  snap: 'sa_snap',
  /* A GitHub token, so the app can write the alert list into the repo the
     scheduled checker reads. It stays on this device and is never sent
     anywhere but api.github.com. */
  gh: 'sa_gh',
  /* Set the moment an alert changes and cleared once the change reaches
     GitHub. Without it a copy that failed to push would silently adopt the
     older remote list on the next open and lose the change. */
  dirty: 'sa_dirty',
  trades: 'sa_trades',
  risk: 'sa_risk',
  watch: 'sa_watch',
  folds: 'sa_folds',
  /* A Finnhub key, or a worker/quotes.js endpoint. Kept as a setting rather
     than baked in so the URL is the deployer's. Without one the app runs on
     data/tickers.json alone, which the runner rebuilds every fifteen
     minutes. */
  api: 'sa_api',
  /* Set once the walkthrough has been seen, so it opens itself exactly once,
     on a fresh install. */
  guide: 'sa_guide'
};

var store = {
  get: function (k, d) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }
    catch (e) { return d; }
  },
  set: function (k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }
};

/* ------------------------------------------------------------ formatting */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function num(v, d) {
  if (v == null || isNaN(v)) return '—';
  return Number(v).toLocaleString('en-US', {
    minimumFractionDigits: d == null ? 2 : d,
    maximumFractionDigits: d == null ? 2 : d
  });
}
function pct(v, d) {
  if (v == null || isNaN(v)) return '—';
  return (v > 0 ? '+' : '') + num(v, d == null ? 2 : d) + '%';
}
function money(v) {
  if (v == null || isNaN(v)) return '—';
  return '$' + num(v);
}
function big(v) {
  if (v == null || isNaN(v)) return '—';
  var a = Math.abs(v);
  if (a >= 1e12) return '$' + num(v / 1e12, 2) + 'T';
  if (a >= 1e9) return '$' + num(v / 1e9, 1) + 'B';
  if (a >= 1e6) return '$' + num(v / 1e6, 0) + 'M';
  return '$' + num(v, 0);
}
function cls(v) { return v > 0 ? 'up' : v < 0 ? 'down' : ''; }

/* RSI is not a quality score - both ends are the signal. Overbought reads
   warm, oversold reads cool, and the broad middle is deliberately muted so
   the eye lands on the extremes. */
function rsiColor(v) {
  if (v == null) return 'var(--muted)';
  if (v >= 70) return 'var(--loss)';
  if (v >= 60) return 'var(--watch)';
  if (v <= 30) return 'var(--gain)';
  if (v <= 40) return '#7E9A3C';
  return 'var(--muted)';
}

/* Colour ramp for any 0..100 band: red -> brass -> green. Used by the metric
   bars, where 100 always means "the good end" of whatever is being shown. */
function bandColor(v) {
  if (v == null) return 'var(--muted)';
  if (v >= 70) return 'var(--gain)';
  if (v >= 50) return '#7E9A3C';
  if (v >= 30) return 'var(--watch)';
  return 'var(--loss)';
}

/* ---------------------------------------------------------- quote client */
/* One place every live price in the app comes from.
 *
 * Yahoo and Nasdaq both refuse to send a CORS header, so a browser can never
 * read either of them directly, and the public proxies that used to bridge
 * that failed together. That much was measured. What was NOT measured, and
 * was wrongly assumed for a while, is that no quote API at all is readable
 * from a page - several are, and they were simply never tried:
 *
 *   Finnhub            Access-Control-Allow-Origin: *   free key, 60/min
 *   Frankfurter        Access-Control-Allow-Origin: *   no key at all
 *
 * So there are two ways to give the app live prices, and this file supports
 * both from a single setting:
 *
 *   a Finnhub key   - one signup, paste the key, done. Covers every stock
 *                     and ETF, which is everything the app charts.
 *   a Worker URL    - worker/quotes.js on Cloudflare. More setup, but it also
 *                     carries indices and runs the alert schedule.
 *
 * Whichever is configured, USD/ILS comes from Frankfurter, which needs no
 * key from anyone. With neither configured the app falls back to the repo
 * file, exactly as before. */

/* Either a Worker URL or a Finnhub key, told apart by shape rather than by
   asking the person to declare which one they pasted. A key cannot begin
   with https:// and a URL always does. */
function quoteSource() {
  var v = String(store.get(LS.api, '') || '').trim();
  if (!v) return { kind: 'none' };
  if (/^https?:\/\//i.test(v)) {
    return { kind: 'worker', url: v.replace(/\/+$/, '') };
  }
  return { kind: 'finnhub', key: v };
}

function hasQuoteSource() {
  return quoteSource().kind !== 'none';
}

var QUOTE_BATCH = 25;        // matches MAX_SYMBOLS in the worker
var FINNHUB_MAX = 30;        // per refresh, to stay inside 60 calls a minute

function getJson(url, ms) {
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, ms || 9000);
  return fetch(url, { signal: ctrl.signal, cache: 'no-store' })
    .then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .catch(function (e) { clearTimeout(timer); throw e; });
}

/* One symbol from Finnhub. c is the last price and dp the day's percent; a
   zero c is how it reports a symbol it does not carry, so that is treated as
   no answer rather than as a stock worth nothing. */
function finnhubQuote(sym, key) {
  return getJson('https://finnhub.io/api/v1/quote?symbol=' +
                 encodeURIComponent(sym) + '&token=' + encodeURIComponent(key), 8000)
    .then(function (d) {
      if (!d || !d.c) return null;
      return { p: d.c, c: d.dp == null ? null : d.dp, n: '', st: '' };
    })
    .catch(function () { return null; });
}

/* Asks for many symbols at once: the home screen's seven, or a whole
   watchlist. A worker takes them in one request; Finnhub is one call per
   symbol, which its 60-a-minute allowance covers comfortably. */
function quoteMany(syms) {
  var list = (syms || []).filter(Boolean);
  if (!list.length) return Promise.resolve({});
  var src = quoteSource();

  var rest = list;
  var jobs = [];

  if (src.kind === 'worker' && rest.length) {
    var chunks = [];
    for (var i = 0; i < rest.length; i += QUOTE_BATCH) {
      chunks.push(rest.slice(i, i + QUOTE_BATCH));
    }
    jobs.push(Promise.all(chunks.map(function (part) {
      return getJson(src.url + '/q?s=' + encodeURIComponent(part.join(',')), 9000)
        .then(function (d) {
          var o = (d && d.quotes) || {};
          return Object.keys(o).map(function (k) { return [k, o[k]]; });
        })
        .catch(function () { return []; });
    })).then(function (parts) {
      return parts.reduce(function (a, b) { return a.concat(b); }, []);
    }));
  } else if (src.kind === 'finnhub' && rest.length) {
    /* Finnhub carries stocks and ETFs. It has no index feed on the free tier,
       so ^VIX is left without an answer rather than filled with something
       that is not the VIX. */
    var wanted = rest.slice(0, FINNHUB_MAX);
    jobs.push(Promise.all(wanted.map(function (s) {
      return finnhubQuote(s, src.key).then(function (q) { return [s, q]; });
    })));
  }

  return Promise.all(jobs).then(function (groups) {
    var out = {};
    groups.forEach(function (pairs) {
      pairs.forEach(function (kv) { if (kv[1]) out[kv[0]] = kv[1]; });
    });
    return out;
  });
}

/* The shape the rest of the app already expects from a quote. */
function toQuote(q) {
  if (!q || q.p == null) return null;
  return {
    price: q.p,
    chgPct: q.c == null ? null : q.c,
    prev: null,
    cur: 'USD',
    state: q.st || '',
    name: q.n || ''
  };
}

/* One symbol, for the analysis sheet. Falls back to the old proxy chain when
   nothing is configured, so a device that has not been set up still shows
   whatever the proxies can manage. */
function liveQuote(sym) {
  /* Nothing configured: the card already shows the runner's price for this
     symbol, which is at most fifteen minutes old. There is no second source
     to try - the public CORS proxies that used to stand in here were
     unreliable enough that the project's own probes said so. */
  if (!hasQuoteSource()) return Promise.reject(new Error('אין מקור חי'));
  return quoteMany([sym]).then(function (all) {
    var q = toQuote(all[sym]);
    if (q) return q;
    throw new Error('אין נתונים');
  });
}

/* --------------------------------------------------------------- snapshot */
var SNAP = null;
var SNAP_BY_SYM = {};

function loadSnapshot() {
  var cached = store.get(LS.snap, null);
  if (cached && cached.rows) useSnapshot(cached, true);

  return fetch('data/screener.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (d) {
      if (!d || !d.rows || !d.rows.length) throw new Error('קובץ ריק');
      if (!cached || cached.generated !== d.generated) {
        try { store.set(LS.snap, d); } catch (e) {}
      }
      useSnapshot(d, false);
      return d;
    })
    .catch(function (e) {
      if (!SNAP) renderDataStatus(e.message);
      return null;
    });
}

function useSnapshot(d, isCache) {
  SNAP = d;
  SNAP_BY_SYM = {};
  for (var i = 0; i < d.rows.length; i++) SNAP_BY_SYM[d.rows[i].s] = d.rows[i];
  renderDataStatus(null, isCache);
}

/* ------------------------------------------------------------ navigation */
var TAB_ORDER = ['home', 'watch', 'trades'];

function reduced() {
  try {
    return window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (e) { return false; }
}

/* A short tick on navigation and on a fired alert. Absent on iOS Safari, which
   simply has no vibrate - the guard makes that a no-op rather than a throw. */
function haptic(ms) {
  try { if (navigator.vibrate) navigator.vibrate(ms || 8); } catch (e) {}
}

/* Replays the card stagger on the page being entered. The class has to come
   off first and the reflow has to be forced, or re-entering the same tab
   re-adds a class that is already there and nothing animates. */
function playEnter(el) {
  if (!el || reduced()) return;
  el.classList.remove('enter');
  void el.offsetWidth;
  el.classList.add('enter');
}

/* Bars render at zero width carrying their target in data-w, then get it
   applied a frame later so the CSS width transition has two values to move
   between. Painting the final width straight into the markup gives the
   transition nothing to do and the bar simply appears. */
function paintBars(root, animate) {
  if (!root) return;
  var bars = root.querySelectorAll('[data-w]');
  if (!bars.length) return;
  var apply = function () {
    for (var i = 0; i < bars.length; i++) {
      bars[i].style.width = bars[i].getAttribute('data-w') + '%';
    }
  };
  if (!animate || reduced()) { apply(); return; }
  requestAnimationFrame(function () { requestAnimationFrame(apply); });
}


function goTab(name, opts) {
  var idx = TAB_ORDER.indexOf(name);
  if (idx < 0) return;
  var silent = opts && opts.silent;
  var was = currentTab();

  var track = $('#track');
  if (track) {
    /* Clearing the drag state here makes goTab authoritative: an interrupted
       gesture leaves an inline transform behind that outranks the stylesheet,
       and without this a tab tap afterwards would move the index but not the
       track, stranding the view between pages. */
    track.classList.remove('dragging');
    track.style.transform = '';
    track.style.setProperty('--page-idx', idx);
  }

  var pages = document.querySelectorAll('.page');
  for (var i = 0; i < pages.length; i++) {
    pages[i].classList.toggle('on', pages[i].id === 'p-' + name);
  }

  var tabs = document.querySelectorAll('.tab');
  for (var j = 0; j < tabs.length; j++) {
    var on = tabs[j].dataset.page === name;
    tabs[j].classList.toggle('on', on);
    if (on) $('#tabbar').style.setProperty('--tab-idx', j);
  }

  if (was !== name) {
    if (!silent) haptic(8);
    /* Skipped when a drag brought us here: the page was already on screen and
       being pulled in, so replaying its entrance would flash content the eye
       has been tracking the whole way. A tab tap has no such lead-in. */
    if (!(opts && opts.noEnter)) playEnter($('#p-' + name));
  }

  if (name === 'watch') {
    renderWatchlist(); renderAlerts(); renderEarningsSoon(); checkAlerts(false);
  }
  if (name === 'trades') { renderTrades(); }
  if (name === 'home') { renderHome(); }
}

function currentTab() {
  var on = document.querySelector('.tab.on');
  return on ? on.dataset.page : TAB_ORDER[0];
}

/* The analysis lives in a bottom sheet so it can be opened from anywhere
   without losing the page underneath. */
var sheetTimer = null;

function openSheet() {
  var m = $('#sheet');
  if (sheetTimer) { clearTimeout(sheetTimer); sheetTimer = null; }
  m.classList.remove('hidden', 'dragging');
  var sh = $('.modal-sheet');
  sh.style.transform = '';
  // Force a frame at translateY(100%) before .open, or the browser collapses
  // both styles into one paint and the sheet appears with no travel.
  void m.offsetWidth;
  m.classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closeSheet() {
  var m = $('#sheet');
  if (m.classList.contains('hidden')) return;
  var sh = $('.modal-sheet');
  m.classList.remove('dragging', 'open');
  sh.style.transform = '';
  document.body.style.overflow = '';
  CUR = null;
  if (sheetTimer) clearTimeout(sheetTimer);
  // Kept in step with the .modal-sheet transition duration in the stylesheet.
  sheetTimer = setTimeout(function () {
    m.classList.add('hidden');
    sheetTimer = null;
  }, reduced() ? 0 : 380);
}
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && !$('#sheet').classList.contains('hidden')) closeSheet();
});






/* ============================================================ watchlist ==
 * Symbols you are following but have neither an alert nor a position on.
 * Deliberately separate from both: an alert is a level you want to be told
 * about, a trade is money at stake, and this is neither. */
function watchlist() { return store.get(LS.watch, []); }

function addWatch(sym, btn) {
  if (busy(btn)) return;
  var el = $('#w-sym');
  sym = (sym || (el && el.value) || '').trim().toUpperCase();
  if (!sym) return;
  var list = watchlist();
  if (list.indexOf(sym) < 0) list.unshift(sym);
  store.set(LS.watch, list.slice(0, 40));
  if (el) el.value = '';
  renderWatchlist();
  checkAlerts(false);
  queueSync();          // the runner prices whatever is on this list
  haptic(10);
}

function removeWatch(sym) {
  store.set(LS.watch, watchlist().filter(function (s) { return s !== sym; }));
  renderWatchlist();
  queueSync();
}

function inWatchlist(sym) { return watchlist().indexOf(sym) >= 0; }

function toggleWatch(sym) {
  if (inWatchlist(sym)) removeWatch(sym); else addWatch(sym);
  if (CUR === sym) openSymbol(sym);      // refresh the sheet's star
}

function renderWatchlist() {
  var box = $('#watchlist');
  if (!box) return;
  var list = watchlist();
  var c = $('#wlCount');
  if (c) c.textContent = list.length ? list.length + ' מניות' : '';
  if (!list.length) {
    box.innerHTML = '<div class="msg">אין מניות במעקב. הוסף כאן, או מכוכב ' +
      'מכרטיס המניה.</div>';
    return;
  }
  box.innerHTML = list.map(function (sym) {
    var row = SNAP_BY_SYM[sym];
    var t = (row && row.t) || {};
    var price = ALERT_PRICES[sym] != null ? ALERT_PRICES[sym] : t.price;
    /* Was the fundamental score. RSI replaces it: it is the number the swing
       card is built around, it exists for every row that has price history,
       and both of its ends are the signal rather than just the top. */
    var rsi = (row && row.t && row.t.rsi != null) ? Math.round(row.t.rsi) : null;
    return '<div class="wl">' +
      '<button class="wl-id" onclick="openSymbol(\'' + esc(sym) + '\')">' +
        '<span class="sym">' + esc(sym) + '</span>' +
        '<span class="nm">' + esc((row && row.n) || '') + '</span>' +
      '</button>' +
      '<span class="wl-px">' +
        '<span class="pr">' + (price == null ? '…' : money(price)) + '</span>' +
        '<span class="d ' + cls(t.chg1d) + '">' + pct(t.chg1d, 1) + '</span>' +
      '</span>' +
      '<span class="wl-sc" style="color:' + rsiColor(rsi) + '">' +
        (rsi == null ? '—' : rsi) + '</span>' +
      '<button class="tr-x" onclick="removeWatch(\'' + esc(sym) +
        '\')" aria-label="הסר">✕</button>' +
      '</div>';
  }).join('');
}

/* -------------------------------------------------------- analysis page */
var CUR = null;
/* True only for the first paint of a symbol. The live quote arriving a second
   later re-renders the same sheet, and replaying the entrance then would look
   like the panel had reloaded itself. */
var SHEET_FRESH = false;

/* Reveals the sheet's rings, counters and bars. */
function runSheetIntro(animate) {
  var body = $('#sheetBody');
  var sh = $('.modal-sheet');
  if (sh) sh.classList.toggle('quiet', !animate);
  if (!body) return;
  /* The score ring and its counting number were the other half of this: both
     belonged to the fundamental score, which the sheet no longer shows. The
     metric bars are all that is left to reveal. */
  paintBars(body, animate);
}

/* Opens the symbol card: the swing view of one stock.
 *
 * Deliberately not an analysis screen. There are no scores, no multiples, no
 * filings and no analyst targets - that material answered "is this a good
 * company", which is a different question from "where is my stop and how far
 * is price from the levels that matter". What is left is what a swing is
 * actually read against: the live price, the moving averages and the 52-week
 * extremes with the distance to each, volatility, and the next report date. */
function tvChart(sym) {
  return '<div class="tv-wrap"><iframe class="tv-frame" ' +
    'src="https://s.tradingview.com/widgetembed/?hideideas=1&overrides=%7B%7D' +
    '&enabled_features=%5B%5D&disabled_features=%5B%5D&locale=he_IL' +
    '&utm_source=stocksapp&utm_medium=widget' +
    '&symbol=' + encodeURIComponent(sym) +
    '&interval=D&timezone=exchange&theme=light&style=1' +
    '&hide_top_toolbar=1&hide_legend=1&save_image=0' +
    '&hide_volume=0&allow_symbol_change=0' +
    '&calendar=0&hide_side_toolbar=1&studies=%5B%5D' +
    '&width=100%25&height=100%25"' +
    ' frameborder="0" allowtransparency="true" scrolling="no"' +
    ' loading="lazy"></iframe></div>';
}

function openSymbol(sym) {
  sym = (sym || '').trim().toUpperCase();
  if (!sym) return;
  CUR = sym;
  SHEET_FRESH = true;
  haptic(8);
  openSheet();
  $('.modal-sheet').scrollTop = 0;

  var row = SNAP_BY_SYM[sym] || null;
  renderSymbolCard(sym, row, null);

  liveQuote(sym).then(function (q) {
    if (CUR === sym) renderSymbolCard(sym, row, q);
  }).catch(function () {});
}

var LIVE = { q: null };

function renderSymbolCard(sym, row, quote) {
  if (quote !== undefined) LIVE.q = quote;
  if (quote === null) LIVE = { q: null };

  var q = LIVE.q;
  var t = (row && row.t) || {};
  /* The same ladder every other price in the app uses: a live quote if one
     has landed, then the runner's file, then last night's close. Reading
     t.price straight off the snapshot here put a stale number in the header
     while the swing card directly below it showed today's. */
  var price = (q && q.price != null) ? q.price
            : (ALERT_PRICES[sym] != null ? ALERT_PRICES[sym] : t.price);
  // The live source's name is richer when present; the snapshot's always is.
  var name = (q && q.name) || (row && row.n) || '';
  var chgPct = q ? q.chgPct : t.chg1d;

  /* An open position on this symbol is the reason the card is usually being
     opened at all, so its levels lead rather than hiding behind a tab. */
  var pos = null;
  openTrades().forEach(function (tr) { if (tr.s === sym) pos = tr; });

  var html = '<div class="card">' +
    '<div class="q-head">' +
      '<div style="display:flex;align-items:flex-start;gap:10px">' +
        '<div style="flex:1;min-width:0">' +
          '<div class="q-name">' + esc(sym) + '</div>' +
          '<div class="q-sub">' + (name ? esc(name) : '—') +
            (row && row.sec ? ' · ' + esc(row.sec) : '') + '</div>' +
        '</div>' +
        '<button class="icon-btn star' + (inWatchlist(sym) ? ' on' : '') +
          '" onclick="toggleWatch(\'' + esc(sym) + '\')" aria-label="מעקב">' +
          '<svg viewBox="0 0 24 24"><path d="M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5' +
          'L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z"/></svg>' +
        '</button>' +
        '<button class="icon-btn" onclick="closeSheet()" aria-label="סגור">' +
          '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
        '</button>' +
      '</div>' +
      '<div class="q-price">' +
        (price == null ? '<span class="skel" style="width:120px;height:30px"></span>'
                       : money(price)) + '</div>' +
      '<div class="q-chg ' + cls(chgPct) + '">' + pct(chgPct) + '</div>' +
      earningsLine(row && row.er) +
    '</div></div>';

  html += tvChart(sym);

  if (pos) html += '<div class="card">' +
    '<div class="card-h"><span>הסווינג שלך</span>' +
      '<span class="sub">' + esc(pos.tag || 'פתוח') + '</span></div>' +
    tradeCardHtml(pos) + '</div>';

  html += renderLevels(t, price);
  html += renderSwingStats(t);
  html += renderAlertBox(sym, price);

  if (!row) {
    html += '<div class="card"><div class="msg">אין רמות שמורות ל־' + esc(sym) +
      '. המחיר החי מוצג למעלה, ואפשר להגדיר עליה התראה. הוסף אותה למעקב ' +
      'והרמות יגיעו בסריקה הבאה.</div></div>';
  } else if (SNAP && SNAP.generated) {
    html += '<div class="stamp">רמות מעודכנות ל־' +
      esc(SNAP.generated.slice(0, 10)) + '</div>';
  }

  $('#sheetBody').innerHTML = html;
  runSheetIntro(SHEET_FRESH);
  SHEET_FRESH = false;
}

/* The handful of numbers a swing is sized and timed by, and nothing else.
   RSI says whether the move is stretched, ATR says how wide a stop has to be
   to survive a normal day, and the distances to the moving averages say where
   the trend currently sits. */
function renderSwingStats(t) {
  if (!t.price) return '';
  var rows = '';
  rows += metricRow('RSI (14)', t.rsi, '', 20, 80, 0);
  rows += metricRow('תנודתיות (ATR)', t.atrPct, '%', 8, 1, 1);
  rows += metricRow('מרחק משיא 52ש׳', t.from52High, '%', -60, 0, 1);
  rows += metricRow('מעל ממוצע 50', t.vma50, '%', -20, 20, 1);
  rows += metricRow('מעל ממוצע 150', t.vma150, '%', -30, 40, 1);
  rows += metricRow('מעל ממוצע 200', t.vma200, '%', -30, 40, 1);

  var perf = [['חודש', t.chg1m], ['3 חודשים', t.chg3m],
              ['6 חודשים', t.chg6m], ['שנה', t.chg12m]];

  return '<div class="card">' +
    '<div class="card-h"><span>מצב המניה</span>' +
      '<span class="sub">' + (t.atr ? 'ATR ' + money(t.atr) : '') + '</span></div>' +
    '<div class="mtable">' + rows + '</div>' +
    '<div class="mtable" style="border-top:1px solid var(--line);margin-top:10px;padding-top:10px">' +
      perf.map(function (p) {
        return '<div class="mrow" style="grid-template-columns:1fr auto">' +
          '<span class="lb">' + p[0] + '</span>' +
          '<span class="vl ' + cls(p[1]) + '">' + pct(p[1], 1) + '</span></div>';
      }).join('') +
    '</div></div>';
}

/* Next scheduled report. Nasdaq gives a date and, usually, the consensus EPS
   for that quarter. Shown relative as well as absolute, because "in 3 days"
   is what actually matters when deciding whether to open a position. */
function earningsLine(er) {
  /* Nasdaq publishes report dates only a few weeks out, so between earnings
     seasons most companies genuinely have none. Say so rather than omitting
     the row, which reads as a missing feature instead of a missing date. */
  var d = er && er.d ? new Date(er.d + 'T12:00:00') : null;
  if (!d || isNaN(d)) {
    return '<div class="earn"><span class="earn-k">דוח הבא</span>' +
      '<span class="earn-v" style="color:var(--muted);font-weight:600">' +
      'טרם פורסם</span></div>';
  }
  // Measured from midnight, not from now, so "מחר" does not become "היום"
  // late in the evening or "בעוד יומיים" early in the morning.
  var midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  var days = Math.floor((d - midnight) / 86400000);
  var when = days < 0 ? '' : days === 0 ? 'היום'
    : days === 1 ? 'מחר' : 'בעוד ' + days + ' ימים';
  var slot = er.t === 'pre' ? 'לפני הפתיחה'
    : er.t === 'post' ? 'אחרי הנעילה' : '';
  var soon = days >= 0 && days <= 7;
  return '<div class="earn' + (soon ? ' soon' : '') + '">' +
    '<span class="earn-k">דוח הבא</span>' +
    '<span class="earn-v">' +
      d.toLocaleDateString('he-IL', { day: 'numeric', month: 'short' }) +
      (when ? ' · ' + when : '') + '</span>' +
    (slot || er.eps
      ? '<span class="earn-m">' + slot +
        (slot && er.eps ? ' · ' : '') +
        (er.eps ? 'צפי ' + esc(er.eps) : '') + '</span>'
      : '') +
    '</div>';
}



function renderLevels(t, price) {
  if (!t.hi52 || price == null) return '';
  var rows = [];
  var add = function (label, val, kind) {
    if (val == null) return;
    rows.push({ l: label, v: val, k: kind });
  };
  add('שיא 52 שבועות', t.hi52, 'res');
  add('ממוצע 200 יום', t.ma200, null);
  add('ממוצע 150 יום', t.ma150, null);
  add('ממוצע 50 יום', t.ma50, null);
  add('שפל 52 שבועות', t.lo52, 'sup');

  rows.forEach(function (r) {
    if (r.k === null) r.k = r.v > price ? 'res' : 'sup';
  });
  rows.push({ l: 'מחיר נוכחי', v: price, k: 'cur' });
  rows.sort(function (a, b) { return b.v - a.v; });

  return '<div class="card">' +
    '<div class="card-h"><span>רמות מפתח</span></div>' +
    '<div class="levels">' + rows.map(function (r) {
      var d = ((r.v - price) / price) * 100;
      return '<div class="lvl ' + r.k + '">' +
        '<span class="lb">' + r.l + '</span>' +
        '<span><span class="pr">' + money(r.v) + '</span>' +
        (r.k === 'cur' ? '' : ' <span class="dt">' + pct(d, 1) + '</span>') +
        '</span></div>';
    }).join('') + '</div></div>';
}


function bandPct(v, lo, hi) {
  if (v == null) return null;
  var x = (v - lo) / (hi - lo);
  return Math.round(Math.max(0, Math.min(1, x)) * 100);
}

function metricRow(label, v, unit, lo, hi, dec) {
  var s = bandPct(v, lo, hi);
  var txt = v == null ? '—' :
    (unit === '%' ? num(v, dec) + '%' : num(v, dec) + (unit === 'x' ? '' : ''));
  return '<div class="mrow">' +
    '<span class="lb">' + label + '</span>' +
    '<span class="vl">' + txt + '</span>' +
    '<span class="mini"><i data-w="' + (s == null ? 0 : s) +
      '" style="width:0;background:' + bandColor(s) + '"></i></span></div>';
}




function renderAlertBox(sym, price) {
  if (price == null) return '';
  var mk = function (p) {
    return '<button class="chip" onclick="quickAlert(\'' + sym + '\',' +
      p.toFixed(2) + ')">' + money(p) + '</button>';
  };
  return '<div class="card">' +
    '<div class="card-h"><span>התראת מחיר</span></div>' +
    '<div class="chips">' +
      mk(price * 0.9) + mk(price * 0.95) + mk(price * 1.05) + mk(price * 1.1) +
    '</div>' +
    '<div class="score-note" style="margin-top:9px">בחר מחיר יעד, או הגדר ' +
      'מחיר מדויק בלשונית ההתראות.</div></div>';
}

function quickAlert(sym, price) {
  var live = LIVE.q && LIVE.q.price;
  var dir = (live && price > live) ? 'above' : 'below';
  saveAlert(sym, price, dir);
  haptic(12);
  // 'alerts' is not a page - the alert list lives on the watch tab. Sending
  // the old name here removed .on from every page and left a blank screen.
  closeSheet();
  goTab('watch');
}

/* ---------------------------------------------------------------- alerts */
function saveAlert(sym, price, dir, lvl) {
  var list = store.get(LS.alerts, []);
  var a = { s: sym, p: price, d: dir, t: Date.now() };
  if (lvl) a.lvl = lvl;
  list.push(a);
  store.set(LS.alerts, list);
  renderAlerts();
  checkAlerts(true);
  queueSync();
}

/* An alert is identified by what it is - symbol, direction, level - rather
   than by where it sits in the array. Deleting by index was wrong: pullAlerts
   can replace the whole list from GitHub between a render and a tap, and the
   index then points at somebody else's alert. Exact duplicates are rejected
   below, so the triple is unique. */
/* Levels an alert can follow instead of a fixed price. Same names and same
   fields as scripts/check_alerts.py, which resolves them against the nightly
   snapshot on every run - the phone only stores which level was chosen. */
var ALERT_LEVELS = {
  hi52: 'שיא 52 שבועות', lo52: 'שפל 52 שבועות',
  ma50: 'ממוצע 50', ma150: 'ממוצע 150', ma200: 'ממוצע 200'
};

/* The level's price right now, for display and for the client-side check.
   null when this symbol has no levels in the snapshot. */
function levelPrice(sym, lvl) {
  var row = SNAP_BY_SYM[sym];
  var v = row && row.t ? row.t[lvl] : null;
  return (typeof v === 'number') ? v : null;
}

/* What an alert actually fires at. A level alert's own p is only the last
   value the phone saw; the snapshot is the source. */
function alertPrice(a) {
  if (!a.lvl) return a.p;
  var v = levelPrice(a.s, a.lvl);
  return v == null ? a.p : v;
}

/* Keyed on the level rather than the price, so an alert does not look like a
   different alert every night when its level moves. */
function alertKey(a) { return a.s + '|' + a.d + '|' + (a.lvl || a.p); }

/* A level far enough from the price to look like a typo asks once, inline.
   Cleared as soon as anything about the alert changes. */
var PENDING_FAR = null;

/* Messages about the alert form belong under the form, not in the card's
   header counter where they used to go - that is a different part of the
   screen and the next render wiped them. */
function alertNote(msg, kind) {
  var el = $('#a-note');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'fld-err' + (kind === 'warn' ? ' warn' : '');
}

/* A level needs no price typed in, and a typed price is meaningless once one
   is chosen. */
function onAlertLevel() {
  var lvl = $('#a-lvl').value;
  var px = $('#a-price');
  px.style.display = lvl ? 'none' : '';
  if (lvl) px.value = '';
}

function addAlert(btn) {
  if (busy(btn)) return;
  var sym = ($('#a-sym').value || '').trim().toUpperCase();
  var dir = $('#a-dir').value;
  var lvl = $('#a-lvl').value;
  if (!sym) { alertNote('צריך סימבול'); return; }

  var price;
  if (lvl) {
    price = levelPrice(sym, lvl);
    if (price == null) {
      alertNote('אין ' + ALERT_LEVELS[lvl] + ' ל־' + sym +
        ' — הוסף אותה למעקב והרמות יגיעו בסריקה הבאה');
      return;
    }
    // Only one alert per level per direction: two would be the same alert.
    var same = store.get(LS.alerts, []).some(function (a) {
      return a.s === sym && a.d === dir && a.lvl === lvl;
    });
    if (same) { alertNote('ההתראה הזו כבר קיימת'); return; }
    saveAlert(sym, price, dir, lvl);
    alertNote('');
    $('#a-sym').value = '';
    $('#a-lvl').value = '';
    onAlertLevel();
    return;
  }

  price = parseFloat($('#a-price').value);
  if (!price || isNaN(price) || price <= 0) {
    alertNote('צריך מחיר');
    return;
  }

  /* Within half a percent is the same level twice, not two levels. The exact
     match this used to test for let "FANG above 215" and "FANG above 215.5"
     both through, and they fire within seconds of each other. */
  var near = null;
  store.get(LS.alerts, []).forEach(function (a) {
    if (a.lvl) return;                 // a moving level is not a fixed level
    if (a.s === sym && a.d === dir && Math.abs(a.p - price) <= price * 0.005) {
      near = a;
    }
  });
  if (near) {
    alertNote('כבר יש התראה על ' + money(near.p) + ' — קרוב מדי');
    return;
  }

  /* A level the price would have to triple or third to reach is almost always
     a typo - an extra digit - and it would sit in the list forever without
     ever firing. Confirmable rather than blocked, because a long-term target
     is a legitimate thing to want. */
  var now = ALERT_PRICES[sym];
  if (now == null) {
    var snap = SNAP_BY_SYM[sym];
    if (snap && snap.t) now = snap.t.price;
  }
  var far = now != null &&
    ((dir === 'above' && price > now * 3) || (dir === 'below' && price < now / 3));
  /* Asked on the page rather than in a browser dialog, and only once: the
     second tap on the same symbol, direction and price goes through. */
  var token = sym + '|' + dir + '|' + price;
  if (far && PENDING_FAR !== token) {
    PENDING_FAR = token;
    alertNote(sym + ' נסחרת סביב ' + money(now) + '. לחץ שוב על ' +
              '"הוסף התראה" כדי להגדיר אותה על ' + money(price) + '.', 'warn');
    return;
  }
  PENDING_FAR = null;

  saveAlert(sym, price, dir);
  alertNote('');
  $('#a-sym').value = '';
  $('#a-price').value = '';
}

function removeAlert(key) {
  store.set(LS.alerts, store.get(LS.alerts, []).filter(function (a) {
    return alertKey(a) !== key;
  }));
  renderAlerts();
  queueSync();
}

/* Last known price per alerted symbol. Seeded from the snapshot so a row
   shows something immediately, then refreshed live. */
var ALERT_PRICES = {};
/* When each of those was fetched. Without this a price was fetched once and
   then never again - every later check saw a cached value and skipped - so an
   open trade's price, R and rail froze at whatever loaded first. */
var PRICE_AT = {};
var PRICE_TTL = 60000;

function seedAlertPrices(list) {
  list.forEach(function (a) {
    if (ALERT_PRICES[a.s] != null) return;
    var snap = SNAP_BY_SYM[a.s];
    if (snap && snap.t && snap.t.price != null) ALERT_PRICES[a.s] = snap.t.price;
  });
}

function renderAlerts() {
  var list = store.get(LS.alerts, []);
  seedAlertPrices(list);
  var box = $('#alertsList');
  if (!list.length) {
    box.innerHTML = '<div class="msg">אין התראות עדיין.</div>';
    $('#alertCount').textContent = '';
    applyFold('alerts', false);
    return;
  }
  box.innerHTML = list.map(function (a) {
    var now = ALERT_PRICES[a.s];
    var at = alertPrice(a);
    var hit = now != null && at != null &&
      ((a.d === 'above' && now >= at) || (a.d === 'below' && now <= at));
    /* An alert belonging to a trade is that trade's stop or target. Deleting
       it here used to remove the protection silently and nothing put it back,
       so it is shown as owned and is removed by closing the trade instead. */
    var owned = !!a.tid;
    var kind = a.kind === 'stop' ? 'סטופ' : a.kind === 'target' ? 'יעד' : '';
    return '<div class="alert ' + (hit ? 'on' : '') + '">' +
      '<div class="a-main">' +
        '<div class="a-top">' +
          '<span class="sym">' + esc(a.s) + '</span>' +
          (owned ? '<span class="badge own">' + kind + ' סווינג</span>' : '') +
          (hit ? '<span class="badge">הופעלה</span>' : '') +
          '<span class="pr">' + (now == null ? '…' : money(now)) + '</span>' +
        '</div>' +
        '<div class="cond">' +
          (a.lvl
            ? (a.d === 'above' ? 'מעל ' : 'מתחת ל־') +
              esc(ALERT_LEVELS[a.lvl]) + ' · ' + money(at)
            : (a.d === 'above' ? 'מעל ' : 'מתחת ל־') + money(at)) +
        '</div>' +
      '</div>' +
      (owned
        ? '<button class="x" onclick="goTab(\'trades\')" ' +
          'aria-label="לסווינגים">›</button>'
        : '<button class="x" onclick="removeAlert(\'' + esc(alertKey(a)) +
          '\')" aria-label="מחק">✕</button>') +
      '</div>';
  }).join('');
  $('#alertCount').textContent = list.length + ' פעילות';
  applyFold('alerts', false);
}

/* Symbols worth a live price: everything alerted, plus every open trade even
   if its alerts were removed by hand. */
function watchedSymbols() {
  var syms = {};
  store.get(LS.alerts, []).forEach(function (a) { syms[a.s] = 1; });
  openTrades().forEach(function (t) { syms[t.s] = 1; });
  watchlist().forEach(function (s) { syms[s] = 1; });
  return Object.keys(syms);
}

function checkAlerts(force) {
  var syms = watchedSymbols();
  if (!syms.length) return;

  /* The runner prices every watched symbol into data/tickers.json, so the
     same same-origin file that feeds the home tiles feeds these too. This is
     the reliable path: no CORS, no third-party proxy that can be down. The
     Yahoo attempt below is only a chance at something fresher than the file's
     fifteen minutes, and it is fine for it to fail. */
  loadTickerFile(force).then(function () { freshenWatched(force); })
    .catch(function () { freshenWatched(force); });
}

/* Live prices for everything on a list, in one request when a worker is
   configured. The repo file has already painted something by now; this is
   what makes it current rather than up to fifteen minutes old. */
function freshenWatched(force) {
  var now = Date.now();
  var stale = watchedSymbols().filter(function (sym) {
    var fresh = PRICE_AT[sym] && (now - PRICE_AT[sym]) < PRICE_TTL;
    return force || ALERT_PRICES[sym] == null || !fresh;
  });
  if (!stale.length) return;

  // Something to look at while the request is out.
  stale.forEach(function (sym) {
    var snap = SNAP_BY_SYM[sym];
    if (snap && snap.t && snap.t.price != null && ALERT_PRICES[sym] == null) {
      ALERT_PRICES[sym] = snap.t.price;
    }
  });
  renderAlerts(); paintTrades();

  /* With nothing configured there is no second attempt. loadTickerFile has
     already painted these from data/tickers.json, which the runner refreshes
     every fifteen minutes with the same symbols - so the proxy chain that
     used to run here was re-fetching data the app already had, one symbol at
     a time, racing four proxies each. Measured on a 22-symbol list that was
     88 requests per refresh, through the proxies this project's own probes
     found unreliable. Configure Finnhub for live prices; the guide says so. */
  if (!hasQuoteSource()) return;

  quoteMany(stale).then(function (all) {
    var got = false;
    stale.forEach(function (sym) {
      var q = toQuote(all[sym]);
      if (!q) return;
      ALERT_PRICES[sym] = q.price;
      PRICE_AT[sym] = Date.now();
      got = true;
    });
    if (got) { renderAlerts(); paintTrades(); renderWatchlist(); }
  });
}

/* Keeps the open trades moving while the app is on screen. Paused when it is
   not, so a backgrounded tab is not quietly burning requests. */
function startPricePolling() {
  setInterval(function () {
    if (document.hidden) return;
    if (watchedSymbols().length) checkAlerts(false);
    paintMarketState();
  }, PRICE_TTL);

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    /* The case that matters most on iOS: a PWA put down before the open and
       picked up after it. The interval above does not run while the app is
       suspended, so without this it would show whatever it had at the moment
       it went to sleep. */
    checkAlerts(false);
    paintMarketState();
  });
}

/* The freshest of the watched prices, for the "updated HH:MM" stamp. */
function lastPriceAt() {
  var best = 0;
  watchedSymbols().forEach(function (s) {
    if (PRICE_AT[s] && PRICE_AT[s] > best) best = PRICE_AT[s];
  });
  return best || null;
}

/* ================================================================ trades ==
 * A setup you are actually in, rather than a stock you are looking at.
 *
 * The numbers are kept in R - one R is the distance from entry to stop, the
 * money at risk per share. "+1.8R" compares across trades of different sizes
 * and different stocks; "+$340" does not say whether that was a good trade.
 */
var TRADE_ATR_STOP = 2;    // stop this many ATR from entry
var TRADE_RR = 2;          // and a target this many R away

function trades() { return store.get(LS.trades, []); }
function setTrades(v) { store.set(LS.trades, v); }
function openTrades() {
  return trades().filter(function (t) { return t.status !== 'closed'; });
}

function riskCfg() {
  return store.get(LS.risk, { acct: null, pct: 1 });
}

function saveRisk() {
  var a = parseFloat(($('#r-acct') || {}).value);
  var p = parseFloat(($('#r-pct') || {}).value);
  store.set(LS.risk, {
    acct: isNaN(a) ? null : a,
    pct: isNaN(p) ? null : p
  });
  paintRiskNote();
}

function paintRiskNote() {
  var c = riskCfg();
  var el = $('#riskNote');
  if (!el) return;
  el.textContent = (c.acct && c.pct)
    ? 'סיכון לעסקה ' + money(c.acct * c.pct / 100)
    : '';
}

/* The suggestion, from the ATR in the nightly snapshot. A stop closer than
   one ATR sits inside a normal day's range, so it gets hit by noise rather
   than by the setup failing. */
function suggestLevels(sym, entry) {
  var row = SNAP_BY_SYM[sym];
  var atr = row && row.t && row.t.atr;
  if (!atr || !entry) return null;
  var stop = entry - TRADE_ATR_STOP * atr;
  if (stop <= 0) return null;
  return {
    atr: atr,
    stop: stop,
    target: entry + TRADE_RR * (entry - stop)
  };
}

function touchField(el) { el.dataset.touched = '1'; }

/* Tags already used, offered as completions so the same setup keeps the same
   name - the journal's per-setup breakdown is only as good as that. */
function paintTagList() {
  var el = $('#setupTags');
  if (!el) return;
  var seen = {};
  trades().forEach(function (t) { if (t.tag) seen[t.tag] = 1; });
  el.innerHTML = Object.keys(seen).sort().map(function (t) {
    return '<option value="' + esc(t) + '">';
  }).join('');
}

function resetTradeForm() {
  ['t-sym', 't-entry', 't-stop', 't-target', 't-qty', 't-tag', 't-note']
    .forEach(function (id) {
      var el = $('#' + id);
      if (el) { el.value = ''; delete el.dataset.touched; }
    });
  $('#t-guard').innerHTML = '';
  $('#tSugNote').textContent = '';
}

/* Fills the stop and target once the symbol and entry are known, but never
   overwrites a value the user typed. */
function onTradeInput() {
  var sym = ($('#t-sym').value || '').trim().toUpperCase();
  var entry = parseFloat($('#t-entry').value);
  var note = $('#tSugNote');

  if (!sym || isNaN(entry) || entry <= 0) {
    note.textContent = '';
    $('#t-guard').innerHTML = '';
    return;
  }
  var s = suggestLevels(sym, entry);
  if (!s) {
    note.textContent = SNAP_BY_SYM[sym] ? 'אין ATR' : 'אין רמות לסימבול';
  } else {
    note.textContent = 'ATR ' + money(s.atr);
    var st = $('#t-stop'), tg = $('#t-target');
    if (!st.dataset.touched) st.value = s.stop.toFixed(2);
    if (!tg.dataset.touched) tg.value = s.target.toFixed(2);
  }
  paintGuard();
}

function suggestSize() {
  var c = riskCfg();
  var entry = parseFloat($('#t-entry').value);
  var stop = parseFloat($('#t-stop').value);
  var note = $('#tSugNote');
  if (!c.acct || !c.pct) { note.textContent = 'מלא גודל תיק וסיכון'; return; }
  if (isNaN(entry) || isNaN(stop) || entry <= stop) {
    note.textContent = 'צריך כניסה וסטופ תקינים';
    return;
  }
  var perShare = entry - stop;
  var qty = Math.floor((c.acct * c.pct / 100) / perShare);
  $('#t-qty').value = qty > 0 ? qty : '';
  note.textContent = qty > 0
    ? qty + ' מניות · סיכון ' + money(qty * perShare)
    : 'הסיכון למניה גדול מהתקציב';
}

/* Everything worth being told before committing, from data already held. */
function tradeGuard(sym, entry, stop, target) {
  var out = [];
  var row = SNAP_BY_SYM[sym];
  if (isNaN(entry) || isNaN(stop) || entry <= 0) return out;

  if (stop >= entry) {
    out.push(['bad', 'הסטופ מעל הכניסה — לונג צריך סטופ נמוך יותר']);
    return out;
  }
  var risk = entry - stop;

  if (!isNaN(target)) {
    if (target <= entry) {
      out.push(['bad', 'היעד מתחת לכניסה']);
    } else {
      var rr = (target - entry) / risk;
      if (rr < 1.5) {
        out.push(['bad', 'יחס סיכוי/סיכון ' + num(rr, 1) +
          ':1 — נמוך מדי כדי להצדיק את הסווינג']);
      } else if (rr < 2) {
        out.push(['warn', 'יחס סיכוי/סיכון ' + num(rr, 1) + ':1 — גבולי']);
      }
    }
  }

  if (!row) {
    out.push(['warn', sym + ' — אין רמות שמורות, אז אין בדיקות טכניות']);
    return out;
  }
  var t = row.t || {};

  if (t.atr) {
    var inAtr = risk / t.atr;
    if (inAtr < 1) {
      out.push(['bad', 'הסטופ במרחק ' + num(inAtr, 1) +
        ' ATR — צר מתנועה יומית רגילה, ייצא מרעש']);
    } else if (inAtr > 4) {
      out.push(['warn', 'הסטופ במרחק ' + num(inAtr, 1) +
        ' ATR — רחב, הפוזיציה תצא קטנה']);
    }
  }

  // The classic way a technical swing gets gapped through its stop.
  if (row.er && row.er.d) {
    var d = new Date(row.er.d + 'T12:00:00');
    var mid = new Date(); mid.setHours(0, 0, 0, 0);
    var days = Math.floor((d - mid) / 86400000);
    if (days >= 0 && days <= 10) {
      out.push([days <= 4 ? 'bad' : 'warn', 'דוח בעוד ' + days +
        ' ימים — גאפ יכול לדלג מעל הסטופ']);
    }
  }

  if (t.rsi != null && t.rsi > 75) {
    out.push(['warn', 'RSI ' + num(t.rsi, 0) + ' — קנוי־יתר']);
  }
  if (t.vma50 != null && t.vma50 < 0) {
    out.push(['warn', 'המחיר מתחת לממוצע 50 — כניסה נגד המגמה הקצרה']);
  }
  if (t.vma200 != null && t.vma200 < 0) {
    out.push(['warn', 'המחיר מתחת לממוצע 200 — מגמה ארוכת טווח יורדת']);
  }
  return out;
}

function guardHtml(list) {
  if (!list.length) return '';
  return '<div class="guard">' + list.map(function (g) {
    return '<div class="g-row ' + g[0] + '"><span class="g-i">' +
      (g[0] === 'bad' ? '!' : 'i') + '</span><span>' + esc(g[1]) +
      '</span></div>';
  }).join('') + '</div>';
}

function paintGuard() {
  var sym = ($('#t-sym').value || '').trim().toUpperCase();
  var g = tradeGuard(sym, parseFloat($('#t-entry').value),
                     parseFloat($('#t-stop').value),
                     parseFloat($('#t-target').value));
  $('#t-guard').innerHTML = guardHtml(g);
}

function addTrade(btn) {
  if (busy(btn)) return;
  var sym = ($('#t-sym').value || '').trim().toUpperCase();
  var entry = parseFloat($('#t-entry').value);
  var stop = parseFloat($('#t-stop').value);
  var target = parseFloat($('#t-target').value);
  var qty = parseFloat($('#t-qty').value);
  var note = $('#tSugNote');

  if (!sym || isNaN(entry) || isNaN(stop)) {
    note.textContent = 'צריך סימבול, כניסה וסטופ';
    return;
  }
  if (stop >= entry) { note.textContent = 'הסטופ חייב להיות מתחת לכניסה'; return; }

  var list = trades();
  list.unshift({
    id: Date.now(),
    s: sym,
    entry: entry,
    stop: stop,
    target: isNaN(target) ? null : target,
    qty: isNaN(qty) ? null : qty,
    opened: new Date().toISOString().slice(0, 10),
    status: 'open',
    tag: ($('#t-tag').value || '').trim(),
    note: ($('#t-note').value || '').trim(),
    // High-water mark, for the trailing stop. Seeded at entry so a trade that
    // never goes green cannot suggest a trail above where it started.
    hi: entry
  });
  setTrades(list);
  syncTradeAlerts();
  resetTradeForm();
  renderTrades();
  haptic(12);
}

/* Every open trade keeps a stop alert and a target alert, so the levels reach
   the phone through the checker that already runs. Rebuilt wholesale rather
   than patched, so closing a trade cannot leave its alerts behind. */
function syncTradeAlerts() {
  var manual = store.get(LS.alerts, []).filter(function (a) { return !a.tid; });
  var made = [];
  openTrades().forEach(function (t) {
    made.push({ s: t.s, d: 'below', p: t.stop, t: t.id, tid: t.id, kind: 'stop' });
    if (t.target) {
      made.push({ s: t.s, d: 'above', p: t.target, t: t.id, tid: t.id, kind: 'target' });
    }
  });
  store.set(LS.alerts, manual.concat(made));
  renderAlerts();
  queueSync();
}

/* Closing and scaling out, inline on the card.
 *
 * Both used to be a run of prompt() boxes: one for the quantity, one for the
 * price. On a phone those are the browser's own dialogs - they cover the
 * card you are reading the numbers off, they cannot be corrected once
 * dismissed, and a mistyped exit price is silently accepted. The card opens
 * a small form instead, next to the levels it is about, with the live price
 * already filled in. Same shape as the edit mode that was already here. */
var PANEL = null;       // { id: tradeId, kind: 'close' | 'sell' }

function closeTrade(id) { PANEL = { id: id, kind: 'close' }; paintTrades(); }
function sellPart(id) { PANEL = { id: id, kind: 'sell' }; paintTrades(); }
function cancelPanel() { PANEL = null; paintTrades(); }

/* The symbol sheet shows the same card, but it is a third copy of it and may
   not render a form - two copies of one id in the document is how a field
   gets read from the panel nobody is looking at. So acting from the sheet
   takes you to the swings tab, where the live card opens the panel. */
function sheetAct(kind, id) {
  closeSheet();
  goTab('trades');
  if (kind === 'sell') sellPart(id); else closeTrade(id);
}

function panelHtml(t) {
  var live = tradePrice(t);
  var px = live == null ? '' : live.toFixed(2);
  var left = openQty(t);

  if (PANEL.kind === 'sell') {
    if (!t.qty) {
      return '<div class="panel">' +
        '<div class="g-row bad"><span class="g-i">!</span><span>' +
        'כדי למכור חלק צריך שתהיה כמות מניות בסווינג. ערוך אותו והוסף כמות.' +
        '</span></div>' +
        '<button class="btn ghost" onclick="cancelPanel()">סגור</button></div>';
    }
    var half = Math.floor(left / 2) || left;
    return '<div class="panel">' +
      '<div class="panel-t">מכירה חלקית · ' + left + ' מניות פתוחות</div>' +
      '<div class="frow">' +
        '<label class="fld"><span>כמות למכירה</span>' +
          '<input id="p-qty" inputmode="numeric" value="' + half +
          '" onblur="validatePanel(' + t.id + ')"></label>' +
        '<label class="fld"><span>מחיר מכירה</span>' +
          '<input id="p-px" inputmode="decimal" value="' + px +
          '" onblur="validatePanel(' + t.id + ')"></label>' +
      '</div>' +
      '<div class="fld-err" id="p-err"></div>' +
      '<div class="frow">' +
        '<button class="btn" id="p-go" onclick="confirmSell(' + t.id +
          ')">מכור</button>' +
        '<button class="btn ghost" style="max-width:96px" ' +
          'onclick="cancelPanel()">בטל</button>' +
      '</div></div>';
  }

  return '<div class="panel">' +
    '<div class="panel-t">סגירת הסווינג' +
      (left ? ' · ' + left + ' מניות' : '') + '</div>' +
    '<div class="frow">' +
      '<label class="fld"><span>מחיר יציאה</span>' +
        '<input id="p-px" inputmode="decimal" value="' + px +
        '" onblur="validatePanel(' + t.id + ')"></label>' +
    '</div>' +
    '<div class="fld-err" id="p-err"></div>' +
    '<div class="frow">' +
      '<button class="btn" id="p-go" onclick="confirmClose(' + t.id +
        ')">סגור סווינג</button>' +
      '<button class="btn ghost" style="max-width:96px" ' +
        'onclick="cancelPanel()">בטל</button>' +
    '</div></div>';
}

function findTrade(id) {
  var list = trades();
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

/* Checked when a field is left rather than only on submit, so the problem is
   named while the finger is still near the field that caused it. */
function validatePanel(id) {
  var t = findTrade(id);
  var err = $('#p-err');
  var go = $('#p-go');
  if (!t || !err) return true;
  var msg = '';
  var px = parseFloat(($('#p-px') || {}).value);
  if (isNaN(px) || px <= 0) msg = 'צריך מחיר גדול מאפס';
  if (!msg && PANEL && PANEL.kind === 'sell') {
    var left = openQty(t);
    var q = parseFloat(($('#p-qty') || {}).value);
    if (isNaN(q) || q <= 0) msg = 'צריך כמות גדולה מאפס';
    else if (q > left) msg = 'יש רק ' + left + ' מניות פתוחות';
  }
  err.textContent = msg;
  if (go) go.disabled = !!msg;
  return !msg;
}

function confirmClose(id) {
  if (!validatePanel(id)) return;
  var go = $('#p-go');
  if (go) { if (go.dataset.busy) return; go.dataset.busy = '1'; go.disabled = true; }
  var list = trades();
  var t = null;
  for (var i = 0; i < list.length; i++) if (list[i].id === id) t = list[i];
  if (!t) return;
  t.status = 'closed';
  t.exit = parseFloat($('#p-px').value);
  t.closed = new Date().toISOString().slice(0, 10);
  setTrades(list);
  PANEL = null;
  syncTradeAlerts();
  renderTrades();
  haptic(12);
}

function confirmSell(id) {
  if (!validatePanel(id)) return;
  var go = $('#p-go');
  if (go) { if (go.dataset.busy) return; go.dataset.busy = '1'; go.disabled = true; }
  var list = trades();
  var t = null;
  for (var i = 0; i < list.length; i++) if (list[i].id === id) t = list[i];
  if (!t) return;
  var qty = parseFloat($('#p-qty').value);
  var price = parseFloat($('#p-px').value);
  var left = openQty(t);
  if (qty > left) qty = left;

  t.exits = (t.exits || []).concat([{
    qty: qty, price: price, date: new Date().toISOString().slice(0, 10)
  }]);
  // Selling the last share is a close, not a partial - otherwise the swing
  // would sit open with nothing in it.
  if (openQty(t) <= 0) {
    t.status = 'closed';
    t.exit = price;
    t.closed = new Date().toISOString().slice(0, 10);
  }
  setTrades(list);
  PANEL = null;
  syncTradeAlerts();
  renderTrades();
  haptic(12);
}

/* Selling part of a position: take something off at a target and let the rest
   run, which is the whole reason a target and a trailing stop coexist. */

function deleteTrade(id) {
  setTrades(trades().filter(function (t) { return t.id !== id; }));
  syncTradeAlerts();
  renderTrades();
}

/* ------------------------------------------------- stop management ----- */
var TRAIL_ATR = 3;   // chandelier distance below the high since entry

/* Tracks the highest price seen while a trade has been open. The app only
   sees prices while it is running, so this is "the highest this app has
   observed", not the true session high - which is why the trail is offered as
   a suggestion to accept rather than applied on its own. */
function trackHighs() {
  var list = trades();
  var moved = false;
  list.forEach(function (t) {
    if (t.status === 'closed') return;
    var p = ALERT_PRICES[t.s];
    if (p == null) return;
    var hi = t.hi != null ? t.hi : t.entry;
    if (p > hi) { t.hi = p; moved = true; }
  });
  if (moved) setTrades(list);
  return moved;
}

/* What the stop could become, given where price has been. Never loosens a
   stop: a suggestion only appears when it would sit higher than the current
   one, because moving a stop down turns a defined risk into an open one. */
function stopMoves(t) {
  var out = [];
  if (t.status === 'closed') return out;
  var price = tradePrice(t);
  var r = tradeR(t, price);

  // Breakeven once the trade has paid for its own risk.
  if (r != null && r >= 1 && t.stop < t.entry) {
    out.push({ k: 'be', to: t.entry, label: 'העבר לאיזון' });
  }

  var row = SNAP_BY_SYM[t.s];
  var atr = row && row.t && row.t.atr;
  var hi = t.hi != null ? t.hi : t.entry;
  if (atr) {
    var trail = hi - TRAIL_ATR * atr;
    // Only worth offering if it is both above the current stop and not above
    // the price itself, which would stop the trade out on the spot.
    if (trail > t.stop && (price == null || trail < price)) {
      out.push({ k: 'trail', to: trail,
                 label: 'סטופ נגרר ' + money(trail) });
    }
  }
  return out;
}

function applyStop(id, to) {
  var list = trades();
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) {
      if (to <= list[i].stop) return;    // never loosen
      list[i].stop = Math.round(to * 100) / 100;
    }
  }
  setTrades(list);
  syncTradeAlerts();
  renderTrades();
  haptic(12);
}

/* ------------------------------------------------------- open exposure -- */
/* What would be lost if every open stop were hit from here. A trade whose
   stop has been raised past its entry contributes nothing - it is protected -
   so it is counted separately rather than as negative risk. */
function openRisk() {
  var money_ = 0, rSum = 0, protectedCount = 0, sized = 0;
  openTrades().forEach(function (t) {
    var price = tradePrice(t);
    var risk = t.entry - t.stop;
    if (t.stop >= t.entry) protectedCount++;
    if (price == null || !t.qty) return;
    sized++;
    var perShare = Math.max(0, price - t.stop);
    money_ += perShare * t.qty;
    if (risk > 0) rSum += perShare / risk;
  });
  return { money: money_, r: rSum, protected: protectedCount, sized: sized };
}

/* What a closed trade actually made or lost. Per share when no size was
   recorded, which is still an answer. */
/* Scaling out.
 *
 * t.qty stays the size the position was opened at, so the entry, the risk and
 * every R figure keep meaning what they meant on day one. What was sold along
 * the way lives in t.exits, and the remainder is derived. Storing the
 * remaining quantity instead would quietly rewrite the trade's own history
 * every time a piece was sold. */
function soldQty(t) {
  return (t.exits || []).reduce(function (a, e) { return a + e.qty; }, 0);
}

function realisedMoney(t) {
  return (t.exits || []).reduce(function (a, e) {
    return a + (e.price - t.entry) * e.qty;
  }, 0);
}

/* Shares still in the market. null when the trade carries no quantity at all,
   where everything is quoted per share and there is nothing to divide. */
function openQty(t) {
  if (!t.qty) return null;
  return Math.max(0, t.qty - soldQty(t));
}

function tradeResult(t) {
  var got = realisedMoney(t);
  if (t.exit == null) return (t.exits && t.exits.length) ? got : null;
  // The closing price applies only to whatever was left.
  var remain = t.qty ? Math.max(0, t.qty - soldQty(t)) : 1;
  return got + (t.exit - t.entry) * remain;
}

function tradeR(t, price) {
  var risk = Math.abs(t.entry - t.stop);
  if (!risk || price == null) return null;
  var dir = t.entry > t.stop ? 1 : -1;
  return dir * (price - t.entry) / risk;
}

/* R for a finished trade, measured on the money actually made rather than on
   the last price alone - otherwise a position sold half at the target and
   half at breakeven would be filed under whichever half happened to close it.
   Identical to (exit-entry)/risk when nothing was scaled out. */
function closedR(t) {
  var risk = Math.abs(t.entry - t.stop);
  var got = tradeResult(t);
  if (!risk || got == null) return null;
  return got / (risk * (t.qty || 1));
}

function targetR(t) {
  var risk = Math.abs(t.entry - t.stop);
  if (!risk || t.target == null) return null;
  return (t.target - t.entry) / risk;
}

function mfeR(t) {
  var risk = Math.abs(t.entry - t.stop);
  if (!risk || t.hi == null) return null;
  return (t.hi - t.entry) / risk;
}

function holdDays(t) {
  if (!t.opened || !t.closed) return null;
  var a = new Date(t.opened), b = new Date(t.closed);
  return Math.round((b - a) / 86400000);
}

function exitEfficiency(t) {
  var tr = targetR(t), cr = closedR(t);
  if (tr == null || tr <= 0 || cr == null) return null;
  return cr / tr;
}

function tradeVerdict(t) {
  var cr = closedR(t), mr = mfeR(t), tr = targetR(t), eff = exitEfficiency(t);
  if (cr == null) return null;
  if (cr <= -0.9) {
    if (mr != null && mr >= 1)
      return { icon: '🔴', text: 'נעצרת בסטופ אחרי שהסווינג הגיע ל-' +
        num(mr, 1) + 'R — סטופ הדוק מדי?' };
    return { icon: '🔴', text: 'הפסד מלא — הסטופ עבד' };
  }
  if (cr < 0) {
    return { icon: '🟡', text: 'הפסד חלקי (' + num(cr, 1) + 'R) — יציאה ידנית לפני הסטופ' };
  }
  if (eff != null && eff < 0.35)
    return { icon: '🟡', text: 'יצאת ב-' + Math.round(eff * 100) + '% מהדרך ליעד — מוקדם מדי?' };
  if (mr != null && tr != null && mr >= tr * 0.9 && cr < tr * 0.5)
    return { icon: '🟡', text: 'הסווינג הגיע ליעד (' + num(mr, 1) + 'R) אבל יצאת ב-' + num(cr, 1) + 'R' };
  if (eff != null && eff >= 0.75)
    return { icon: '🟢', text: 'יציאה טובה — ניצלת ' + Math.round(eff * 100) + '% מהיעד' };
  return { icon: '🟢', text: 'רווח +' + num(cr, 1) + 'R' };
}

/* Finnhub daily candles. Returns {h:[],l:[],c:[],t:[]} or null. */
function finnhubCandles(sym, fromUnix, toUnix) {
  var src = quoteSource();
  if (src.kind !== 'finnhub') return Promise.resolve(null);
  var url = 'https://finnhub.io/api/v1/stock/candle?symbol=' +
    encodeURIComponent(sym) + '&resolution=D&from=' + fromUnix +
    '&to=' + toUnix + '&token=' + encodeURIComponent(src.key);
  return getJson(url, 12000)
    .then(function (d) {
      console.log('finnhub candles', sym, d);
      return (d && d.s === 'ok' && d.h && d.h.length) ? d : null;
    })
    .catch(function (e) { console.warn('finnhub candles error', sym, e); return null; });
}

function tradePrice(t) {
  var price = ALERT_PRICES[t.s];
  if (price == null) {
    var snap = SNAP_BY_SYM[t.s];
    if (snap && snap.t) price = snap.t.price;
  }
  return price;
}

/* The three numbers a trade is actually asking about, all measured the same
   way: what this trade will have made or lost when it is over. Quoting the
   live one from entry and the other two from the current price would have
   made them look unrelated. Without a size they are per share, which is still
   an answer rather than a dash. */
function tradeMoney(t) {
  var price = tradePrice(t);
  // Only what is still open can still gain or lose; what was already sold is
  // banked and reported separately.
  var per = t.qty ? openQty(t) : 1;
  return {
    perShare: !t.qty,
    open: t.qty ? openQty(t) : null,
    sold: soldQty(t),
    realised: realisedMoney(t),
    now: price == null ? null : (price - t.entry) * per,
    ifStopped: (t.stop - t.entry) * per,
    ifTarget: t.target == null ? null : (t.target - t.entry) * per
  };
}

/* One card, rendered on the home screen and on the swings tab.
 *
 * `live` is true only for the copy on the tab currently showing. Both copies
 * exist in the DOM at once, so a card that renders a form - the edit fields,
 * or the close/scale-out panel - would put its ids in the document twice,
 * and querySelector would read the hidden copy. That was already true of the
 * edit mode; the panel would have joined it. Only the visible copy renders a
 * form, so every id in one is unique. */
function tradeCardHtml(t, live) {
  var price = tradePrice(t);
  var risk = Math.abs(t.entry - t.stop);
  var m = tradeMoney(t);
  var pl = m.now;

  // Position on the stop..target rail, in physical left-to-right space.
  var lo = Math.min(t.stop, t.entry), hi = t.target || (t.entry + risk * TRADE_RR);
  var pos = price == null ? null
    : Math.max(0, Math.min(100, ((price - lo) / (hi - lo)) * 100));
  var entryPos = Math.max(0, Math.min(100, ((t.entry - lo) / (hi - lo)) * 100));

  var toStop = price != null ? ((t.stop - price) / price) * 100 : null;
  var toTgt = (price != null && t.target)
    ? ((t.target - price) / price) * 100 : null;

  var bad = tradeGuard(t.s, t.entry, t.stop, t.target)
    .filter(function (x) { return x[0] === 'bad'; });

  if (live && EDITING === t.id) return tradeEditHtml(t);

  // A minus sign rather than a hyphen, so a loss reads as a number and not as
  // a stray dash next to the currency symbol.
  var dollars = function (v) {
    return v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + money(Math.abs(v));
  };

  var moves = stopMoves(t);
  var movesHtml = moves.length
    ? '<div class="tr-moves">' + moves.map(function (m) {
        return '<button class="chip ' + (m.k === 'be' ? 'be' : '') +
          '" onclick="applyStop(' + t.id + ',' + m.to + ')">' +
          esc(m.label) + '</button>';
      }).join('') + '</div>'
    : '';

  return '<div class="trade">' +
    '<div class="tr-top">' +
      '<button class="tr-sym" onclick="openSymbol(\'' + esc(t.s) + '\')">' +
        esc(t.s) + '</button>' +
      (t.tag ? '<span class="tr-tag">' + esc(t.tag) + '</span>' : '') +
      '<span class="tr-r ' + cls(pl) + '">' + dollars(pl) + '</span>' +
      '<button class="tr-x" onclick="editTrade(' + t.id +
        ')" aria-label="ערוך">✎</button>' +
    '</div>' +
    '<div class="tr-now">' +
      '<span class="pr">' + (price == null ? '…' : money(price)) + '</span>' +
      (m.perShare
        ? '<span class="pl" style="color:var(--muted)">סכומים למניה — ' +
          'הוסף כמות</span>' : '') +
    '</div>' +
    '<div class="rail">' +
      '<i class="rail-fill" style="width:' + (pos == null ? 0 : pos) + '%"></i>' +
      '<i class="rail-entry" style="left:' + entryPos + '%"></i>' +
      (pos == null ? '' : '<i class="rail-now" style="left:' + pos + '%"></i>') +
    '</div>' +
    '<div class="rail-lb">' +
      '<span>סטופ ' + money(t.stop) +
        (toStop != null ? ' · ' + num(toStop, 1) + '%' : '') + '</span>' +
      '<span>' + (t.target ? 'יעד ' + money(t.target) +
        (toTgt != null ? ' · +' + num(toTgt, 1) + '%' : '') : 'ללא יעד') +
      '</span>' +
    '</div>' +
    '<div class="mny">' +
      '<div class="mny-c"><span class="mk">כעת</span>' +
        '<span class="mv ' + cls(pl) + '">' + dollars(pl) + '</span></div>' +
      '<div class="mny-c"><span class="mk">אם ייעצר</span>' +
        '<span class="mv ' + cls(m.ifStopped) + '">' +
        dollars(m.ifStopped) + '</span></div>' +
      '<div class="mny-c"><span class="mk">אם יגיע ליעד</span>' +
        '<span class="mv ' + cls(m.ifTarget) + '">' +
        dollars(m.ifTarget) + '</span></div>' +
    '</div>' +
    (m.sold ? '<div class="tr-part">נמכרו ' + m.sold + ' מתוך ' + t.qty +
      ' · מומש <b class="' + cls(m.realised) + '">' + dollars(m.realised) +
      '</b></div>' : '') +
    '<div class="tr-meta">כניסה ' + money(t.entry) +
      (t.qty ? ' · ' + (m.sold ? m.open + ' מתוך ' + t.qty : t.qty) +
        ' מניות' : '') +
      ' · ' + esc(t.opened) +
      (t.stop >= t.entry ? ' · <b class="safe">מוגנת</b>' : '') + '</div>' +
    (t.note ? '<div class="tr-note">' + esc(t.note) + '</div>' : '') +
    movesHtml +
    (bad.length ? guardHtml(bad) : '') +
    (live && PANEL && PANEL.id === t.id
      ? panelHtml(t)
      : '<div class="frow" style="margin-top:9px">' +
          (t.qty ? '<button class="btn ghost" onclick="' +
            (live ? 'sellPart(' : 'sheetAct(\'sell\',') + t.id +
            ')">מכור חלק</button>' : '') +
          '<button class="btn ghost" onclick="' +
            (live ? 'closeTrade(' : 'sheetAct(\'close\',') + t.id +
            ')">סגור סווינג</button>' +
        '</div>') +
    '</div>';
}

/* Editing an open trade.
 *
 * Without this a stop could never be moved, only deleted along with the whole
 * trade - which made a trailing stop impossible and lost the trade's history
 * every time you wanted to adjust a level. */
var EDITING = null;

function editTrade(id) { EDITING = id; paintTrades(); }
function cancelEdit() { EDITING = null; paintTrades(); }

function tradeEditHtml(t) {
  var f = function (id, ph, val) {
    return '<input id="e-' + id + '" inputmode="decimal" placeholder="' + ph +
      '" value="' + (val == null ? '' : val) + '">';
  };
  return '<div class="trade editing">' +
    '<div class="tr-top">' +
      '<span class="tr-sym">' + esc(t.s) + '</span>' +
      '<span class="tr-r" style="color:var(--ink-2);font-size:.78rem">עריכה</span>' +
    '</div>' +
    '<div class="frow" style="margin-top:9px">' +
      f('stop', 'סטופ', t.stop) + f('target', 'יעד', t.target) +
    '</div>' +
    '<div class="frow">' +
      f('entry', 'כניסה', t.entry) + f('qty', 'כמות', t.qty) +
    '</div>' +
    '<div class="frow">' +
      '<input id="e-tag" placeholder="סוג סטאפ" value="' + esc(t.tag || '') + '">' +
    '</div>' +
    '<div class="frow">' +
      '<input id="e-note" placeholder="למה נכנסת" value="' + esc(t.note || '') + '">' +
    '</div>' +
    '<div class="score-note" id="e-err" style="margin-bottom:8px"></div>' +
    '<div class="frow">' +
      '<button class="btn" onclick="saveEdit(' + t.id + ')">שמור</button>' +
      '<button class="btn ghost" style="max-width:80px" onclick="cancelEdit()">בטל</button>' +
      '<button class="btn ghost" style="max-width:64px;color:var(--alert)" ' +
        'onclick="deleteTrade(' + t.id + ')">מחק</button>' +
    '</div>' +
    '</div>';
}

function saveEdit(id) {
  var stop = parseFloat($('#e-stop').value);
  var target = parseFloat($('#e-target').value);
  var entry = parseFloat($('#e-entry').value);
  var qty = parseFloat($('#e-qty').value);
  var err = $('#e-err');

  if (isNaN(entry) || isNaN(stop)) {
    err.textContent = 'צריך כניסה וסטופ'; err.style.color = 'var(--alert)';
    return;
  }
  /* A stop above the entry is the whole point of trailing one - it locks in
     profit - so the rule here is only that it must sit below where the trade
     would actually exit. Requiring it below entry, as creation does, made a
     protected trade impossible to trail any further. */
  var list = trades();
  var cur = null;
  for (var j = 0; j < list.length; j++) if (list[j].id === id) cur = list[j];
  var price = cur ? tradePrice(cur) : null;
  var ceiling = price != null ? price : entry;
  if (stop >= ceiling) {
    err.textContent = price != null
      ? 'הסטופ מעל המחיר הנוכחי — הסווינג ייסגר מיד'
      : 'הסטופ חייב להיות מתחת לכניסה';
    err.style.color = 'var(--alert)';
    return;
  }
  for (var i = 0; i < list.length; i++) {
    if (list[i].id !== id) continue;
    list[i].entry = entry;
    list[i].stop = stop;
    list[i].target = isNaN(target) ? null : target;
    list[i].qty = isNaN(qty) ? null : qty;
    list[i].tag = ($('#e-tag').value || '').trim();
    list[i].note = ($('#e-note').value || '').trim();
    if (list[i].hi == null || list[i].hi < entry) list[i].hi = entry;
  }
  setTrades(list);
  EDITING = null;
  syncTradeAlerts();     // the stop and target alerts follow the new levels
  renderTrades();
  haptic(12);
}

/* Paints both lists and nothing else.
 *
 * Kept free of side effects on purpose: a live quote arriving has to repaint
 * the cards, and if painting also fetched, that would loop. */
function paintTrades() {
  trackHighs();          // before rendering, so a new high can offer a trail
  var open = openTrades();
  var tab = currentTab();
  var cards = function (live) {
    return open.length
      ? open.map(function (t) { return tradeCardHtml(t, live); }).join('')
      : null;
  };
  var risk = openRisk();
  var cfg = riskCfg();
  var riskHtml = '';
  if (open.length) {
    var pctOfAcct = (cfg.acct && risk.money)
      ? ' · ' + num((risk.money / cfg.acct) * 100, 1) + '% מהתיק' : '';
    riskHtml = '<div class="expo">' +
      '<span class="ex-k">אם כל הסטופים ייפגעו</span>' +
      '<span class="ex-v">' + (risk.sized ? '−' + money(risk.money) : '—') +
        '</span>' +
      '<span class="ex-n">' +
        (risk.protected ? risk.protected + ' מוגנות' : '') +
        (risk.sized < open.length
          ? (risk.protected ? ' · ' : '') +
            (open.length - risk.sized) + ' ללא כמות' : '') +
        pctOfAcct + '</span>' +
      '</div>';
  }

  var hb = $('#homeTrades');
  if (hb) {
    hb.innerHTML = open.length
      ? riskHtml + cards(tab === 'home')
      : '<div class="msg">אין סווינגים פתוחים. ' +
        '<button class="chip" style="margin-top:8px" onclick="goTab(\'trades\')">' +
        'פתח סווינג</button></div>';
  }
  // The stamp matters here: a frozen price is invisible without it, and this
  // card is the one you would act on.
  var at = lastPriceAt();
  var stamp = (open.length && at)
    ? ' · ' + new Date(at).toLocaleTimeString('he-IL',
        { hour: '2-digit', minute: '2-digit' })
    : '';
  var hc = $('#homeTradeCount');
  if (hc) hc.textContent = open.length ? open.length + ' פתוחים' + stamp : '';

  var tb = $('#tradesList');
  if (tb) {
    tb.innerHTML = open.length
      ? riskHtml + cards(tab === 'trades')
      : '<div class="msg">אין סווינגים פתוחים. הזן סימבול ומחיר כניסה בטופס ' +
        'למטה — הסטופ והיעד יוצעו לפי ATR.</div>';
  }
  var tc = $('#tradeCount');
  if (tc) tc.textContent = open.length ? open.length + ' פתוחים' + stamp : '';
}

/* The home screen: indices and the trades you are in, nothing else. */
function renderHome() {
  paintTrades();
  paintMarketState();
  loadTickerFile(false);
  if (openTrades().length) checkAlerts(false);
}

function renderTrades() {
  paintRiskNote();
  paintTagList();
  var c = riskCfg();
  if ($('#r-acct') && !$('#r-acct').value && c.acct) $('#r-acct').value = c.acct;
  if ($('#r-pct') && !$('#r-pct').value && c.pct != null) $('#r-pct').value = c.pct;

  paintTrades();
  renderJournal();
  // Open trades need a live price even when the alerts card is not on screen.
  checkAlerts(false);
}

function tradeInsights(done) {
  var tips = [];
  var closed = done.filter(function (t) { return closedR(t) != null; });
  if (closed.length < 3) return tips;

  var earlyExits = 0, stoppedAfterMfe = 0, fullStops = 0;
  var fearExits = 0, totalWithMfe = 0, totalWithEff = 0;
  closed.forEach(function (t) {
    var cr = closedR(t), mr = mfeR(t), eff = exitEfficiency(t);
    if (mr != null) totalWithMfe++;
    if (eff != null) totalWithEff++;
    if (cr <= -0.9) {
      fullStops++;
      if (mr != null && mr >= 1) stoppedAfterMfe++;
    }
    if (eff != null && eff < 0.35 && cr > 0) earlyExits++;
    if (cr < 0 && cr > -0.9 && mr != null && mr >= 0.5) fearExits++;
  });

  var winRate = closed.filter(function (t) { return closedR(t) > 0; }).length / closed.length;

  if (totalWithEff && earlyExits / totalWithEff > 0.3)
    tips.push('📉 ' + Math.round(earlyExits / totalWithEff * 100) +
      '% מהסווינגים הרווחיים נסגרו לפני 35% מהיעד — נראה שאתה יוצא מוקדם מדי');

  if (totalWithMfe && stoppedAfterMfe / totalWithMfe > 0.25)
    tips.push('🔒 ' + Math.round(stoppedAfterMfe / totalWithMfe * 100) +
      '% מהסווינגים הגיעו ל-1R+ ואז נעצרו בסטופ — שקול להזיז סטופ ל-breakeven אחרי 1R');

  if (closed.length >= 5 && fullStops / closed.length > 0.5)
    tips.push('🛑 ' + Math.round(fullStops / closed.length * 100) +
      '% מהסווינגים נגמרו בסטופ מלא — בדוק אם הסטופ רחוק מספיק או שהתזמון לא מדויק');

  if (fearExits > 0 && fearExits / closed.length > 0.15)
    tips.push('😰 ' + Math.round(fearExits / closed.length * 100) +
      '% מהסווינגים נסגרו בהפסד קטן למרות MFE חיובי — יציאה מפחד?');

  if (closed.length >= 5 && winRate < 0.3)
    tips.push('🎯 אחוז זכייה ' + Math.round(winRate * 100) +
      '% — בדוק אם הסיבות לכניסה מספיק חזקות, או שאתה נכנס בתזמון לא נכון');

  var byTag = {};
  closed.forEach(function (t) {
    if (!t.tag) return;
    var cr = closedR(t);
    (byTag[t.tag] = byTag[t.tag] || []).push(cr);
  });
  Object.keys(byTag).forEach(function (tag) {
    var rs = byTag[tag];
    if (rs.length < 3) return;
    var w = rs.filter(function (v) { return v > 0; }).length;
    if (w / rs.length < 0.2)
      tips.push('⚠️ סטאפ "' + tag + '" — ' + Math.round(w / rs.length * 100) +
        '% הצלחה מתוך ' + rs.length + ' סווינגים. שקול להפסיק');
  });

  return tips;
}

function renderJournal() {
  var done = trades().filter(function (t) { return t.status === 'closed'; });
  var box = $('#journalList');
  var stat = $('#journalStat');
  if (!done.length) {
    box.innerHTML = '<div class="msg">סווינגים שתסגור יופיעו כאן, עם תחקור מלא.</div>';
    if (stat) stat.textContent = '';
    return;
  }
  var rs = done.map(function (t) { return closedR(t); })
               .filter(function (v) { return v != null; });
  var wins = rs.filter(function (v) { return v > 0; }).length;
  var losses = rs.filter(function (v) { return v <= 0; }).length;
  var avgWin = wins ? rs.filter(function (v) { return v > 0; })
    .reduce(function (a, v) { return a + v; }, 0) / wins : 0;
  var avgLoss = losses ? Math.abs(rs.filter(function (v) { return v <= 0; })
    .reduce(function (a, v) { return a + v; }, 0) / losses) : 0;
  var winRate = rs.length ? wins / rs.length : 0;
  var expectancy = winRate * avgWin - (1 - winRate) * avgLoss;
  var grossWin = rs.filter(function (v) { return v > 0; })
    .reduce(function (a, v) { return a + v; }, 0);
  var grossLoss = Math.abs(rs.filter(function (v) { return v <= 0; })
    .reduce(function (a, v) { return a + v; }, 0));
  var profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 999 : 0;
  var netMoney = done.reduce(function (a, t) {
    var v = tradeResult(t); return a + (v == null ? 0 : v);
  }, 0);

  if (stat) {
    stat.textContent = done.length + ' סווינגים';
  }

  var winDays = [], lossDays = [];
  done.forEach(function (t) {
    var r = closedR(t), d = holdDays(t);
    if (r == null || d == null) return;
    if (r > 0) winDays.push(d); else lossDays.push(d);
  });
  var avgWinDays = winDays.length
    ? Math.round(winDays.reduce(function (a, v) { return a + v; }, 0) / winDays.length) : '—';
  var avgLossDays = lossDays.length
    ? Math.round(lossDays.reduce(function (a, v) { return a + v; }, 0) / lossDays.length) : '—';

  var statsHtml = '<div class="db-hero"><div class="db-hv ' + cls(expectancy) + '">' +
      (expectancy > 0 ? '+' : '') + num(expectancy, 2) + 'R</div>' +
      '<div class="db-hk">ציפייה לסווינג</div></div>' +
    '<div class="db-stats">' +
    '<div class="db-s"><span class="db-v">' + Math.round(winRate * 100) + '%</span>' +
      '<span class="db-k">זכייה</span></div>' +
    '<div class="db-s"><span class="db-v">' + num(profitFactor, 1) + '</span>' +
      '<span class="db-k">יחס רווח</span></div>' +
    '<div class="db-s"><span class="db-v">' + num(avgWin, 1) + 'R</span>' +
      '<span class="db-k">ממוצע +</span></div>' +
    '<div class="db-s"><span class="db-v">' + num(avgLoss, 1) + 'R</span>' +
      '<span class="db-k">ממוצע −</span></div>' +
    '</div>' +
    '<div class="db-stats">' +
    '<div class="db-s"><span class="db-v ' + cls(netMoney) + '">' +
      (netMoney > 0 ? '+' : netMoney < 0 ? '−' : '') +
      money(Math.abs(netMoney)) + '</span>' +
      '<span class="db-k">סה״כ</span></div>' +
    '<div class="db-s"><span class="db-v">' + wins + '/' + rs.length + '</span>' +
      '<span class="db-k">ניצחונות</span></div>' +
    '<div class="db-s"><span class="db-v">' + avgWinDays + '</span>' +
      '<span class="db-k">ימים ב-+</span></div>' +
    '<div class="db-s"><span class="db-v">' + avgLossDays + '</span>' +
      '<span class="db-k">ימים ב-−</span></div>' +
    '</div>';

  /* Insights */
  var tips = tradeInsights(done);
  var insightsHtml = tips.length ? '<div class="db-insights">' +
    tips.map(function (t) {
      return '<div class="db-tip">' + t + '</div>';
    }).join('') + '</div>' : '';

  /* Per-setup breakdown */
  var byTag = {};
  done.forEach(function (t) {
    var r = closedR(t);
    if (r == null || !t.tag) return;
    (byTag[t.tag] = byTag[t.tag] || []).push(r);
  });
  var moneyByTag = {};
  done.forEach(function (t) {
    if (!t.tag) return;
    var v = tradeResult(t);
    if (v == null) return;
    moneyByTag[t.tag] = (moneyByTag[t.tag] || 0) + v;
  });
  var tags = Object.keys(byTag).sort(function (a, b) {
    return (moneyByTag[b] || 0) - (moneyByTag[a] || 0);
  });

  var tagHtml = tags.length ? '<div class="tagstats">' + tags.map(function (k) {
    var rs2 = byTag[k];
    var w = rs2.filter(function (v) { return v > 0; }).length;
    var avg = rs2.reduce(function (x, y) { return x + y; }, 0) / rs2.length;
    var sum = moneyByTag[k] || 0;
    return '<div class="tstat">' +
      '<span class="tk-name">' + esc(k) + '</span>' +
      '<span class="tk-n">' + rs2.length + ' · ' +
        Math.round((w / rs2.length) * 100) + '% · ' +
        (avg > 0 ? '+' : '') + num(avg, 1) + 'R</span>' +
      '<span class="tk-r ' + cls(sum) + '">' +
        (sum > 0 ? '+' : sum < 0 ? '−' : '') + money(Math.abs(sum)) + '</span>' +
      '</div>';
  }).join('') + '</div>' : '';

  box.innerHTML = statsHtml + insightsHtml + tagHtml +
    '<div class="j-section">סווינגים אחרונים</div>' +
    done.slice(0, 50).map(function (t) {
    var got = tradeResult(t);
    var dc = got == null ? 'n' : got > 0 ? 'w' : 'l';
    return '<button class="jrow" onclick="openDebrief(' + t.id + ')">' +
      '<i class="jdot ' + dc + '"></i>' +
      '<span class="sym">' + esc(t.s) + '</span>' +
      '<span class="dt">' + (t.tag ? esc(t.tag) + ' · ' : '') +
        esc(t.closed || t.opened) + '</span>' +
      '<span class="r ' + cls(got) + '">' +
        (got == null ? '—' : (got > 0 ? '+' : got < 0 ? '−' : '') +
          money(Math.abs(got))) + '</span>' +
      '</button>';
  }).join('');
}

function openDebrief(id) {
  var t = trades().find(function (x) { return x.id === id; });
  if (!t) return;
  var cr = closedR(t), mr = mfeR(t), tr = targetR(t);
  var eff = exitEfficiency(t), days = holdDays(t);
  var got = tradeResult(t), v = tradeVerdict(t);
  var risk = Math.abs(t.entry - t.stop);
  var riskMoney = risk && t.qty ? risk * t.qty : null;

  var h = '<div class="db-head">' +
    '<h2>' + esc(t.s) + '</h2>' +
    '<span class="db-tag">' + (t.tag ? esc(t.tag) : '') +
      (t.opened ? ' · ' + esc(t.opened) : '') +
      (t.closed ? ' → ' + esc(t.closed) : '') +
      (days != null ? ' (' + days + ' ימים)' : '') + '</span></div>';

  h += tvChart(t.s);

  if (v) {
    h += '<div class="db-verdict ' + (cr >= 0 ? 'win' : 'loss') + '">' +
      '<span>' + v.icon + ' ' + v.text + '</span></div>';
  }

  h += '<div class="db-grid">' +
    dbCell('כניסה', money(t.entry)) +
    dbCell('סטופ', money(t.stop)) +
    dbCell('יציאה', t.exit ? money(t.exit) : '—') +
    dbCell('יעד', t.target ? money(t.target) : '—') +
    dbCell('כמות', t.qty || '—') +
    dbCell('סיכון', riskMoney ? money(riskMoney) : '—') +
    '</div>';

  h += '<div class="db-grid">' +
    dbCell('R סופי', cr != null ? (cr > 0 ? '+' : '') + num(cr, 2) + 'R' : '—', cls(cr)) +
    dbCell('MFE', mr != null ? (mr > 0 ? '+' : '') + num(mr, 1) + 'R' : '—',
      mr != null && mr > 0 ? 'pos' : '') +
    dbCell('R ליעד', tr != null ? num(tr, 1) + 'R' : '—') +
    dbCell('ניצול יעד', eff != null ? Math.round(eff * 100) + '%' : '—',
      eff != null && eff >= 0.75 ? 'pos' : eff != null && eff < 0.35 ? 'neg' : '') +
    dbCell('P&L', got != null ? (got > 0 ? '+' : got < 0 ? '−' : '') +
      money(Math.abs(got)) : '—', cls(got)) +
    dbCell('ימים', days != null ? days : '—') +
    '</div>';

  if (t.note) {
    h += '<div class="db-note">' +
      '<span class="db-k">סיבת כניסה</span>' + esc(t.note) + '</div>';
  }

  if (t.exits && t.exits.length > 1) {
    h += '<div class="db-note"><span class="db-k">יציאות חלקיות</span>' +
      t.exits.map(function (e) {
        return esc(e.date || '') + ' · ' + e.qty + ' × ' + money(e.price);
      }).join('<br>') + '</div>';
  }

  h += '<div id="dbPost"><div class="db-load">בודק מה קרה אחרי היציאה…</div></div>';

  h += '<div style="margin-top:16px;text-align:center">' +
    '<button class="btn ghost" style="max-width:160px;color:var(--red)" ' +
    'onclick="deleteTrade(' + t.id + ');closeSheet()">מחק סווינג</button></div>';

  $('#sheetBody').innerHTML = h;
  openSheet();

  if (!t.closed) return;
  var exitDate = new Date(t.closed + 'T00:00:00');
  var fromUnix = Math.floor((exitDate.getTime() + 86400000) / 1000);
  var toUnix = Math.floor(Math.min(
    exitDate.getTime() + 90 * 86400000, Date.now()) / 1000);
  if (fromUnix >= toUnix) {
    $('#dbPost').innerHTML = '<div class="db-note" style="color:var(--muted)">יצאת היום — עוד אין נתונים</div>';
    return;
  }
  finnhubCandles(t.s, fromUnix, toUnix).then(function (d) {
    var el = $('#dbPost');
    if (!el) return;
    console.log('finnhubCandles', t.s, {from: fromUnix, to: toUnix, resp: d});
    if (!d || !d.c || !d.c.length) {
      el.innerHTML = quoteSource().kind === 'finnhub'
        ? '<div class="db-note" style="color:var(--muted)">אין נתונים לאחר היציאה (Finnhub לא מחזיר נרות עבור ' + esc(t.s) + ')</div>'
        : '<div class="db-note" style="color:var(--muted)">הגדר מפתח Finnhub בהגדרות כדי לראות מה קרה אחרי היציאה</div>';
      return;
    }
    var exitP = t.exit || t.entry;
    var maxAfter = Math.max.apply(null, d.h);
    var minAfter = Math.min.apply(null, d.l);
    var lastClose = d.c[d.c.length - 1];
    var daysAfter = d.c.length;

    var moveUp = ((maxAfter - exitP) / exitP) * 100;
    var moveDown = ((minAfter - exitP) / exitP) * 100;
    var moveNow = ((lastClose - exitP) / exitP) * 100;
    var moveUpR = risk ? (maxAfter - exitP) / risk : null;

    el.innerHTML = '<div class="db-note"><span class="db-k">מה קרה אחרי היציאה (' +
      daysAfter + ' ימים)</span></div>' +
      '<div class="db-grid">' +
      dbCell('שיא אחרי', money(maxAfter), 'pos') +
      dbCell('שפל אחרי', money(minAfter), 'neg') +
      dbCell('נוכחי', money(lastClose), cls(moveNow)) +
      '</div>' +
      '<div class="db-grid">' +
      dbCell('עלייה מקס׳', (moveUp > 0 ? '+' : '') + num(moveUp, 1) + '%',
        moveUp > 0 ? 'pos' : '') +
      dbCell('ירידה מקס׳', num(moveDown, 1) + '%',
        moveDown < 0 ? 'neg' : '') +
      (moveUpR != null
        ? dbCell('עלייה ב-R', '+' + num(moveUpR, 1) + 'R', 'pos') : '') +
      '</div>' +
      (moveUp > 5
        ? '<div class="db-verdict loss"><span>🔎 המניה עלתה ' +
          num(moveUp, 0) + '% אחרי שיצאת</span></div>' : '');
  });
}

function dbCell(label, val, klass) {
  return '<div class="db-cell"><span class="db-cv ' +
    (klass || '') + '">' + val + '</span>' +
    '<span class="db-ck">' + label + '</span></div>';
}

/* Replaces the tile outright. The old code appended to innerHTML, which was
   only safe because it ran once - on a refresh it would have stacked a second



/* Records that a quote landed, without ever moving the stamp backwards: the
   file's own timestamp and a live proxy quote can arrive in either order, and

/* Whether the market is open, and when prices last landed.
 *
 * All that is left of the index tiles. It is not a quote - no symbol, no
 * price - but it is the context that says whether a number on screen is
 * moving or frozen, which matters most on the one card you would act on. */
var MKT_STATE = '';
var PRICES_AT = 0;

function marketStateLabel(raw) {
  var v = String(raw || '').toLowerCase();
  if (!v) return '';
  if (v === 'prepre' || v === 'postpost' || v.indexOf('closed') >= 0) {
    return 'השוק סגור';
  }
  if (v.indexOf('pre') >= 0) return 'טרום מסחר';
  if (v.indexOf('after') >= 0 || v.indexOf('post') >= 0) return 'אחרי הנעילה';
  if (v.indexOf('open') >= 0 || v === 'regular') return 'השוק פתוח';
  return '';
}

function paintMarketState() {
  var el = $('#mktState');
  if (!el) return;
  if (!PRICES_AT) { el.textContent = 'טוען…'; return; }
  var txt = marketStateLabel(MKT_STATE);
  txt += (txt ? ' · ' : '') + 'עודכן ' +
    new Date(PRICES_AT).toLocaleTimeString('he-IL',
      { hour: '2-digit', minute: '2-digit' });
  /* Said plainly rather than left to be noticed: a frozen price looks exactly
     like a live one that has not moved. */
  if (Date.now() - PRICES_AT > 45 * 60 * 1000) txt += ' · לא מתעדכן';
  el.textContent = txt;
}

/* Every symbol a runner prices for us. Same origin, so this is the one
   request on the home screen that no proxy outage and no CORS policy can
   break.

   checkAlerts calls this too, and it is called on every tab change, poll and
   wake - so repeated calls inside FILE_TTL share one download rather than
   each starting their own. */
var FILE_TTL = 30000;
var FILE_AT = 0;
var FILE_PENDING = null;

function loadTickerFile(force) {
  if (!force) {
    if (FILE_PENDING) return FILE_PENDING;
    if (FILE_AT && Date.now() - FILE_AT < FILE_TTL) return Promise.resolve(null);
  }
  FILE_PENDING = loadTickerFileNow().then(function (d) {
    FILE_PENDING = null;
    FILE_AT = Date.now();
    return d;
  }, function (e) {
    FILE_PENDING = null;
    throw e;
  });
  return FILE_PENDING;
}

function loadTickerFileNow() {
  return fetch('data/tickers.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (d) {
      var quotes = (d && d.quotes) || {};
      /* The file's own timestamp, not the moment it was downloaded: it is
         rebuilt every fifteen minutes, so reporting the fetch time would
         claim a freshness the numbers do not have. */
      var at = d && d.generated ? Date.parse(d.generated) : NaN;
      if (isNaN(at)) at = Date.now();

      /* The watchlist, the alerted symbols and the open swings - nothing
         else. The runner prices exactly those, and a live quote already in
         hand is fresher than a file rebuilt every fifteen minutes, so it is
         never painted over. */
      var painted = false;
      watchedSymbols().forEach(function (sym) {
        var q = quotes[sym];
        if (!q || q.p == null) return;
        if (PRICE_AT[sym] && PRICE_AT[sym] > at) return;
        ALERT_PRICES[sym] = q.p;
        PRICE_AT[sym] = at;
        painted = true;
      });
      if (painted) { renderAlerts(); paintTrades(); renderWatchlist(); }

      if (d && d.marketStatus) MKT_STATE = d.marketStatus;
      if (at > PRICES_AT) PRICES_AT = at;
      paintMarketState();
      return d;
    })
    .catch(function () {
      /* Nothing to repaint: whatever the cache put on screen at build time
         stays, and the stamp keeps reporting its real age. */
      return null;
    });
}

/* The old stamp was written the moment the requests went out, so it read
   "updated 16:31" beside numbers that had never arrived - a fresh-looking
   time next to stale prices. It now reports when a quote last landed, and

/* Market breadth, derived from the nightly snapshot.
   How many of the ~500 companies are above their own moving averages says more
   about the market's health than the index level does, because a handful of
   very large companies can carry an index while most of it falls. Costs

/* What moved since the previous nightly run.

   The diff itself is computed by the build job, which is the only place that

/* ---------------------------------------------------------- folding ---- */
/* Sections that are reference material rather than something you read every
   time. Collapsed by default and remembered, so the page stays short. */
function foldOpen(key, dflt) {
  var f = store.get(LS.folds, {});
  return f[key] === undefined ? !!dflt : !!f[key];
}

function toggleFold(key) {
  var el = $('#fold-' + key);
  if (!el) return;
  var open = !el.classList.contains('open');
  el.classList.toggle('open', open);
  var btn = document.querySelector('[data-fold="' + key + '"]');
  if (btn) btn.classList.toggle('open', open);
  var f = store.get(LS.folds, {});
  f[key] = open;
  store.set(LS.folds, f);
}

/* Applies the remembered state to a fold that has just been rendered. */
function applyFold(key, dflt) {
  var el = $('#fold-' + key);
  var btn = document.querySelector('[data-fold="' + key + '"]');
  var open = foldOpen(key, dflt);
  if (el) el.classList.toggle('open', open);
  if (btn) btn.classList.toggle('open', open);
}

/* Reports due in the next week, from dates already in the snapshot. */
function renderEarningsSoon(days) {
  var el = $('#earnSoon');
  if (!el) return;
  if (!SNAP) { el.innerHTML = '<div class="msg">טוען…</div>'; return; }
  days = days || 7;

  var today = new Date();
  today.setHours(0, 0, 0, 0);

  /* Only the symbols on your own lists. Scanning all of them surfaced thirty
     companies a week that nothing here was tracking - a calendar, not a
     warning. What matters is a report landing under an open swing or under an
     alert you are waiting on, because that is what gaps through a stop. */
  var mine = {};
  watchedSymbols().forEach(function (sym) { mine[sym] = 1; });

  var list = [];
  SNAP.rows.forEach(function (r) {
    if (!mine[r.s]) return;
    if (!r.er || !r.er.d) return;
    var d = new Date(r.er.d + 'T12:00:00');
    if (isNaN(d)) return;
    // The report date is anchored at noon to dodge DST, so the gap from
    // midnight today is always X.5 days - rounding turns tomorrow into two
    // days away. Floor is what counts whole days here.
    var n = Math.floor((d - today) / 86400000);
    if (n < 0 || n > days) return;
    list.push({ r: r, d: d, n: n });
  });

  if (!list.length) {
    el.innerHTML = '<div class="msg">אין דוחות מתוכננים בשבוע הקרוב ' +
      'לסימבולים שבמעקב, בהתראות או בסווינגים הפתוחים.</div>';
    return;
  }
  list.sort(function (a, b) {
    if (a.n !== b.n) return a.n - b.n;
    // Same day: alphabetical. The old tiebreak was market cap, which the
    // snapshot no longer carries and which said nothing about your own list.
    return a.r.s < b.r.s ? -1 : 1;
  });

  var when = function (n) {
    return n === 0 ? 'היום' : n === 1 ? 'מחר' : 'בעוד ' + n + ' ימים';
  };
  var slot = function (t) {
    return t === 'pre' ? 'לפני הפתיחה' : t === 'post' ? 'אחרי הנעילה' : '';
  };

  /* Grouped by day and folded away. A flat list of thirty companies pushed
     everything below it off the page, for something that gets looked up
     rather than read. */
  var order = [];
  var byDay = {};
  list.forEach(function (x) {
    if (!byDay[x.n]) { byDay[x.n] = []; order.push(x.n); }
    byDay[x.n].push(x);
  });

  el.innerHTML = order.map(function (n) {
    var group = byDay[n];
    var d = group[0].d;
    var key = 'ern' + n;
    return '<div class="day">' +
      '<button class="day-h' + (n <= 1 ? ' soon' : '') + '" data-fold="' +
        key + '" onclick="toggleFold(\'' + key + '\')">' +
        '<span class="day-n">' + when(n) + '</span>' +
        '<span class="day-d">' +
          d.toLocaleDateString('he-IL', { weekday: 'long' }) + ' · ' +
          d.toLocaleDateString('he-IL', { day: 'numeric', month: 'short' }) +
        '</span>' +
        '<span class="day-c">' + group.length + '</span>' +
        '<i class="chev"></i>' +
      '</button>' +
      '<div class="fold" id="fold-' + key + '"><div>' +
        group.map(function (x) {
          var r = x.r, sl = slot(r.er.t);
          return '<button class="ern" onclick="openSymbol(\'' + esc(r.s) + '\')">' +
            '<span class="ern-id">' +
              '<span class="sym">' + esc(r.s) + '</span>' +
              '<span class="nm">' + esc(r.n || '') + '</span>' +
              '<span class="mini">' + (sl || '—') +
                (r.er.eps ? ' · צפי ' + esc(r.er.eps) : '') + '</span>' +
            '</span>' +
            '<span class="ern-sc ' + cls(r.t && r.t.chg1d) + '">' +
              pct(r.t && r.t.chg1d, 1) + '</span>' +
            '</button>';
        }).join('') +
      '</div></div>' +
      '</div>';
  }).join('');

  // Closed unless opened before; today and tomorrow start open.
  order.forEach(function (n) { applyFold('ern' + n, n <= 1); });
}

/* Kept as the single place that reports snapshot trouble. The card it used to
   write into moved into the settings sheet, so it only renders when that sheet
   is open; a load error is also surfaced on the market page below. */
/* Snapshot trouble, remembered rather than painted.
 *
 * This used to write into the market page's breadth card and into a
 * #dataStatus box; both are gone, so the state is held here and the settings
 * sheet reports it the next time it is opened. Nothing else in the app needs
 * to know - the levels are a convenience, and every price path works without
 * them. */
var SNAP_ERR = null;
var SNAP_CACHED = false;

function renderDataStatus(err, isCache) {
  SNAP_ERR = err || null;
  SNAP_CACHED = !!isCache;
}

function openSettings() {
  CUR = null;
  var gen = SNAP && SNAP.generated
    ? SNAP.generated.replace('T', ' ').slice(0, 16) : '—';

  // The asset version is worth surfacing: a stale copy is the failure mode
  // this app has hit most, and it is invisible otherwise.
  var ver = '—';
  try {
    var src = document.querySelector('script[src*="app.js"]');
    var m = src && /[?&]v=([0-9a-f]+)/.exec(src.getAttribute('src'));
    if (m) ver = m[1];
  } catch (e) {}

  var row = function (k, v) {
    return '<div class="mrow" style="grid-template-columns:1fr auto">' +
      '<span class="lb">' + k + '</span><span class="vl">' + v + '</span></div>';
  };

  $('#sheetBody').innerHTML =
    '<div class="card">' +
      '<div class="card-h"><span>הגדרות</span>' +
        '<button class="icon-btn" onclick="closeSheet()" aria-label="סגור">' +
        '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
        '</button></div>' +
      '<div class="mtable">' +
        row('סימבולים עם רמות', SNAP ? SNAP.rows.length : 0) +
        row('הרמות עודכנו', esc(gen)) +
        row('גרסת האפליקציה', esc(ver)) +
      '</div>' +
      (SNAP_ERR
        ? '<div class="msg err" style="margin-top:10px">לא הצלחנו לטעון את ' +
          'הרמות: ' + esc(SNAP_ERR) + '</div>'
        : (SNAP_CACHED ? '<div class="msg" style="margin-top:8px">מוצג מהמטמון המקומי.</div>' : '')) +
    '</div>' +
    renderQuoteApi() +
    renderAlertsSync() +
    '<div class="card">' +
      '<div class="card-h"><span>פעולות</span></div>' +
      '<button class="btn ghost" onclick="refreshSnapshot()">רענן את הרמות</button>' +
      '<button class="btn ghost" style="margin-top:8px" onclick="clearCache()">נקה מטמון וטען מחדש</button>' +
    '</div>';
  openSheet();
  $('.modal-sheet').scrollTop = 0;
  // Clears the .quiet flag a previous analysis render may have left behind,
  // which would otherwise suppress this sheet's card stagger.
  runSheetIntro(true);
  paintSync();
}

/* Getting the alerts off the phone.
 *
 * Alerts live in localStorage, so the scheduled checker on the runner cannot
 * see them - it reads data/alerts.json in the repo instead. There is no server
 * to sync through and no way to hold a write token in a public page, so the
 * handoff is a copy and a paste. Only needed when the alert list changes. */
var REPO_EDIT_URL =
  'https://github.com/eladnizri/Stocksapp/edit/main/data/alerts.json';

function alertsSyncJson() {
  var list = store.get(LS.alerts, []).map(function (a) {
    var o = { s: a.s, d: a.d, p: a.p };
    // The checker resolves the level itself; p rides along only so a reader
    // of the file sees roughly where the alert sat when it was written.
    if (a.lvl) o.lvl = a.lvl;
    // Carried through so the trade an alert belongs to survives a round trip
    // to GitHub and back. The checker reads only s, d and p and ignores these.
    if (a.tid) { o.tid = a.tid; o.kind = a.kind; }
    return o;
  });

  /* Everything below this line is a one-way hint to the runner, never read
     back by pullAlerts: the phone stays authoritative for its own watchlist
     and trades, which are far richer locally (notes, tags, high-water marks)
     than anything worth round-tripping. The runner needs only enough to know
     which symbols to price and what to say in the daily report. */
  var positions = openTrades().map(function (t) {
    return { s: t.s, entry: t.entry, qty: t.qty || null, stop: t.stop,
             target: t.target == null ? null : t.target };
  });

  return JSON.stringify({
    alerts: list,
    watch: watchlist(),
    positions: positions
  }, null, 2);
}

function copyAlertsJson() {
  var txt = alertsSyncJson();
  var note = $('#syncNote');
  var done = function (okMsg) {
    if (note) {
      note.textContent = okMsg;
      note.style.color = 'var(--primary-500)';
    }
    haptic(12);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(txt).then(function () {
      done('הועתק. עכשיו הדבק בקובץ ב־GitHub.');
    }).catch(function () { selectAlertsJson(); });
  } else {
    selectAlertsJson();
  }
}

/* Clipboard access can be refused (an insecure context, or a browser that
   simply says no). Selecting the text leaves the user one long-press from
   copying it by hand rather than stranded. */
function selectAlertsJson() {
  var el = $('#syncBox');
  var note = $('#syncNote');
  if (!el) return;
  try {
    var r = document.createRange();
    r.selectNodeContents(el);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } catch (e) {}
  if (note) {
    note.textContent = 'סומן — לחץ ארוך והעתק.';
    note.style.color = 'var(--watch)';
  }
}

/* ------------------------------------------------- automatic sync ------ */
/* With a token present the app writes data/alerts.json itself, so adding an
   alert is the whole job and nothing has to be pasted anywhere. The token is
   the user's own, lives only in this browser, and is never committed - a
   public page cannot hold a shared secret, so a per-device token is the only
   shape this can take without a server. */
var GH_REPO = 'eladnizri/Stocksapp';
var GH_PATH = 'data/alerts.json';
var GH_REPO_API = 'https://api.github.com/repos/' + GH_REPO;
var GH_API = GH_REPO_API + '/contents/' + GH_PATH;

function ghUrl(path) {
  return GH_REPO_API + '/contents/' + (path || GH_PATH);
}
var GH_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';

function ghToken() { return store.get(LS.gh, '') || ''; }

/* btoa is byte-oriented and throws on anything outside latin-1. The payload
   is ASCII today, but a symbol is user input and need not stay that way. */
function b64encode(str) {
  var bytes = new TextEncoder().encode(str);
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return btoa(out);
}
function b64decode(b64) {
  var bin = atob((b64 || '').replace(/\s/g, ''));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function ghHeaders(token) {
  return {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

/* GitHub's status codes each mean something specific and actionable here, so
   they are translated rather than surfaced as a bare number. */
function ghError(status) {
  var m =
    status === 401 ? 'הטוקן לא תקף או שפג תוקפו' :
    status === 403 ? 'לטוקן אין הרשאת כתיבה (Contents: read and write)' :
    status === 404 ? 'ה־repo לא נמצא — ודא שהטוקן משויך ל־Stocksapp' :
    status === 409 ? 'הקובץ השתנה בינתיים' :
    status === 422 ? 'GitHub דחה את התוכן' :
    'שגיאה מ־GitHub (' + status + ')';
  var e = new Error(m);
  e.status = status;
  return e;
}

function ghGet(token, path) {
  return fetch(ghUrl(path) + '?t=' + Date.now(),
               { headers: ghHeaders(token), cache: 'no-store' })
    .then(function (r) {
      // A missing file is a normal first-run state, not a failure.
      if (r.status === 404) return { sha: null, text: null, missing: true };
      if (!r.ok) throw ghError(r.status);
      return r.json().then(function (d) {
        return { sha: d.sha, text: b64decode(d.content || '') };
      });
    });
}

/* Checks a token against the repository itself rather than the alerts file.
   GitHub answers 404 both for a file that does not exist yet and for a repo
   the token cannot see, so verifying against the file would accept a token
   scoped to the wrong repository. The repo endpoint has no such ambiguity. */
function ghVerify(token) {
  return fetch(GH_REPO_API + '?t=' + Date.now(),
               { headers: ghHeaders(token), cache: 'no-store' })
    .then(function (r) {
      if (!r.ok) throw ghError(r.status);
      return r.json();
    })
    .then(function (d) {
      // Present for fine-grained tokens; absent rather than false when the
      // API does not report it, so this only rejects a definite "no".
      if (d && d.permissions && d.permissions.push === false) {
        throw ghError(403);
      }
      return true;
    });
}

function ghPut(token, text, sha, path, msg) {
  var body = { message: msg || 'Update alerts from the app',
               content: b64encode(text) };
  if (sha) body.sha = sha;
  return fetch(ghUrl(path), {
    method: 'PUT', headers: ghHeaders(token), body: JSON.stringify(body)
  }).then(function (r) {
    if (!r.ok) throw ghError(r.status);
    return r.json();
  });
}

var SYNC = { state: 'none', msg: '' };   // none | syncing | ok | err

function paintSync() {
  var map = {
    none: ['', ''],
    syncing: ['מסנכרן…', 'var(--ink-2)'],
    ok: [SYNC.msg || 'מסונכרן', 'var(--primary-500)'],
    err: [SYNC.msg || 'הסנכרון נכשל', 'var(--alert)']
  };
  var v = map[SYNC.state] || ['', ''];
  ['#syncState', '#syncStateWatch'].forEach(function (sel) {
    var el = $(sel);
    if (!el) return;
    el.textContent = v[0];
    el.style.color = v[1];
  });
}

/* Writes the current alert list to the repo. Resolves false when there is no
   token, which is the signal to fall back to copy and paste. */
function syncAlerts() {
  var token = ghToken();
  if (!token) { SYNC = { state: 'none' }; paintSync(); return Promise.resolve(false); }

  var want = alertsSyncJson() + '\n';
  SYNC = { state: 'syncing' }; paintSync();

  var attempt = function (isRetry) {
    return ghGet(token).then(function (cur) {
      // Nothing to say to GitHub if the file already matches; this also keeps
      // a re-opened settings sheet from making an empty commit.
      if (cur.text != null && cur.text.trim() === want.trim()) {
        store.set(LS.dirty, false);
        SYNC = { state: 'ok', msg: 'מסונכרן' };
        paintSync();
        return true;
      }
      return ghPut(token, want, cur.sha).then(function () {
        store.set(LS.dirty, false);
        SYNC = { state: 'ok', msg: 'סונכרן ' + nowHM() };
        paintSync();
        return true;
      });
    }).catch(function (e) {
      // Someone else wrote the file between the read and the write; the
      // second pass picks up the new sha.
      if (e.status === 409 && !isRetry) return attempt(true);
      SYNC = { state: 'err', msg: e.message };
      paintSync();
      return false;
    });
  };
  return attempt(false);
}

function nowHM() {
  return new Date().toLocaleTimeString('he-IL',
    { hour: '2-digit', minute: '2-digit' });
}

/* Restores the alert list from the repo when this device has none.
 *
 * It used to run on every open and let the repo replace whatever was here,
 * because a second device could have changed the list. There is no second
 * device. What is left is the case that still bites a single user: the app
 * reinstalled, or its storage cleared, leaving an empty list that the next
 * alert added would push over the real one in the repo. So it only ever
 * fills an empty list, and never overwrites one that has something in it. */
function restoreAlerts() {
  var token = ghToken();
  if (!token) return Promise.resolve(false);
  if (store.get(LS.alerts, []).length) return Promise.resolve(false);

  SYNC = { state: 'syncing' }; paintSync();
  return ghGet(token).then(function (cur) {
    if (cur.text == null) {          // no file yet: local is all there is
      return syncAlerts();
    }
    var remote;
    try { remote = JSON.parse(cur.text); }
    catch (e) { throw new Error('הקובץ ב־GitHub לא תקין'); }

    var list = (remote && remote.alerts) || [];
    var clean = [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a || !a.s) continue;
      var p = parseFloat(a.p);
      if (isNaN(p) || p <= 0) continue;
      if (a.d !== 'above' && a.d !== 'below') continue;
      var row = { s: String(a.s).toUpperCase(), d: a.d, p: p, t: Date.now() };
      if (ALERT_LEVELS[a.lvl]) row.lvl = a.lvl;
      if (a.tid) { row.tid = a.tid; row.kind = a.kind; }
      clean.push(row);
    }

    if (!clean.length) {
      SYNC = { state: 'ok', msg: 'מסונכרן' };
      paintSync();
      return true;
    }
    store.set(LS.alerts, clean);
    store.set(LS.dirty, false);
    renderAlerts();
    checkAlerts(false);
    SYNC = { state: 'ok', msg: 'שוחזרו ' + clean.length + ' התראות' };
    paintSync();
    return true;
  }).catch(function (e) {
    SYNC = { state: 'err', msg: e.message };
    paintSync();
    return false;
  });
}

/* ------------------------------------------------------------- the guide --
 *
 * Written for someone who was handed a link and knows nothing about any of
 * this. It is a walkthrough rather than a page of text: each step reports
 * whether it is actually done, checked live, so nobody has to guess whether
 * they got it right. Every step past the first is skippable - the app is
 * fully usable with none of them.
 */
var GUIDE_LAST = 3;

function guideBadge(ok, yes, no) {
  return '<span class="sub" style="color:' +
    (ok ? 'var(--primary-500)' : 'var(--muted)') + '">' +
    (ok ? '✓ ' + yes : no) + '</span>';
}

function guideStep(n) {
  var src = quoteSource();
  var hasPrices = src.kind === 'worker' || src.kind === 'finnhub';
  var owner = !!ghToken();

  if (n === 0) {
    return {
      title: 'ברוך הבא',
      badge: '',
      body:
        '<div class="score-note">האפליקציה עושה שני דברים: מודיעה לך ' +
          'כשמניה מגיעה למחיר שקבעת, ועוקבת אחרי הסווינגים הפתוחים שלך — ' +
          'כניסה, סטופ, יעד והתוצאה ב־R.</div>' +
        '<div class="score-note" style="margin-top:10px">הכל נשמר ' +
          '<b>במכשיר שלך בלבד</b>. אף אחד אחר לא רואה את הרשימות שלך, וגם ' +
          'לא צריך חשבון או הרשמה.</div>' +
        '<div class="score-note" style="margin-top:10px">שני השלבים הבאים ' +
          'הם תוספות. אפשר לדלג עליהם ולהתחיל להשתמש עכשיו.</div>'
    };
  }

  if (n === 1) {
    return {
      title: 'מחירים חיים',
      badge: guideBadge(hasPrices, 'מחובר', 'לא חובה'),
      body:
        '<div class="score-note" style="margin-bottom:13px">בלי זה המחירים ' +
          'מגיעים מהסריקה בשרת ומתעדכנים כל רבע שעה. מפתח חינמי מ־Finnhub ' +
          '(אתר חיצוני, לא קשור לאפליקציה הזו) הופך אותם לחיים. לוקח שתי ' +
          'דקות, ולא צריך כרטיס אשראי.</div>' +

        '<div class="gstep"><b>1.</b> לחץ על <b>הרשמה ל-Finnhub</b> למטה — ' +
          'זה פותח את האתר שלהם בלשונית חדשה.</div>' +
        '<div class="gstep"><b>2.</b> מלא שם, מייל וסיסמה, ולחץ על כפתור ' +
          '<b>Sign Up</b> הירוק. <b>אין צורך לאמת את המייל</b> — אתה עובר ' +
          'ישר לדשבורד שלך.</div>' +
        '<div class="gstep"><b>3.</b> בדשבורד, תחת הכותרת <b>API Key</b>, ' +
          'המפתח מוסתר בנקודות. יש לצידו שני כפתורים קטנים — <b>עין</b> ' +
          '(מציגה אותו) ו־<b>העתקה</b> (מעתיקה אותו ישירות, בלי להציג).</div>' +
        '<div class="gstep"><b>4.</b> חזור ללשונית הזו והדבק את המפתח בשדה ' +
          'למטה, ואז לחץ <b>שמור ובדוק</b>.</div>' +

        '<div class="frow" style="margin-top:4px">' +
          '<a class="btn ghost" href="https://finnhub.io/register" ' +
            'target="_blank" rel="noopener" style="text-align:center">' +
            'הרשמה ל-Finnhub</a>' +
        '</div>' +
        '<input id="apiUrl" placeholder="הדבק כאן את המפתח" ' +
          'autocomplete="off" autocapitalize="off" spellcheck="false" ' +
          'style="margin-top:9px" value="' +
          esc(store.get(LS.api, '') || '') + '">' +
        '<div class="frow" style="margin-top:9px">' +
          '<button class="btn" onclick="saveQuoteApi()">שמור ובדוק</button>' +
        '</div>' +
        '<div class="score-note" id="apiNote" style="margin-top:9px"></div>' +
        '<div class="score-note" style="margin-top:11px">נתקעת? ודא ' +
          'שהעתקת את כל המפתח, בלי רווח לפני או אחרי. אפשר גם לדלג על השלב ' +
          'הזה ולחזור אליו מאוחר יותר — גלגל השיניים ← מקור מחירים.</div>'
    };
  }

  if (n === 2) {
    return {
      title: 'התראות כשהאפליקציה סגורה',
      badge: guideBadge(owner, 'מחובר', 'לא מחובר'),
      body:
        '<div class="score-note" style="margin-bottom:12px">ההתראות נבדקות ' +
          'בשרת כל 15 דקות בשעות המסחר ונשלחות לטלפון דרך ntfy — אפליקציה ' +
          'חיצונית וחינמית שרק מעבירה הודעות.</div>' +
        '<div class="gstep"><b>1.</b> חבר טוקן GitHub: <b>הגדרות ← סנכרון ' +
          'התראות</b>. בלעדיו הרשימה לא מגיעה לשרת וההתראות נבדקות רק ' +
          'כשהאפליקציה פתוחה.</div>' +
        '<div class="gstep"><b>2.</b> התקן את <b>ntfy</b> בטלפון והירשם ' +
          'לנושא שהגדרת ב־<b>NTFY_TOPIC</b> ב־GitHub.</div>' +
        '<div class="score-note" style="margin-top:11px">ההוראות המלאות, ' +
          'כולל איך מגדירים את הנושא — ' +
          '<code>docs/alerts.md</code> בריפו.</div>'
    };
  }

  return {
    title: 'זהו, אפשר להתחיל',
    badge: '',
    body:
      '<div class="score-note"><b>בית</b> — המדדים והסווינגים הפתוחים.</div>' +
      '<div class="score-note" style="margin-top:8px"><b>מעקב</b> — רשימת ' +
        'המעקב, התראות המחיר, ודוחות קרובים לסימבולים שלך.</div>' +
      '<div class="score-note" style="margin-top:8px"><b>סווינגים</b> — ' +
        'פתיחת סווינג, חישוב כמות לפי סיכון, ויומן.</div>' +
      '<div class="score-note" style="margin-top:8px">לחיצה על סימבול בכל ' +
        'מקום פותחת את כרטיס המניה: מחיר חי, הרמות (ממוצעים נעים, שיא ושפל ' +
        '52 שבועות), ATR, RSI ותאריך הדוח הבא.</div>' +
      '<div class="score-note" style="margin-top:11px">אפשר לפתוח את ' +
        'המדריך שוב מתי שרוצים: גלגל השיניים ← מדריך.</div>'
  };
}

function openGuide(n) {
  n = Math.max(0, Math.min(GUIDE_LAST, n || 0));
  store.set(LS.guide, true);
  CUR = null;
  var st = guideStep(n);

  var dots = '';
  for (var i = 0; i <= GUIDE_LAST; i++) {
    dots += '<i style="display:inline-block;width:7px;height:7px;' +
      'border-radius:99px;margin-inline-end:5px;background:' +
      (i === n ? 'var(--primary-500)' : 'var(--border)') + '"></i>';
  }

  $('#sheetBody').innerHTML =
    '<div class="card">' +
      '<div class="card-h"><span>' + esc(st.title) + '</span>' +
        (st.badge || '') +
        '<button class="icon-btn" onclick="closeSheet()" aria-label="סגור">' +
        '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
        '</button></div>' +
      '<div style="margin-bottom:12px">' + dots + '</div>' +
      st.body +
      '<div class="frow" style="margin-top:15px">' +
        (n < GUIDE_LAST
          ? '<button class="btn" onclick="openGuide(' + (n + 1) + ')">' +
              (n === 0 ? 'קדימה' : 'הבא') + '</button>'
          : '<button class="btn" onclick="closeSheet()">סיום</button>') +
        (n > 0
          ? '<button class="btn ghost" style="max-width:86px" ' +
            'onclick="openGuide(' + (n - 1) + ')">חזור</button>'
          : '') +
      '</div>' +
    '</div>';

  openSheet();
  $('.modal-sheet').scrollTop = 0;
  runSheetIntro(true);
}

/* A fresh install gets the walkthrough without having to go looking for it.
   Anything stored at all - a watchlist, a token, a key - means the app has
   been used here before, and it stays out of the way. */
function maybeFirstRun() {
  store.set(LS.guide, true);
}

/* Adding three alerts in a row should be one commit, not three. */
var syncTimer = null;
function queueSync() {
  if (!ghToken()) return;
  // Marked before the debounce, so a copy closed mid-wait still knows on the
  // next open that it holds a change GitHub has not seen, and pushes it.
  store.set(LS.dirty, true);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(function () { syncAlerts(); }, 1200);
}

function saveGhToken(btn) {
  if (busy(btn, 2500)) return;
  var el = $('#ghTok');
  var note = $('#ghNote');
  var v = (el && el.value || '').trim();
  if (!v) return;
  if (note) { note.textContent = 'בודק את הטוקן…'; note.style.color = 'var(--ink-2)'; }
  // Verified before it is stored, so a bad paste is caught here rather than
  // silently failing on the next alert.
  ghVerify(v).then(function () {
    store.set(LS.gh, v);
    haptic(12);
    return syncAlerts();
  }).then(function () {
    openSettings();
  }).catch(function (e) {
    if (note) { note.textContent = e.message; note.style.color = 'var(--alert)'; }
  });
}

function clearGhToken() {
  store.set(LS.gh, '');
  SYNC = { state: 'none' };
  openSettings();
}

/* Where live prices come from.
 *
 * Yahoo and Nasdaq refuse browsers a CORS header and the public proxies that
 * used to bridge that have failed, so without a source of its own the app can
 * only show what the runner committed - as fresh as the last time GitHub's
 * scheduler bothered to fire.
 *
 * One field takes either answer, told apart by shape rather than by making
 * the person declare which kind of string they just pasted:
 *
 *   a Finnhub key   - one signup, sixty calls a minute, covers every stock
 *                     and ETF. The short path.
 *   a Worker URL    - worker/quotes.js. More setup; also carries indices and
 *                     runs the alert schedule. */
function renderQuoteApi() {
  var cur = store.get(LS.api, '') || '';
  var src = quoteSource();
  var label = src.kind === 'worker' ? 'Worker'
            : src.kind === 'finnhub' ? 'מפתח Finnhub' : 'לא מוגדר';
  return '<div class="card">' +
    '<div class="card-h"><span>מקור מחירים</span>' +
      '<span class="sub" id="apiState">' + label + '</span></div>' +
    '<input id="apiUrl" placeholder="מפתח Finnhub, או כתובת Worker" ' +
      'autocomplete="off" autocapitalize="off" spellcheck="false" ' +
      'value="' + esc(cur) + '">' +
    '<div class="frow" style="margin-top:9px">' +
      '<button class="btn" onclick="saveQuoteApi()">שמור ובדוק</button>' +
      (cur ? '<button class="btn ghost" style="max-width:96px" ' +
        'onclick="clearQuoteApi()">נתק</button>' : '') +
    '</div>' +
    '<div class="msg" id="apiNote" style="margin-top:9px"></div>' +
    '</div>';
}

/* Saved only after it has produced a real SPY price. A source that does not
   actually answer is worse than none, because it would silently displace a
   fallback that works - so the check is the price on screen, not the format
   of the string. */
function saveQuoteApi() {
  var el = $('#apiUrl');
  var note = $('#apiNote');
  var val = String((el && el.value) || '').trim().replace(/\/+$/, '');
  var say = function (msg, good) {
    if (!note) return;
    note.textContent = msg;
    note.style.color = good ? 'var(--primary-500)' : 'var(--alert)';
  };

  if (!val) { say('הדבק מפתח Finnhub או כתובת Worker.', false); return; }
  var worker = /^https?:\/\//i.test(val);
  if (worker && !/^https:\/\//i.test(val)) {
    say('כתובת Worker חייבת להתחיל ב־https://', false); return;
  }

  say('בודק…', true);
  var probe = worker
    ? fetch(val + '/q?s=SPY', { cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (d) {
          var q = d && d.quotes && d.quotes.SPY;
          if (!q || q.p == null) throw new Error('לא הוחזר מחיר');
          return q.p;
        })
    : getJson('https://finnhub.io/api/v1/quote?symbol=SPY&token=' +
              encodeURIComponent(val), 9000)
        .then(function (d) {
          if (d && d.error) throw new Error(d.error);
          if (!d || !d.c) throw new Error('המפתח לא החזיר מחיר');
          return d.c;
        });

  probe.then(function (price) {
    store.set(LS.api, val);
    say('עובד — SPY ' + money(price) + '. המחירים חיים מעכשיו.', true);
    var st = $('#apiState');
    if (st) st.textContent = worker ? 'Worker' : 'מפתח Finnhub';
    FILE_AT = 0;
    loadTickerFile(true);
    checkAlerts(true);
    haptic(12);
  }).catch(function (e) {
    say((worker ? 'לא הצלחתי להגיע לכתובת: ' : 'המפתח לא עבד: ') +
        e.message + '. לא נשמר.', false);
  });
}

function clearQuoteApi() {
  store.set(LS.api, '');
  openSettings();
}

function renderAlertsSync() {
  var n = store.get(LS.alerts, []).length;
  var connected = !!ghToken();

  var head = '<div class="card-h"><span>סנכרון התראות</span>' +
    '<span class="sub" id="syncState"></span></div>';

  if (connected) {
    return '<div class="card">' + head +
      '<div class="frow">' +
        '<button class="btn" onclick="busy(this,2500)||syncAlerts()">סנכרן עכשיו</button>' +
        '<button class="btn ghost" style="max-width:110px" ' +
          'onclick="clearGhToken()">נתק</button>' +
      '</div>' +
      '</div>';
  }

  return '<div class="card">' + head +
    '<div class="frow" style="margin-bottom:4px">' +
      '<input id="ghTok" type="password" autocomplete="off" ' +
        'autocapitalize="off" autocorrect="off" spellcheck="false" ' +
        'placeholder="github_pat_…">' +
    '</div>' +
    '<div class="frow">' +
      '<button class="btn" onclick="saveGhToken(this)">חבר</button>' +
      '<a class="btn ghost" href="' + GH_TOKEN_URL + '" target="_blank" ' +
        'rel="noopener" style="text-align:center">צור טוקן</a>' +
    '</div>' +
    '<div class="msg" id="ghNote" style="margin-top:8px"></div>' +
    '</div>';
}

function refreshSnapshot() {
  try { localStorage.removeItem(LS.snap); } catch (e) {}
  loadSnapshot().then(function () {
    if (!$('#sheet').classList.contains('hidden')) openSettings();
  }).catch(function () {});
}

/* Drops the cached snapshot only. Alerts, saved filters and anything the
   previous app stored are left alone. */
function clearCache() {
  try {
    localStorage.removeItem(LS.snap);
  } catch (e) {}
  if (window.caches && caches.keys) {
    caches.keys().then(function (keys) {
      keys.forEach(function (k) { caches.delete(k); });
    }).catch(function () {});
  }
  location.reload();
}

/* ------------------------------------------------------------------ boot */
/* Sector strength, from the snapshot. Ranks sectors by the median 1-month
   return of their members - median rather than mean so one runaway stock does

/* Swipe between pages.
 *
 * The pages sit side by side on a track. In RTL the flex row starts at the
 * right edge, so page 0 is in view and page 1 waits off-screen to the LEFT.
 * Bringing it in means moving the track rightward - so dragging right advances
 * and dragging left goes back. The earlier version chose the tab on the side
 * you flicked toward, which is the opposite of this and read as inverted.
 *
 * The track follows the finger the whole way, so the direction is not
 * something to remember: the page you are pulling in is already visible. */
function enableSwipe() {
  var el = $('#pages');
  var track = $('#track');
  if (!el || !track) return;

  var x0 = 0, y0 = 0, t0 = 0;
  var axis = null;   // null until the gesture commits to one direction
  var active = false;
  var w = 1;

  var idx = function () { return TAB_ORDER.indexOf(currentTab()); };

  var settle = function (i) {
    track.classList.remove('dragging');
    track.style.transform = '';
    goTab(TAB_ORDER[i], { noEnter: true });
  };

  el.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1 || sheetOpen()) { active = false; return; }
    active = true; axis = null;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
    t0 = Date.now();
    w = el.clientWidth || 1;
  }, { passive: true });

  el.addEventListener('touchmove', function (e) {
    if (!active || e.touches.length !== 1) return;
    var dx = e.touches[0].clientX - x0;
    var dy = e.touches[0].clientY - y0;

    if (axis === null) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // Vertical scrolling is the common case, so it wins ties.
      axis = Math.abs(dx) > Math.abs(dy) * 1.3 ? 'x' : 'y';
      if (axis === 'x') track.classList.add('dragging');
    }
    if (axis !== 'x') return;

    // Holds the page still instead of letting it scroll under the drag.
    if (e.cancelable) e.preventDefault();

    var i = idx();
    var at = (i === 0 && dx < 0) || (i === TAB_ORDER.length - 1 && dx > 0);
    // Past the ends there is nowhere to go, so the track resists rather than
    // sliding into blank space.
    var travel = at ? dx * 0.28 : dx;
    track.style.transform =
      'translateX(calc(' + (i * 100) + '% + ' + travel.toFixed(1) + 'px))';
  }, { passive: false });

  var end = function (e) {
    if (!active) return;
    active = false;
    if (axis !== 'x') { axis = null; return; }
    axis = null;

    var dx = e.changedTouches[0].clientX - x0;
    var dt = Date.now() - t0;
    var i = idx();
    // Either far enough, or fast enough that intent is obvious at any distance.
    var far = Math.abs(dx) > w * 0.28;
    var flick = dt < 320 && Math.abs(dx) > 46;
    var next = i;
    if (far || flick) next = dx > 0 ? i + 1 : i - 1;
    if (next < 0 || next >= TAB_ORDER.length) next = i;
    settle(next);
  };

  el.addEventListener('touchend', end, { passive: true });
  el.addEventListener('touchcancel', end, { passive: true });
}

function sheetOpen() {
  var m = $('#sheet');
  return !!m && !m.classList.contains('hidden');
}

/* Drag the sheet down to dismiss it. The sheet tracks the finger and the
   backdrop fades with it, so you can see how far you are from letting go -
   and pull back if you change your mind, which a release-threshold check
   could not offer. */
function enableSheetSwipe() {
  var modal = $('#sheet');
  var sheet = document.querySelector('.modal-sheet');
  var back = document.querySelector('.modal-backdrop');
  if (!modal || !sheet) return;

  var y0 = 0, t0 = 0, dragging = false, armed = false, fromGrip = false;

  sheet.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) { armed = false; return; }
    y0 = e.touches[0].clientY;
    t0 = Date.now();
    fromGrip = !!(e.target.closest && e.target.closest('.sheet-grip'));
    // Anywhere else, the content has to be scrolled to the top first, or the
    // gesture would fight the sheet's own scrolling.
    armed = fromGrip || sheet.scrollTop <= 0;
    dragging = false;
  }, { passive: true });

  sheet.addEventListener('touchmove', function (e) {
    if (!armed || e.touches.length !== 1) return;
    var dy = e.touches[0].clientY - y0;

    if (!dragging) {
      if (dy < 6) return;                          // upward or too small yet
      if (!fromGrip && sheet.scrollTop > 0) { armed = false; return; }
      dragging = true;
      modal.classList.add('dragging');
    }
    if (e.cancelable) e.preventDefault();

    // Upward past the top is resisted; the sheet has nowhere higher to go.
    var travel = dy < 0 ? dy * 0.2 : dy;
    sheet.style.transform = 'translateY(' + travel.toFixed(1) + 'px)';
    if (back) {
      var h = sheet.offsetHeight || 1;
      back.style.opacity = Math.max(0, 1 - (travel / h) * 1.1).toFixed(3);
    }
  }, { passive: false });

  var end = function (e) {
    if (!armed) return;
    armed = false;
    if (!dragging) return;
    dragging = false;
    modal.classList.remove('dragging');
    if (back) back.style.opacity = '';

    var dy = e.changedTouches[0].clientY - y0;
    var dt = Date.now() - t0;
    var h = sheet.offsetHeight || 1;
    if (dy > h * 0.3 || (dt < 300 && dy > 70)) {
      closeSheet();
    } else {
      sheet.style.transform = '';                  // springs back
    }
  };

  sheet.addEventListener('touchend', end, { passive: true });
  sheet.addEventListener('touchcancel', end, { passive: true });
}

function greet() {
  var h = new Date().getHours();
  return h < 5 ? 'לילה טוב' : h < 12 ? 'בוקר טוב'
       : h < 17 ? 'צהריים טובים' : h < 21 ? 'ערב טוב' : 'לילה טוב';
}

/* Notice a new build and load it.

   Stamping app.js and style.css only helps once index.html is fresh, and
   index.html is cacheable too - a stale page keeps requesting the old stamped
   URLs forever. So compare the hash this page is running against what the
   server publishes, and if they differ, re-request the page under a URL the
   cache has never seen. Self-healing from here on: every future deploy lands
   without anyone clearing anything. */
function checkForUpdate() {
  /* Only until a service worker is in charge. Both mechanisms exist to get a
     stale page replaced, and both do it by reloading - running them together
     means two reloads for one deploy, and a race over which one wins. The
     worker is the better of the two once it is installed: it also fixes the
     stale index.html this was written for, because it fetches network-first.
     This stays for the visit on which the worker is still installing, and for
     any browser that has none. */
  if (navigator.serviceWorker && navigator.serviceWorker.controller) return;

  var el = document.querySelector('script[src*="app.js"]');
  var m = el && /[?&]v=([0-9a-f]+)/.exec(el.getAttribute('src') || '');
  var running = m ? m[1] : null;
  if (!running) return;

  fetch('version.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (v) {
      if (!v || !v.app || v.app === running) return;
      // Keyed on the target build, so a server that lags cannot cause a loop.
      var tried = null;
      try { tried = sessionStorage.getItem('sa_updated_to'); } catch (e) {}
      if (tried === v.app) return;
      try { sessionStorage.setItem('sa_updated_to', v.app); } catch (e) {}
      location.replace(location.pathname + '?build=' + v.app);
    })
    .catch(function () {});
}

/* Registers the worker and drives the half of the update flow that the page
   owns: notice a new worker waiting, offer it, and reload once it takes over.
   Deliberately not automatic - a reload in the middle of typing a stop level
   loses what was being typed. */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // Not from file://, where registration throws rather than returning.
  if (!/^https?:$/.test(location.protocol)) return;

  navigator.serviceWorker.register('sw.js').then(function (reg) {
    var modal = $('#update-modal');
    var yes = $('#update-btn');
    var later = $('#update-later');

    var offer = function (worker) {
      if (!modal || !worker) return;
      modal.hidden = false;
      yes.onclick = function () {
        yes.disabled = true;
        worker.postMessage('SKIP_WAITING');
      };
      if (later) later.onclick = function () { modal.hidden = true; };
    };

    // Already waiting from an earlier visit.
    if (reg.waiting) offer(reg.waiting);

    reg.addEventListener('updatefound', function () {
      var fresh = reg.installing;
      if (!fresh) return;
      fresh.addEventListener('statechange', function () {
        /* controller is null on the very first install, when there is no old
           version to replace - offering an update then would be offering the
           page it is already showing. */
        if (fresh.state === 'installed' && navigator.serviceWorker.controller) {
          offer(fresh);
        }
      });
    });

    // The worker took over: load the page it is now serving.
    var reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (reloading) return;
      reloading = true;
      location.reload();
    });

    // The browser checks about once a day on its own, which is no use to a
    // PWA someone leaves open all session.
    setInterval(function () { reg.update().catch(function () {}); },
                30 * 60 * 1000);
  }).catch(function (e) {
    // A failed registration must not take the app down with it.
    try { console.warn('SW registration failed:', e); } catch (_) {}
  });
}

function boot() {
  checkForUpdate();
  registerServiceWorker();
  $('#greet').textContent = greet();
  enableSwipe();
  enableSheetSwipe();
  startPricePolling();
  goTab('home', { silent: true });
  playEnter($('#p-home'));
  renderHome();
  loadSnapshot().then(function () {
    // Needs the snapshot: an open trade falls back to the snapshot price
    // until a live quote lands, and the guard reads ATR and earnings from it.
    renderHome();
    renderWatchlist();
    renderEarningsSoon();
    checkAlerts(false);
  });
  /* This device owns the list. The only reasons to talk to GitHub on open
     are a change that never made it there, and an empty list that the repo
     can refill after a reinstall. */
  if (ghToken()) {
    if (store.get(LS.dirty, false)) syncAlerts();
    else restoreAlerts();
  }
  maybeFirstRun();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
