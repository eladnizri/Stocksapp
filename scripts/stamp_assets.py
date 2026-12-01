#!/usr/bin/env python3
"""Stamp app.js and style.css with a content hash in index.html.

Without this the two are referenced by bare filename, so a browser keeps
serving the copies it already has even after index.html changes - which is why
a deploy could look like it had not happened at all. The hash changes only when
the file changes, so caching still works; it just cannot go stale.

Idempotent: run it twice and the second run reports nothing to do.
"""
import hashlib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, "index.html")
SW = os.path.join(ROOT, "sw.js")
ASSETS = ["app.js", "style.css"]


def short_hash(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()[:10]


def stamp(html, asset, digest):
    """Rewrite every reference to `asset`, with or without an existing ?v=."""
    pattern = re.compile(
        r'((?:src|href)=")' + re.escape(asset) + r'(?:\?v=[0-9a-f]+)?(")')
    return pattern.subn(r'\1' + asset + '?v=' + digest + r'\2', html)


def main():
    if not os.path.exists(INDEX):
        print("index.html not found", file=sys.stderr)
        return 1

    with open(INDEX, encoding="utf-8") as fh:
        html = original = fh.read()

    for asset in ASSETS:
        path = os.path.join(ROOT, asset)
        if not os.path.exists(path):
            print(f"  {asset}: missing, skipped")
            continue
        digest = short_hash(path)
        html, n = stamp(html, asset, digest)
        if not n:
            print(f"  {asset}: no reference in index.html", file=sys.stderr)
            return 1
        print(f"  {asset} -> ?v={digest}  ({n} reference{'s' if n > 1 else ''})")

    # Publish the hashes so a running copy can notice it is out of date.
    # Stamping the assets alone was not enough: index.html carries those
    # stamped URLs and is itself cacheable, so a stale page keeps asking for
    # the old files and never learns a new build exists.
    digests = {}
    for asset in ASSETS:
        path = os.path.join(ROOT, asset)
        if os.path.exists(path):
            digests[asset.split(".")[0]] = short_hash(path)
    version_path = os.path.join(ROOT, "version.json")
    payload = json.dumps(digests, indent=2, sort_keys=True) + "\n"
    old = ""
    if os.path.exists(version_path):
        with open(version_path, encoding="utf-8") as fh:
            old = fh.read()
    if payload != old:
        with open(version_path, "w", encoding="utf-8") as fh:
            fh.write(payload)
        print(f"version.json -> {digests}")

    if html != original:
        with open(INDEX, "w", encoding="utf-8") as fh:
            fh.write(html)
        print("index.html updated")
    else:
        print("index.html already current")

    # The service worker's VERSION, last, because it is taken from the final
    # index.html - the one this script may have just rewritten.
    stamp_service_worker()
    return 0


def stamp_service_worker():
    """Rewrite VERSION in sw.js from what the browser would actually serve.

    The browser decides there is an update by comparing sw.js byte for byte,
    so this string is the update signal for the whole app. Deriving it from
    the content of index.html, app.js and style.css means it changes when one
    of them changes and not otherwise: a version bumped by hand gets
    forgotten, and one bumped every build prompts people to reload for a
    deploy that changed nothing they can see.
    """
    if not os.path.exists(SW):
        print("  sw.js: missing, skipped")
        return

    h = hashlib.sha256()
    for name in ("index.html", "app.js", "style.css"):
        path = os.path.join(ROOT, name)
        if os.path.exists(path):
            with open(path, "rb") as fh:
                h.update(fh.read())
    digest = h.hexdigest()[:10]

    with open(SW, encoding="utf-8") as fh:
        src = original = fh.read()
    src, n = re.subn(r'(const VERSION = ")[^"]*(")',
                     r"\g<1>" + digest + r"\g<2>", src, count=1)
    if not n:
        print("  sw.js: no VERSION line to stamp", file=sys.stderr)
        raise SystemExit(1)
    if src == original:
        print(f"  sw.js: VERSION already {digest}")
        return
    with open(SW, "w", encoding="utf-8") as fh:
        fh.write(src)
    print(f"  sw.js VERSION -> {digest}")


if __name__ == "__main__":
    sys.exit(main())
