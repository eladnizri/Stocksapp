#!/usr/bin/env python3
"""Company logos for the symbols the app shows, saved once to data/logos/SYM.png.

The app loads them from the repo, so the phone never asks a third party, and
falls back to a letter circle when a file is missing. Sources, tried in order:
Financial Modeling Prep's public image endpoint, then Parqet's logo API; both
are keyed by ticker and need no key. A symbol neither has is recorded in
missing.json and tried again after a week. Files are kept once fetched.
"""
import json
import os
import sys
import time

import requests

from build_candles import UA, iso, log, now_utc, parse_iso, wanted_symbols

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "data", "logos")
MISSING = os.path.join(OUT, "missing.json")
SOURCES = [
    "https://financialmodelingprep.com/image-stock/{s}.png",
    "https://assets.parqet.com/logos/symbol/{s}?format=png",
]
RETRY_DAYS = 7
MIN_BYTES = 300            # anything smaller is a blank placeholder, not a logo
MAX_BYTES = 300_000
DELAY = 0.3


def is_image(b):
    return (b[:8] == b"\x89PNG\r\n\x1a\n" or b[:3] == b"\xff\xd8\xff"
            or (b[:4] == b"RIFF" and b[8:12] == b"WEBP"))


def usable(b):
    return MIN_BYTES <= len(b) <= MAX_BYTES and is_image(b)


def fetch(sess, sym):
    for url in SOURCES:
        try:
            r = sess.get(url.format(s=sym), timeout=15)
            if r.status_code == 200 and usable(r.content):
                return r.content, url.split("/")[2]
        except requests.RequestException as e:
            log(f"    {sym}: {e.__class__.__name__} from {url.split('/')[2]}")
        time.sleep(DELAY)
    return None, None


def main():
    os.makedirs(OUT, exist_ok=True)
    try:
        with open(MISSING) as fh:
            missing = json.load(fh)
    except Exception:
        missing = {}
    now = now_utc()
    todo = []
    for s in wanted_symbols():
        if os.path.exists(os.path.join(OUT, f"{s}.png")):
            continue
        tried = parse_iso(missing.get(s) or "")
        if tried and (now - tried).days < RETRY_DAYS:
            continue
        todo.append(s)
    log(f"logos to fetch: {', '.join(todo) or '-'}")
    if not todo:
        return 0
    sess = requests.Session()
    sess.headers.update({"User-Agent": UA, "Accept": "image/png,image/*;q=0.9"})
    for s in todo:
        data, host = fetch(sess, s)
        if data:
            with open(os.path.join(OUT, f"{s}.png"), "wb") as fh:
                fh.write(data)
            missing.pop(s, None)
            log(f"    {s}: {len(data)} bytes from {host}")
        else:
            missing[s] = iso(now)
            log(f"    {s}: no logo")
    with open(MISSING, "w") as fh:
        json.dump(missing, fh, indent=0, sort_keys=True)
        fh.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
