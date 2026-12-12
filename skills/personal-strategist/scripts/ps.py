#!/usr/bin/env python3
"""Personal Strategist state helper (stdlib only).

Commands:
  new-run  [--state DIR] [--date YYYY-MM-DD] [--label SLUG]  -> prints run dir
  record   --run DIR --json '{"key": ...}'                   -> merge into run.json
  seen     [--state DIR] --date D --title T --hash H --claim C
  history  [--state DIR] [--limit N]
  slug     --title T [--key K]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import date, datetime
from pathlib import Path


def state_dir(arg: str | None) -> Path:
    p = arg or os.environ.get("PERSONAL_STRATEGIST_STATE")
    if not p:
        base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
        p = str(Path(base) / "personal-strategist")
    return Path(p).expanduser()


def kebab(s: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return re.sub(r"-{2,}", "-", s)[:60].strip("-")


def cmd_new_run(a) -> int:
    st = state_dir(a.state)
    runs = st / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    d = a.date or date.today().isoformat()
    n = 1
    while (runs / f"{d}-{n}").exists():
        n += 1
    run = runs / f"{d}-{n}"
    if a.label:
        run = runs / f"{d}-{a.label}"
        i = 2
        while run.exists():
            run = runs / f"{d}-{a.label}-{i}"
            i += 1
    run.mkdir(parents=True)
    for name in ("context.md", "activity.md", "candidates.md", "investigation.md", "decision.md"):
        (run / name).write_text(f"# {name[:-3]}\n\n")
    (run / "run.json").write_text(json.dumps({"date": d, "started_at": datetime.now().isoformat(timespec="seconds")}, indent=2) + "\n")
    print(run)
    return 0


def cmd_record(a) -> int:
    run = Path(a.run).expanduser()
    payload = json.loads(a.json)
    p = run / "run.json"
    cur = json.loads(p.read_text()) if p.exists() else {}
    cur.update(payload)
    cur["updated_at"] = datetime.now().isoformat(timespec="seconds")
    p.write_text(json.dumps(cur, indent=2) + "\n")
    print(p)
    return 0


def cmd_seen(a) -> int:
    st = state_dir(a.state)
    st.mkdir(parents=True, exist_ok=True)
    line = f"- {a.date} · {a.title} · {a.hash} · {a.claim}\n"
    with (st / "seen.md").open("a") as fh:
        if fh.tell() == 0:
            fh.write("# Delivered insights\n\n")
        fh.write(line)
    print(line.strip())
    return 0


def cmd_history(a) -> int:
    st = state_dir(a.state)
    rows = []
    for p in sorted((st / "runs").glob("*/run.json"), reverse=True):
        try:
            rows.append(json.loads(p.read_text()))
        except Exception:
            continue
        if len(rows) >= a.limit:
            break
    for r in rows:
        print(f"{r.get('date','?')}  {r.get('outcome','?'):9}  {r.get('title','-')[:70]}")
    return 0


def cmd_slug(a) -> int:
    key = a.key or a.title
    h = hashlib.sha256(key.encode()).hexdigest()[:8]
    print(f"{kebab(a.title)}-{h}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("new-run"); p.add_argument("--state"); p.add_argument("--date"); p.add_argument("--label"); p.set_defaults(fn=cmd_new_run)
    p = sub.add_parser("record"); p.add_argument("--run", required=True); p.add_argument("--json", required=True); p.set_defaults(fn=cmd_record)
    p = sub.add_parser("seen"); p.add_argument("--state"); p.add_argument("--date", required=True); p.add_argument("--title", required=True); p.add_argument("--hash", required=True); p.add_argument("--claim", default=""); p.set_defaults(fn=cmd_seen)
    p = sub.add_parser("history"); p.add_argument("--state"); p.add_argument("--limit", type=int, default=20); p.set_defaults(fn=cmd_history)
    p = sub.add_parser("slug"); p.add_argument("--title", required=True); p.add_argument("--key"); p.set_defaults(fn=cmd_slug)

    a = ap.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
