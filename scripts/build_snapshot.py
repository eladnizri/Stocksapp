#!/usr/bin/env python3
"""Build the nightly screener snapshot: data/screener.json

Runs on a GitHub runner, so it deliberately avoids Yahoo (which 429s every
request from datacenter IPs). Sources, all free and keyless:

  Wikipedia   - S&P 500 and Nasdaq-100 constituents
  SEC EDGAR   - fundamentals straight from filings. The `frames` API returns
                one concept for every filer in a single request, so the whole
                universe costs ~100 requests instead of ~600.
  Nasdaq API  - daily OHLCV for moving averages, RSI, ATR, 52-week position

Output is one compact JSON the phone downloads once and filters locally.
"""
import argparse
import datetime as dt
import json
import math
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser

import requests

# Same list the quote refresher prices every fifteen minutes - alerts,
# watchlist and open positions out of data/alerts.json. One definition of
# "symbols this app cares about" rather than two that can drift.
from build_tickers import watched_symbols

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")

BROWSER_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
              "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 "
              "Safari/537.36")

# Per-thread pause for the one-request-per-company sector lookup:
# SECTOR_WORKERS / SECTOR_DELAY must stay below 10 requests/second.
SECTOR_WORKERS = 4
SECTOR_DELAY = 0.5


def log(msg):
    print(msg, flush=True)


def web_session():
    s = requests.Session()
    s.headers.update({"User-Agent": BROWSER_UA,
                      "Accept": "application/json, text/plain, */*"})
    return s


# ==========================================================================
# Universe
# ==========================================================================
class WikiTableParser(HTMLParser):
    """Collects every wikitable on the page as a list of text rows.

    Regex over the markup was too brittle: the S&P 500 page links tickers to
    the exchange while the Nasdaq-100 page does not, so a pattern tuned to one
    silently returned nothing for the other."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables = []
        self._table = None
        self._row = None
        self._cell = None
        self._depth = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "table":
            self._depth += 1
            if self._depth == 1 and "wikitable" in (a.get("class") or ""):
                self._table = []
        elif tag == "tr" and self._table is not None:
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = []

    def handle_endtag(self, tag):
        if tag == "table":
            if self._depth == 1 and self._table is not None:
                self.tables.append(self._table)
                self._table = None
            self._depth = max(0, self._depth - 1)
        elif tag == "tr" and self._row is not None:
            if self._row:
                self._table.append(self._row)
            self._row = None
        elif tag in ("td", "th") and self._cell is not None:
            self._row.append(" ".join("".join(self._cell).split()))
            self._cell = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)


# Must start with a letter, so numeric cells like a year never match, but
# digits are allowed after it because real tickers do contain them.
TICKER_RE = re.compile(r"^[A-Z][A-Z0-9.\-]{0,5}$")


def scrape_wikipedia_symbols(session, url, label):
    """Find the constituents table and read its ticker column."""
    r = session.get(url, timeout=40)
    r.raise_for_status()
    p = WikiTableParser()
    p.feed(r.text)

    def column(table, idx):
        vals = []
        for row in table[1:]:
            if idx < len(row):
                vals.append(row[idx].strip().upper())
        return vals

    best = []
    for table in p.tables:
        if len(table) < 20:
            continue
        header = [h.lower() for h in table[0]]
        width = max(len(r) for r in table)

        # Prefer a column the header names, but do not depend on it - header
        # wording differs between these pages. Fall back to whichever column
        # actually looks like tickers.
        ordered = [i for i, h in enumerate(header)
                   if "ticker" in h or "symbol" in h]
        ordered += [i for i in range(width) if i not in ordered]

        for idx in ordered:
            vals = column(table, idx)
            if not vals:
                continue
            good = [v for v in vals if TICKER_RE.match(v)]
            if len(good) < 20 or len(good) / len(vals) < 0.8:
                continue
            if len(good) > len(best):
                best = [g.replace(".", "-") for g in good]
            break

    out, seen = [], set()
    for s in best:
        if s not in seen:
            seen.add(s)
            out.append(s)
    log(f"    {label}: {len(out)} tickers ({len(p.tables)} wikitables)")
    if not out:
        for t in p.tables:
            log(f"      unmatched table: {len(t)} rows, header={t[0][:6]}")
    return out


def nasdaq100_from_api(session):
    """Nasdaq publishes the index membership directly.

    Preferred over Wikipedia because the Nasdaq-100 article no longer carries a
    components table at all - the only tables left there track index history."""
    url = "https://api.nasdaq.com/api/quote/list-type/nasdaq100"
    try:
        r = session.get(url, timeout=30)
    except Exception as e:
        log(f"    Nasdaq API: {type(e).__name__}")
        return []
    if r.status_code != 200:
        log(f"    Nasdaq API: HTTP {r.status_code}")
        return []
    try:
        payload = r.json()
    except Exception:
        log("    Nasdaq API: non-JSON response")
        return []

    # The envelope has shifted before, so hunt for the row list rather than
    # hard-coding one path through it.
    def find_rows(node, depth=0):
        if depth > 6:
            return None
        if isinstance(node, list):
            if node and isinstance(node[0], dict) and "symbol" in node[0]:
                return node
            return None
        if isinstance(node, dict):
            for key in ("rows", "data", "records", "table"):
                if key in node:
                    found = find_rows(node[key], depth + 1)
                    if found:
                        return found
            for v in node.values():
                found = find_rows(v, depth + 1)
                if found:
                    return found
        return None

    rows = find_rows(payload) or []
    out, seen = [], set()
    for row in rows:
        sym = str(row.get("symbol", "")).strip().upper().replace(".", "-")
        if TICKER_RE.match(sym) and sym not in seen:
            seen.add(sym)
            out.append(sym)
    log(f"    Nasdaq-100 via Nasdaq API: {len(out)} tickers")
    return out


def build_universe(session):
    log("[1/8] Universe")
    sp = scrape_wikipedia_symbols(
        session, "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
        "S&P 500")
    nd = nasdaq100_from_api(session)
    if len(nd) < 50:
        log("    falling back to Wikipedia for the Nasdaq-100")
        nd = scrape_wikipedia_symbols(
            session, "https://en.wikipedia.org/wiki/Nasdaq-100", "Nasdaq-100")

    if not sp or not nd:
        log(f"    WARNING: an index came back empty "
            f"(sp500={len(sp)}, ndx={len(nd)}); its filter will match nothing")

    members = {}
    for s in sp:
        members.setdefault(s, set()).add("sp500")
    for s in nd:
        members.setdefault(s, set()).add("ndx")

    if len(members) < 400:
        # Wikipedia changed its markup, or was unreachable. The previous
        # snapshot lists the same symbols, so it stands in - this used to be
        # data/universe.json, a second committed file holding the same thing.
        # Only the symbols matter now; the sp500/ndx labels went with the
        # screener that filtered on them.
        try:
            prev = json.load(open(os.path.join(DATA, "screener.json")))
            syms = {row["s"] for row in prev["rows"]}
        except Exception:
            syms = set()
        if syms:
            log(f"    only {len(members)} scraped; reusing {len(syms)} "
                f"symbols from the previous snapshot")
            return {s: set() for s in syms}
        raise SystemExit(f"universe too small ({len(members)}) and no fallback")

    log(f"    total unique: {len(members)}")
    return {k: v for k, v in members.items()}
# --------------------------------------------------------- wide universe
# The index universe above is what a fundamental screen wants: 500 large caps
# with SEC filings behind every number. A technical screen wants the opposite -
# as many liquid tickers as possible, because a moving-average cross is just as
# real on a $2B name as on Apple, and half the interesting ones are in neither
# index. SOFI and IREN both sat in the user's own alert list and neither could
# ever appear in the scanner.
#
# Nasdaq's screener endpoint returns the whole market - 7,128 rows, 2MB, one
# request - with a market cap and a sector per row. Measured, not assumed:
# scripts/probe_universe.py. That makes the wide list free; what is not free is
# the daily history behind each symbol, which is one request each. So the cap
# cutoff is really a runtime dial, and it is exposed as one.
WIDE_MIN_CAP = 500_000_000

# Blank-check shells have no chart worth screening and there are hundreds of
# them. Their industry label is reliable enough to drop them on.
SKIP_INDUSTRIES = {"blank checks"}


def fetch_wide_universe(session, min_cap=WIDE_MIN_CAP):
    """{symbol: {"cap", "sector", "name"}} for every liquid-enough US ticker.

    One request for the entire market. Returns {} on any failure - the scan
    then simply proceeds with the index universe, which is the behaviour it
    had before this existed.
    """
    log(f"[1b/8] Wide universe (cap >= ${min_cap/1e6:.0f}M)")
    try:
        r = session.get("https://api.nasdaq.com/api/screener/stocks"
                        "?tableonly=true&limit=25000&download=true", timeout=90)
        if r.status_code != 200:
            log(f"    HTTP {r.status_code} - continuing without it")
            return {}
        rows = _find_rows(r.json()) or []
    except Exception as e:
        log(f"    unavailable ({type(e).__name__}) - continuing without it")
        return {}

    out, skipped = {}, 0
    for row in rows:
        sym = str(row.get("symbol", "")).strip().upper().replace(".", "-")
        # Warrants, units and preferred lines share a root with the common
        # stock and have no chart of their own worth screening.
        if not sym or not re.fullmatch(r"[A-Z][A-Z0-9-]{0,6}", sym):
            continue
        if str(row.get("industry", "")).strip().lower() in SKIP_INDUSTRIES:
            skipped += 1
            continue
        try:
            cap = float(str(row.get("marketCap", "") or "").replace(",", ""))
        except ValueError:
            continue
        if cap < min_cap:
            continue
        out[sym] = {
            "cap": cap,
            "sector": NASDAQ_SECTOR_HE.get(
                str(row.get("sector", "")).strip().lower()),
            "name": str(row.get("name", "")).strip(),
        }
    log(f"    {len(rows)} listed, {len(out)} above the cutoff "
        f"({skipped} blank-check shells dropped)")
    return out


def _find_rows(node, depth=0):
    """Nasdaq has moved the row list around inside this envelope before, so
    search for it rather than hard-coding a path."""
    if depth > 6:
        return None
    if isinstance(node, list):
        if node and isinstance(node[0], dict) and "symbol" in node[0]:
            return node
        return None
    if isinstance(node, dict):
        for k in ("rows", "data", "records", "table"):
            if k in node:
                f = _find_rows(node[k], depth + 1)
                if f:
                    return f
        for v in node.values():
            f = _find_rows(v, depth + 1)
            if f:
                return f
    return None


NASDAQ_SECTOR_HE = {
    "technology": "טכנולוגיה",
    "computer and technology": "טכנולוגיה",
    "health care": "בריאות",
    "healthcare": "בריאות",
    "medical": "בריאות",
    "finance": "פיננסים",
    "financials": "פיננסים",
    "real estate": "נדל\u05f4ן",
    "energy": "אנרגיה",
    "oils/energy": "אנרגיה",
    "utilities": "תשתיות",
    "public utilities": "תשתיות",
    "telecommunications": "תקשורת",
    "telecommunication": "תקשורת",
    "communication services": "תקשורת",
    "consumer discretionary": "צריכה",
    "consumer staples": "צריכה",
    "consumer durables": "צריכה",
    "consumer non-durables": "צריכה",
    "consumer services": "צריכה",
    "retail trade": "צריכה",
    "retail-wholesale": "צריכה",
    "industrials": "תעשייה",
    "industrial applications and services": "תעשייה",
    "capital goods": "תעשייה",
    "transportation": "תעשייה",
    "basic materials": "חומרים",
    "basic industries": "חומרים",
    "materials": "חומרים",
}


def fetch_earnings_dates(session, days=80):
    """Next scheduled report date, from Nasdaq's earnings calendar.

    Walking the calendar forward costs one request per weekday and covers every
    company at once, which is far cheaper than asking per company - and unlike
    the per-company endpoint it returns a real date rather than prose."""
    log("[5/8] Earnings calendar")
    out = {}
    today = dt.date.today()
    asked = 0
    for offset in range(0, days):
        day = today + dt.timedelta(days=offset)
        if day.weekday() >= 5:          # nothing is scheduled at the weekend
            continue
        asked += 1
        try:
            r = session.get(
                "https://api.nasdaq.com/api/calendar/earnings"
                f"?date={day.isoformat()}", timeout=25)
            if r.status_code != 200:
                continue
            rows = ((r.json().get("data") or {}).get("rows")) or []
        except Exception:
            continue
        for row in rows:
            sym = str(row.get("symbol", "")).upper().replace(".", "-")
            if not sym or sym in out:   # keep the soonest date
                continue
            rec = {"d": day.isoformat()}
            eps = (row.get("epsForecast") or "").strip()
            if eps:
                rec["eps"] = eps
            when = (row.get("time") or "")
            if "pre" in when:
                rec["t"] = "pre"
            elif "after" in when:
                rec["t"] = "post"
            out[sym] = rec
        time.sleep(0.2)
    log(f"    {asked} weekdays checked, {len(out)} companies scheduled")
    return out


# ==========================================================================
# Prices and technicals
# ==========================================================================
def parse_money(s):
    if s is None:
        return None
    s = str(s).replace("$", "").replace(",", "").strip()
    if not s or s in ("N/A", "--"):
        return None
    neg = s.startswith("(") and s.endswith(")")
    s = s.strip("()")
    try:
        v = float(s)
    except ValueError:
        return None
    return -v if neg else v


def fetch_history(session, symbol, days=400):
    """Daily OHLCV from Nasdaq, newest first in their response."""
    end = dt.date.today()
    start = end - dt.timedelta(days=int(days * 1.5))
    rows = []
    # ETFs answer under assetclass=etf, not stocks - XLF, SPY and friends are
    # on the watchlist now that the scan follows it. Same fallback order
    # build_tickers.py already uses.
    for assetclass in ("stocks", "etf"):
        url = (f"https://api.nasdaq.com/api/quote/{symbol}/historical"
               f"?assetclass={assetclass}&fromdate={start}&todate={end}"
               f"&limit={days}")
        try:
            r = session.get(url, timeout=30)
        except Exception:
            return None
        if r.status_code != 200:
            continue
        try:
            table = (r.json().get("data") or {}).get("tradesTable") or {}
            rows = table.get("rows") or []
        except Exception:
            rows = []
        if rows:
            break
    out = []
    for row in rows:
        c = parse_money(row.get("close"))
        if c is None:
            continue
        out.append({
            "d": row.get("date"),
            "c": c,
            "h": parse_money(row.get("high")),
            "l": parse_money(row.get("low")),
            "v": parse_money(row.get("volume")),
        })
    out.reverse()  # oldest first
    return out or None


def sma(vals, n):
    if len(vals) < n:
        return None
    return sum(vals[-n:]) / n


def rsi(closes, n=14):
    if len(closes) < n + 1:
        return None
    gains = losses = 0.0
    for i in range(-n, 0):
        ch = closes[i] - closes[i - 1]
        if ch >= 0:
            gains += ch
        else:
            losses -= ch
    if losses == 0:
        return 100.0
    rs = (gains / n) / (losses / n)
    return 100 - (100 / (1 + rs))


def atr(bars, n=14):
    if len(bars) < n + 1:
        return None
    trs = []
    for i in range(-n, 0):
        h, l = bars[i]["h"], bars[i]["l"]
        pc = bars[i - 1]["c"]
        if h is None or l is None:
            continue
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    return sum(trs) / len(trs) if trs else None


def cross(closes, fast, slow, lookback=10):
    """'golden', 'death' or None: did the fast average cross the slow one
    within the last `lookback` sessions, and which way?

    Reads the sign of (fast - slow) across the window and reports a change,
    rather than just which is on top today. "Above" is a state and already
    covered by the vma fields; a cross is an event, and the event is the part
    that is only true for a few days.
    """
    if len(closes) < slow + lookback + 1:
        return None
    signs = []
    for back in range(lookback, -1, -1):
        upto = closes[:len(closes) - back] if back else closes
        f, sl = sma(upto, fast), sma(upto, slow)
        if f is None or sl is None:
            return None
        # A tie carries no direction. Collapsing it to one side would invent a
        # transition on the next real move - on a series that sat flat and then
        # fell, "equal" read as "below" and the fall looked like no change at
        # all.
        signs.append(0 if f == sl else (1 if f > sl else -1))
    now = signs[-1]
    if now == 0:
        return None
    if any(x != 0 and x != now for x in signs):
        return "golden" if now > 0 else "death"
    return None


def ret_pct(closes, n):
    if len(closes) <= n or not closes[-1 - n]:
        return None
    return ((closes[-1] / closes[-1 - n]) - 1) * 100


def compute_technicals(bars):
    closes = [b["c"] for b in bars]
    if len(closes) < 60:
        return None
    price = closes[-1]
    yr = closes[-252:] if len(closes) >= 252 else closes
    hi52, lo52 = max(yr), min(yr)
    vols = [b["v"] for b in bars[-60:] if b["v"]]
    t = {
        "price": price,
        "ma50": sma(closes, 50),
        "ma150": sma(closes, 150),
        "ma200": sma(closes, 200),
        "rsi": rsi(closes),
        "atr": atr(bars),
        "hi52": hi52,
        "lo52": lo52,
        "chg1d": ret_pct(closes, 1),
        "chg1m": ret_pct(closes, 21),
        "chg3m": ret_pct(closes, 63),
        "chg6m": ret_pct(closes, 126),
        "chg12m": ret_pct(closes, 252),
        "avgVol": (sum(vols) / len(vols)) if vols else None,
    }
    if hi52:
        t["from52High"] = ((price / hi52) - 1) * 100
    if lo52:
        t["from52Low"] = ((price / lo52) - 1) * 100
    for k in ("ma50", "ma150", "ma200"):
        if t.get(k):
            t["v" + k] = ((price / t[k]) - 1) * 100
    if t.get("atr") and price:
        t["atrPct"] = (t["atr"] / price) * 100

    # Today's volume against its own 60-day average. 1.0 is an ordinary day;
    # the interesting readings are the ones well above it, which is why this
    # is a ratio rather than a raw share count - it is comparable across a
    # $2B name and a $2T one.
    last_vol = bars[-1].get("v")
    if last_vol and t.get("avgVol"):
        t["volRatio"] = last_vol / t["avgVol"]

    for slow, key in ((150, "cross150"), (200, "cross200")):
        c = cross(closes, 50, slow)
        if c:
            t[key] = c
    return {k: v for k, v in t.items() if v is not None}


# Exactly the technical fields the app reads, and nothing else.
#
# compute_technicals still derives avgVol, volRatio, cross150 and cross200 -
# they were the screener's chips, and the screener is gone. Emitting them cost
# nothing to compute but shipped four more numbers per row to every phone on
# every open, three thousand rows at a time.
KEEP_TECHNICALS = {
    "price", "ma50", "ma150", "ma200", "rsi", "atr", "atrPct",
    "hi52", "lo52", "chg1d", "chg1m", "chg3m", "chg6m", "chg12m",
    "from52High", "vma50", "vma150", "vma200",
}


# ==========================================================================
# Assembly
# ==========================================================================
def round_sig(v, nd=4):
    if v is None or isinstance(v, str):
        return v
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return None
        if abs(v) >= 1000:
            return round(v)
        return round(v, nd)
    return v


def clean(d):
    return {k: round_sig(v) for k, v in d.items() if v is not None}


# Four decimal places on a $172 stock is noise that nothing displays: the app
# formats prices to two and percentages to one. Measured over the real file,
# carrying the extra digits cost 121 KB uncompressed and 87 KB gzipped - about
# a quarter of the whole download - for precision no screen ever shows.
PRICE_FIELDS = {"price", "ma50", "ma150", "ma200", "atr", "hi52", "lo52"}


def round_technicals(t):
    out = {}
    for k, v in t.items():
        if k not in KEEP_TECHNICALS:
            continue
        if isinstance(v, float):
            v = round(v, 2) if k in PRICE_FIELDS else round(v, 1)
        out[k] = v
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0,
                    help="only process the first N symbols (for smoke tests)")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--wide-min-cap", type=float, default=WIDE_MIN_CAP,
                    help="market-cap floor for the technical-only universe; "
                         "this is the runtime dial, since each extra symbol "
                         "costs one history request")
    ap.add_argument("--no-wide", action="store_true",
                    help="index universe only, as before the wide scan existed")
    args = ap.parse_args()

    os.makedirs(DATA, exist_ok=True)
    web = web_session()

    members = build_universe(web)
    core = sorted(members)          # index members: the full fundamental scan

    # One request, and it carries a name, a sector and a market cap for every
    # listed US ticker. That part was never the expensive bit - the history
    # fetch below is, at one request per symbol - so the listing stays and the
    # history list is what gets narrowed.
    wide = {} if args.no_wide else fetch_wide_universe(web, args.wide_min_cap)

    # Price history for the index members plus whatever you are actually
    # tracking, and nothing else. It used to be every ticker above $500M -
    # about 3,150 of them - because the screener needed a universe to scan.
    # The screener is gone; what is left reads levels for one symbol at a
    # time, so the other 2,600 were 2,600 requests a night for rows no screen
    # ever opened.
    tracked = set(watched_symbols())
    symbols = sorted(set(core) | tracked)

    if args.limit:
        # Keep the smoke test on index members, which exercise every phase.
        core = core[:args.limit]
        symbols = sorted(set(core[:args.limit]) | tracked)
        log(f"    limited to {len(symbols)} symbols")
    core_set = set(core)
    log(f"    {len(core)} index members, "
        f"{len(symbols) - len(core)} tracked and outside them, "
        f"{len(symbols)} total")

    # Names and sectors both come from the wide listing, which carries one of
    # each per row from a request already made.
    #
    # SEC is no longer called at all. It was down to one request - the ticker
    # to CIK map, for company names - and it answered 403 to it, because SEC
    # rejects any User-Agent without a contact address and the address had
    # just been moved out of the source into an environment variable that was
    # never set. A whole upstream, and a secret to go with it, for a name the
    # Nasdaq listing already gives us.
    sym_name = {s: wide[s]["name"] for s in symbols
                if wide.get(s, {}).get("name")}
    sectors = {s: wide[s]["sector"] for s in symbols
               if wide.get(s, {}).get("sector")}

    # Analyst targets and SEC fundamentals are no longer fetched. They fed the
    # score ring, the fair-value model, the fundamentals table and the analyst
    # card - every one of which went away when the app became a swing tracker.
    # Between them they cost ~100 EDGAR frame requests and one Nasdaq request
    # per index member, for data nothing now reads. fetch_analyst,
    # collect_fundamentals, derive_fundamentals and score_row are left in this
    # file: bringing any of them back is one call, not a rewrite.
    earnings = fetch_earnings_dates(web)

    log(f"[6/7] Prices and technicals for {len(symbols)} symbols")
    hist = {}
    # The wide universe multiplies this phase by roughly six, and it is one
    # request per symbol with no bulk alternative. More workers than the SEC
    # phases use, because Nasdaq has taken six concurrently for months without
    # complaint, but still bounded - a throttled request returns nothing and
    # the symbol quietly loses its technicals, which is exactly the kind of
    # silent degradation the warning below exists to surface.
    hist_workers = max(args.workers, 10 if len(symbols) > 1000 else args.workers)
    with ThreadPoolExecutor(max_workers=hist_workers) as ex:
        futs = {ex.submit(fetch_history, web_session(), s): s for s in symbols}
        done = 0
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                bars = fut.result()
            except Exception:
                bars = None
            if bars:
                hist[sym] = bars
            done += 1
            if done % 250 == 0:
                log(f"    ...{done}/{len(symbols)} fetched, {len(hist)} with data")
    log(f"    {len(hist)}/{len(symbols)} symbols have price history")
    if symbols and len(hist) < len(symbols) * 0.8:
        log(f"    WARNING: only {len(hist)/len(symbols)*100:.0f}% returned "
            f"history - Nasdaq is likely throttling, and the screener is "
            f"missing symbols rather than reporting an error")

    log("[7/7] Assemble")
    rows = []
    for sym in symbols:
        bars = hist.get(sym)
        # A recent listing can have fewer than 60 closes, and compute_technicals
        # returns None for those rather than emitting misleading averages.
        t = (compute_technicals(bars) or {}) if bars else {}
        # Without technicals there is nothing left in a row worth shipping:
        # the fundamentals that used to justify one are no longer emitted.
        if not t:
            continue

        # The index membership labels ("i") are gone: they existed for the
        # screener's index chips, and nothing reads them now.
        r = {"s": sym, "n": sym_name.get(sym, "")}
        if sectors.get(sym):
            r["sec"] = sectors[sym]
        if earnings.get(sym):
            r["er"] = earnings[sym]

        r = {k: (v if isinstance(v, (str, list)) else round_sig(v))
             for k, v in r.items() if v is not None}
        r["t"] = round_technicals(clean(t))
        rows.append(r)

    outside = sum(1 for r in rows if r["s"] not in core_set)
    log(f"    {len(rows)} rows, {outside} outside the indices")

    out = {
        "generated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "count": len(rows),
        "sources": {
            "prices": "Nasdaq historical API",
            "earnings": "Nasdaq earnings calendar",
            "universe": "Wikipedia S&P 500 + Nasdaq-100, plus the symbols in "
                        "data/alerts.json",
        },
        "rows": rows,
    }

    path = os.path.join(DATA, "screener.json")
    with open(path, "w") as fh:
        json.dump(out, fh, separators=(",", ":"))
    size = os.path.getsize(path)
    log(f"    wrote {path} ({size / 1024:.0f} KB)")

    return 0


if __name__ == "__main__":
    sys.exit(main())
