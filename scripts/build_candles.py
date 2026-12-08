#!/usr/bin/env python3
"""Daily candles for the symbols the app charts, written to data/candles/.

The app lists what it needs in data/alerts.json: `charts` (setups, trades,
symbols opened recently), plus every alert and position symbol. Each gets
data/candles/SYM.json:

    {"s": "AAPL", "fetched": iso, "er": {"d": "2026-01-29", "t": "post"} | null,
     "erChecked": iso, "bars": [["2025-01-02", o, h, l, c, v], ...]}

Nasdaq is reachable from a runner but sends no CORS header, so the page can
never read it directly - fetching here and committing the result is the same
shape data/tickers.json already uses.

Runs on every alert check, in two passes so a new chart is not held up:
  build_candles.py             bars only (seconds), committed right away
  build_candles.py --earnings  next report dates (a calendar walk), after
A file is refetched only when it is missing or is behind the last completed
session, so most runs make no requests at all.
"""
import datetime as dt
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
OUT = os.path.join(DATA, "candles")
ALERTS = os.path.join(DATA, "alerts.json")

BARS = 320                 # ~15 months: enough for a 200-day average
MAX_SYMBOLS = 40
REFETCH_GAP = 3600         # seconds; a holiday must not refetch every run
EARNINGS_DAYS = 70         # calendar days ahead to look for a report
EARNINGS_TTL = 20 * 3600
DELAY = 0.2
WORKERS = 5

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")


def log(msg):
    print(msg, flush=True)


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def iso(t):
    return t.isoformat(timespec="seconds")


def parse_iso(s):
    try:
        t = dt.datetime.fromisoformat(s)
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except Exception:
        return None


def ny_now():
    try:
        from zoneinfo import ZoneInfo
        return dt.datetime.now(ZoneInfo("America/New_York"))
    except Exception:
        return now_utc() - dt.timedelta(hours=5)


def last_session():
    """Date of the most recent session whose daily bar should exist.

    A weekday counts once it is 16:30 in New York. Holidays are not known
    here; REFETCH_GAP keeps them from causing a refetch on every run."""
    t = ny_now()
    d = t.date()
    if t.weekday() >= 5 or (t.hour, t.minute) < (16, 30):
        d -= dt.timedelta(days=1)
    while d.weekday() >= 5:
        d -= dt.timedelta(days=1)
    return d.isoformat()


def wanted_symbols():
    try:
        with open(ALERTS) as fh:
            raw = json.load(fh)
    except Exception:
        return []
    out = []

    def add(s):
        s = str(s or "").strip().upper()
        if s and s.replace("-", "").replace(".", "").isalnum() and s not in out:
            out.append(s)

    for s in raw.get("charts") or []:
        add(s)
    for a in raw.get("alerts") or []:
        if isinstance(a, dict):
            add(a.get("s"))
    for p in raw.get("positions") or []:
        if isinstance(p, dict):
            add(p.get("s"))
    return out[:MAX_SYMBOLS]


def num(s):
    if s is None:
        return None
    s = str(s).replace("$", "").replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def fetch_bars(sess, sym):
    end = dt.date.today()
    start = end - dt.timedelta(days=int(BARS * 1.5))
    for assetclass in ("stocks", "etf"):
        url = (f"https://api.nasdaq.com/api/quote/{sym}/historical"
               f"?assetclass={assetclass}&fromdate={start}&todate={end}"
               f"&limit={BARS}")
        rows = []
        try:
            r = sess.get(url, timeout=30)
            if r.status_code == 200:
                table = (r.json().get("data") or {}).get("tradesTable") or {}
                rows = table.get("rows") or []
        except Exception:
            pass
        bars = []
        for row in rows:
            try:
                m, d, y = str(row.get("date")).split("/")
                day = f"{y}-{m}-{d}"
            except ValueError:
                continue
            o, h, l, c = (num(row.get(k)) for k in ("open", "high", "low", "close"))
            if None in (o, h, l, c):
                continue
            bars.append([day, o, h, l, c, num(row.get("volume")) or 0])
        if bars:
            bars.sort(key=lambda b: b[0])
            return bars
        time.sleep(DELAY)
    return None


def fetch_earnings(sess, symbols):
    """{sym: {"d", "t"}} for the soonest report of each, from the calendar.

    The calendar is keyed by day and lists every company, so one walk covers
    any number of symbols."""
    wanted, out = set(symbols), {}
    today = dt.date.today()
    days = [today + dt.timedelta(days=off) for off in range(EARNINGS_DAYS)]
    days = [d for d in days if d.weekday() < 5]

    def rows_for(day):
        try:
            r = sess.get("https://api.nasdaq.com/api/calendar/earnings"
                         f"?date={day.isoformat()}", timeout=20)
            if r.status_code == 200:
                return (r.json().get("data") or {}).get("rows") or []
        except Exception:
            pass
        return []

    # Each day is one slow request (~2s); a few at a time, in date order, so
    # the soonest report wins and a symbol with none does not take minutes.
    with ThreadPoolExecutor(WORKERS) as pool:
        for day, rows in zip(days, pool.map(rows_for, days)):
            for row in rows:
                s = str(row.get("symbol", "")).upper().replace(".", "-")
                if s in wanted and s not in out:
                    when = row.get("time") or ""
                    out[s] = {"d": day.isoformat(),
                              "t": "pre" if "pre" in when
                              else "post" if "after" in when else None}
    return out


def load(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def main(earnings=False):
    os.makedirs(OUT, exist_ok=True)
    syms = wanted_symbols()
    log(f"{len(syms)} charted symbol(s): {', '.join(syms) or '-'}")
    sess = requests.Session()
    sess.headers.update({"User-Agent": UA,
                         "Accept": "application/json, text/plain, */*"})

    target = last_session()
    now = now_utc()
    files, need_er = {}, []
    for s in syms:
        path = os.path.join(OUT, f"{s}.json")
        cur = load(path) or {"s": s}
        last = (cur.get("bars") or [[None]])[-1][0]
        fetched = parse_iso(cur.get("fetched") or "")
        stale = (not cur.get("bars") or (last or "") < target) and \
            (not fetched or (now - fetched).total_seconds() > REFETCH_GAP)
        if stale and not earnings:
            bars = fetch_bars(sess, s)
            if bars:
                cur["bars"] = bars
                cur["fetched"] = iso(now)
                log(f"    {s}: {len(bars)} bars to {bars[-1][0]}")
            else:
                log(f"    {s}: no history")
            time.sleep(DELAY)
        checked = parse_iso(cur.get("erChecked") or "")
        if earnings and cur.get("bars") and (
                not checked or (now - checked).total_seconds() > EARNINGS_TTL):
            need_er.append(s)
        files[s] = cur

    if need_er:
        cal = fetch_earnings(sess, need_er)
        log(f"    earnings: {len(cal)}/{len(need_er)} scheduled")
        for s in need_er:
            files[s]["er"] = cal.get(s)
            files[s]["erChecked"] = iso(now)

    for s, cur in files.items():
        if not cur.get("bars"):
            continue
        path = os.path.join(OUT, f"{s}.json")
        text = json.dumps(cur, separators=(",", ":")) + "\n"
        old = None
        if os.path.exists(path):
            with open(path) as fh:
                old = fh.read()
        if text != old:
            with open(path, "w") as fh:
                fh.write(text)

    if earnings:
        return 0
    # Files for symbols the app no longer asks for. Closed trades keep their
    # own copy of the bars they need, so nothing is lost.
    for name in os.listdir(OUT):
        if name.endswith(".json") and name[:-5] not in files:
            os.remove(os.path.join(OUT, name))
            log(f"    removed {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main(earnings="--earnings" in sys.argv))
