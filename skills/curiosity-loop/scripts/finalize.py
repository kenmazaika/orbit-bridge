#!/usr/bin/env python3
"""finalize — deterministic recovery for Curiosity Loop.

For every researched commission whose verdict is PUBLISH and which has no dispatch id:
build a deterministic slug, publish the saved answer privately through the orbit CLI
(idempotent by slug), and mark it published.

Usage: finalize.py [--state DIR] [--dry-run]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import curiosity as cl


def kebab(s: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return re.sub(r"-{2,}", "-", s)[:70].strip("-")


def title_of(text: str) -> str:
    for line in text.splitlines():
        if line.startswith("# "):
            return line[2:].strip()
    return text.strip().splitlines()[0][:90]


def first_sentence(text: str) -> str:
    body = " ".join(l for l in text.splitlines() if l and not l.startswith("#"))
    m = re.match(r"(.+?[.!?])(\s|$)", body)
    return (m.group(1) if m else body[:140]).strip()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--state")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    st = cl.state_dir(a.state)
    with cl.Store(st) as s:
        d = s.load()
        todo = [c for c in d["commissions"].values()
                if c["status"] == "researched" and c.get("verdict") == "PUBLISH"
                and not c.get("dispatch_id")]
    if not todo:
        print("nothing to finalize")
        return 0
    failures = 0
    for c in todo:
        cdir = st / "commissions" / c["id"]
        answer = cdir / "answer.md"
        if not answer.exists():
            print(f"{c['id']}: missing answer.md"); failures += 1; continue
        text = answer.read_text()
        title = title_of(text)
        slug = f"{kebab(title)}-{hashlib.sha256(c['id'].encode()).hexdigest()[:8]}"
        if a.dry_run:
            print(f"would publish {c['id']} -> {slug}")
            continue
        existing = subprocess.run(["orbit", "dispatch", "show", slug], capture_output=True, text=True)
        if existing.returncode == 0:
            try:
                obj = json.loads(existing.stdout)
            except json.JSONDecodeError:
                obj = {}
            did = obj.get("id")
            with cl.Store(st) as s:
                dd = s.load(); cc = dd["commissions"][c["id"]]
                cc["status"] = "published"; cc["slug"] = slug; cc["dispatch_id"] = did
                s.save(dd)
            print(f"{c['id']}: already published as {did}")
            continue
        res = subprocess.run(
            ["orbit", "dispatch", "publish", str(answer), "--slug", slug,
             "--title", title, "--summary", first_sentence(text), "--tag", "Curiosity"],
            capture_output=True, text=True)
        if res.returncode != 0:
            print(f"{c['id']}: publish failed: {res.stderr.strip()[:200]}"); failures += 1; continue
        try:
            did = json.loads(res.stdout).get("id")
        except json.JSONDecodeError:
            did = None
        with cl.Store(st) as s:
            dd = s.load(); cc = dd["commissions"][c["id"]]
            cc["status"] = "published"; cc["slug"] = slug; cc["dispatch_id"] = did
            cc["published_at"] = cl.now()
            s.save(dd)
        print(f"{c['id']}: published {did} ({slug})")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
