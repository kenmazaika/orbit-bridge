#!/usr/bin/env python3
"""Quick Wins state helper. Durable state lives outside the skill package."""
import argparse, json, os, sys, hashlib
from datetime import date, datetime, timezone
from pathlib import Path

UNRESOLVED = {"proposed"}

def state_dir() -> Path:
    d = Path(os.environ.get("QUICK_WINS_STATE") or Path.home() / ".local/state/quick-wins")
    d.mkdir(parents=True, exist_ok=True)
    return d

def load() -> dict:
    f = state_dir() / "state.json"
    if f.exists():
        return json.loads(f.read_text())
    return {"proposals": [], "updated": None}

def save(d: dict) -> None:
    d["updated"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    d["outstanding"] = sum(1 for p in d["proposals"] if p["status"] in UNRESOLVED)
    (state_dir() / "state.json").write_text(json.dumps(d, indent=2))

def find(d, *, key=None, orbit_id=None, title=None):
    for p in d["proposals"]:
        if key and p.get("key") == key:
            return p
        if orbit_id and p.get("orbit_id") == orbit_id:
            return p
        if title and p.get("title", "").lower() == title.lower():
            return p
    return None

def main() -> int:
    ap = argparse.ArgumentParser(prog="qw")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pc = sub.add_parser("pending-count")
    pc.add_argument("--window", type=int, default=0, help="only count proposals this many days old or newer")
    sub.add_parser("list")

    p = sub.add_parser("dup")
    p.add_argument("--key")
    p.add_argument("--title")

    a = sub.add_parser("add")
    a.add_argument("--key", required=True)
    a.add_argument("--title", required=True)
    a.add_argument("--status", default="proposed")
    a.add_argument("--orbit-id")
    a.add_argument("--path")
    a.add_argument("--effort", default="")
    a.add_argument("--details", help="JSON object or @file with why/effort/next_steps/artifact/links")

    o = sub.add_parser("outcome")
    o.add_argument("--key")
    o.add_argument("--orbit-id")
    o.add_argument("--status", required=True, choices=[
        "proposed", "deferred", "dismissed", "moved-to-work", "completed", "expired", "superseded", "abandoned"])

    dp = sub.add_parser("defer")
    dp.add_argument("--key")
    dp.add_argument("--orbit-id")
    dp.add_argument("--reason", required=True)

    s = sub.add_parser("sync")
    s.add_argument("--file", help="JSON list of {orbit_id|key, status}")

    args = ap.parse_args()
    d = load()

    if args.cmd == "pending-count":
        today = datetime.now().astimezone().date()
        rows = [p for p in d["proposals"] if p["status"] in UNRESOLVED]
        if args.window:
            fresh = [p for p in rows if (today - date.fromisoformat(p["date"])).days < args.window]
            stale = len(rows) - len(fresh)
            print(f"{len(fresh)} (stale awaiting disposition: {stale})")
        else:
            print(len(rows))
        return 0

    if args.cmd == "list":
        for p in d["proposals"]:
            print(f'{p["date"]}\t{p["status"]}\t{p["title"][:70]}')
        return 0

    if args.cmd == "dup":
        hit = find(d, key=args.key, title=args.title)
        if hit:
            print(json.dumps(hit, indent=2))
            return 0
        print("none")
        return 1

    if args.cmd == "add":
        # dedupe on key or normalised title: a reworded retry must not double-post
        if find(d, key=args.key, title=args.title):
            print("exists")
            return 1
        details = None
        if args.details:
            raw = Path(args.details[1:]).read_text() if args.details.startswith("@") else args.details
            details = json.loads(raw)
        d["proposals"].append({
            "date": datetime.now().astimezone().date().isoformat(),
            "key": args.key, "title": args.title, "status": args.status,
            "orbit_id": args.orbit_id, "path": args.path, "effort": args.effort,
            "details": details,
        })
        save(d)
        print("added")
        return 0

    if args.cmd == "outcome":
        hit = find(d, key=args.key, orbit_id=args.orbit_id)
        if not hit:
            print("not found", file=sys.stderr)
            return 1
        hit["status"] = args.status
        hit["resolved"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        save(d)
        print("updated")
        return 0

    if args.cmd == "defer":
        hit = find(d, key=args.key, orbit_id=args.orbit_id)
        if not hit:
            print("not found", file=sys.stderr)
            return 1
        hit["status"] = "deferred"
        hit["deferred_reason"] = args.reason
        hit["deferred_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        save(d)
        print("deferred")
        return 0

    if args.cmd == "sync":
        rows = json.loads(Path(args.file).read_text() if args.file else sys.stdin.read())
        changed = 0
        for r in rows:
            hit = find(d, key=r.get("key"), orbit_id=r.get("orbit_id"))
            if hit and r.get("status") and hit["status"] != r["status"]:
                hit["status"] = r["status"]
                changed += 1
        save(d)
        print(f"synced {changed}")
        return 0
    return 1

if __name__ == "__main__":
    raise SystemExit(main())
