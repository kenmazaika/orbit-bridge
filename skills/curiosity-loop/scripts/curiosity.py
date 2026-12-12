#!/usr/bin/env python3
"""curiosity — durable two-stage question lifecycle (stdlib only).

Stage A: new       register one commission
Stage B: claim     atomically take the next proposed commission
         complete  record research + verdict
         publish   record the delivered dispatch
         reject    record an editorial rejection
         fail      record a failed attempt
         release   return a claimed commission to the queue
         reap      recover stale claims
         sweep     list researched PUBLISH commissions with no dispatch
         list/show/status

State lives outside the skill (CURIOSITY_STATE or ~/.local/state/curiosity-loop).
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

MAX_ATTEMPTS = 3


def state_dir(arg=None):
    p = arg or os.environ.get("CURIOSITY_STATE")
    if not p:
        base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
        p = str(Path(base) / "curiosity-loop")
    return Path(p).expanduser()


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def kebab(s):
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return re.sub(r"-{2,}", "-", s)[:60].strip("-")


class Store:
    def __init__(self, root: Path):
        self.root = root
        self.dir = root / "commissions"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.ledger = root / "ledger.json"
        self.lockfile = root / ".lock"

    def __enter__(self):
        self.lockfile.parent.mkdir(parents=True, exist_ok=True)
        self._fh = open(self.lockfile, "w")
        fcntl.flock(self._fh, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        fcntl.flock(self._fh, fcntl.LOCK_UN)
        self._fh.close()

    def load(self):
        if not self.ledger.exists():
            return {"commissions": {}}
        d = json.loads(self.ledger.read_text())
        d.setdefault("commissions", {})
        return d

    def save(self, d):
        tmp = self.ledger.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=2) + chr(10))
        tmp.replace(self.ledger)


def cmd_new(a):
    st = state_dir(a.state)
    slug = a.slug or kebab(a.question)
    cid = a.id or f"q-{datetime.now().strftime('%Y%m%d')}-{slug}"
    cdir = st / "commissions" / cid
    with Store(st) as s:
        d = s.load()
        if any(c.get("slug") == slug for c in d["commissions"].values()):
            print(f"duplicate slug: {slug}", file=sys.stderr)
            return 3
        if cid in d["commissions"]:
            print(f"exists: {cid}", file=sys.stderr)
            return 3
        cdir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(a.commission_file, cdir / "commission.md")
        if a.discovery_file:
            (st / "discovery").mkdir(parents=True, exist_ok=True)
            shutil.copyfile(a.discovery_file, st / "discovery" / f"{cid}.md")
        d["commissions"][cid] = {
            "id": cid, "slug": slug, "question": a.question, "status": "proposed",
            "attempts": 0, "created_at": now(), "claimed_at": None,
            "completed_at": None, "published_at": None, "dispatch_id": None,
            "verdict": None, "reject_reason": None,
        }
        s.save(d)
    print(cid)
    return 0


def cmd_claim(a):
    st = state_dir(a.state)
    deadline = datetime.now(timezone.utc) + timedelta(seconds=a.wait)
    while True:
        with Store(st) as s:
            d = s.load()
            items = [c for c in d["commissions"].values() if c["status"] == "proposed"]
            items.sort(key=lambda c: c["created_at"])
            for c in items:
                if c["attempts"] >= MAX_ATTEMPTS:
                    c["status"] = "failed"
                    continue
                c["status"] = "claimed"
                c["claimed_at"] = now()
                c["attempts"] += 1
                s.save(d)
                out = {"id": c["id"], "dir": str(st / "commissions" / c["id"]),
                       "commission": str(st / "commissions" / c["id"] / "commission.md")}
                print(json.dumps(out) if a.json else out["id"])
                return 0
            s.save(d)
        if datetime.now(timezone.utc) >= deadline:
            print("no eligible commission", file=sys.stderr)
            return 2
        import time as _t
        _t.sleep(5)


def _get(d, cid):
    return d["commissions"].get(cid)


def cmd_complete(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load(); c = _get(d, a.id)
        if not c: return 1
        cdir = st / "commissions" / a.id
        if a.research_file:
            shutil.copyfile(a.research_file, cdir / "research.md")
        if a.answer_file:
            shutil.copyfile(a.answer_file, cdir / "answer.md")
        c["status"] = "researched"; c["completed_at"] = now(); c["verdict"] = a.verdict
        s.save(d)
    print(a.id); return 0


def cmd_reject(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load(); c = _get(d, a.id)
        if not c: return 1
        c["status"] = "rejected"; c["completed_at"] = now(); c["reject_reason"] = a.reason
        s.save(d)
    print(a.id); return 0


def cmd_publish(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load(); c = _get(d, a.id)
        if not c: return 1
        c["status"] = "published"; c["published_at"] = now()
        c["slug"] = a.slug or c.get("slug"); c["dispatch_id"] = a.dispatch_id
        if a.answer_file:
            shutil.copyfile(a.answer_file, st / "commissions" / a.id / "answer.md")
        s.save(d)
        with open(st / "seen.md", "a") as fh:
            fh.write(f"- {datetime.now().date()} · {c['question']} · {c['slug']} · {c['dispatch_id']}\n")
    print(a.id); return 0


def cmd_fail(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load(); c = _get(d, a.id)
        if not c: return 1
        c["status"] = "failed"; c["reject_reason"] = a.reason
        s.save(d)
    print(a.id); return 0


def cmd_release(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load(); c = _get(d, a.id)
        if not c or c["status"] != "claimed": return 1
        c["status"] = "proposed"; c["claimed_at"] = None
        s.save(d)
    print(a.id); return 0


def cmd_reap(a):
    st = state_dir(a.state)
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=a.stale_minutes)
    n = 0
    with Store(st) as s:
        d = s.load()
        for c in d["commissions"].values():
            if c["status"] != "claimed" or not c.get("claimed_at"):
                continue
            try:
                t = datetime.fromisoformat(c["claimed_at"])
            except ValueError:
                continue
            if t < cutoff:
                c["status"] = "failed" if c["attempts"] >= MAX_ATTEMPTS else "proposed"
                c["claimed_at"] = None; n += 1
        s.save(d)
    print(n); return 0


def cmd_sweep(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load()
        rows = [c for c in d["commissions"].values()
                if c["status"] == "researched" and c.get("verdict") == "PUBLISH" and not c.get("dispatch_id")]
    if a.json:
        print(json.dumps(rows, indent=2))
    else:
        for c in rows:
            print(f"{c['id']}\t{st/'commissions'/c['id']/'answer.md'}")
    return 0


def cmd_list(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load()
        rows = sorted(d["commissions"].values(), key=lambda c: c["created_at"], reverse=True)
    for c in rows:
        if a.state_filter and c["status"] != a.state_filter:
            continue
        print(f"{c['created_at'][:10]}\t{c['status']}\t{c['id']}\t{c['question'][:70]}")
    return 0


def cmd_show(a):
    st = state_dir(a.state)
    with Store(st) as s:
        c = _get(s.load(), a.id)
    print(json.dumps(c, indent=2) if c else "not found")
    return 0 if c else 1


def cmd_status(a):
    st = state_dir(a.state)
    with Store(st) as s:
        d = s.load()
    counts = {}
    for c in d["commissions"].values():
        counts[c["status"]] = counts.get(c["status"], 0) + 1
    print(json.dumps({"state": str(st), "counts": counts}, indent=2))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--state")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("new"); p.add_argument("--question", required=True); p.add_argument("--commission-file", required=True); p.add_argument("--discovery-file"); p.add_argument("--slug"); p.add_argument("--id"); p.set_defaults(fn=cmd_new)
    p = sub.add_parser("claim"); p.add_argument("--wait", type=int, default=0); p.add_argument("--json", action="store_true"); p.set_defaults(fn=cmd_claim)
    p = sub.add_parser("complete"); p.add_argument("--id", required=True); p.add_argument("--research-file"); p.add_argument("--answer-file"); p.add_argument("--verdict", default="PUBLISH", choices=["PUBLISH", "REJECT"]); p.set_defaults(fn=cmd_complete)
    p = sub.add_parser("reject"); p.add_argument("--id", required=True); p.add_argument("--reason", required=True); p.set_defaults(fn=cmd_reject)
    p = sub.add_parser("publish"); p.add_argument("--id", required=True); p.add_argument("--slug"); p.add_argument("--dispatch-id"); p.add_argument("--answer-file"); p.set_defaults(fn=cmd_publish)
    p = sub.add_parser("fail"); p.add_argument("--id", required=True); p.add_argument("--reason", required=True); p.set_defaults(fn=cmd_fail)
    p = sub.add_parser("release"); p.add_argument("--id", required=True); p.set_defaults(fn=cmd_release)
    p = sub.add_parser("reap"); p.add_argument("--stale-minutes", type=int, default=90); p.set_defaults(fn=cmd_reap)
    p = sub.add_parser("sweep"); p.add_argument("--json", action="store_true"); p.set_defaults(fn=cmd_sweep)
    p = sub.add_parser("list"); p.add_argument("--state-filter", dest="state_filter"); p.set_defaults(fn=cmd_list)
    p = sub.add_parser("show"); p.add_argument("--id", required=True); p.set_defaults(fn=cmd_show)
    p = sub.add_parser("status"); p.set_defaults(fn=cmd_status)
    a = ap.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
