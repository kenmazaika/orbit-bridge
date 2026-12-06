#!/usr/bin/env python3
"""Per-day publication cap and retry guard for the Quick Wins workflow.

RSI v1 verified one deterministic improvement in the Quick Wins line: at most
one new card per calendar day, including retry storms. This guard makes that
invariant enforceable outside the prose contract, and adds the retry protection
the original report lacked: a send is recorded as an *intent* before the
destination call, so a crashed or retried run reconciles instead of sending a
second card.

State file:

{
  "schema_version": 1,
  "sends": [
    {"at": "...", "date": "2026-12-05", "key": "qw-card-...", "subject": "...",
     "status": "intent|sent|failed|unknown", "note": "..."}
  ]
}

Rules:
  - same key already `sent`                  -> duplicate
  - same key `intent` or `unknown`           -> reconcile (verify at destination)
  - another key already `sent` today         -> held
  - another key `intent` or `unknown` today  -> reconcile
  - same key `failed`                        -> allowed (retry is legitimate)
  - state missing                            -> allowed (first run)
  - state unreadable or corrupt              -> denied (send nothing)

Usage:
  quickwins_guard.py check  --state state/quickwins.json --date 2026-12-05 \
      --key qw-2026-12-05-form-routing --subject "Route the popups"
  quickwins_guard.py record --state state/quickwins.json --date 2026-12-05 \
      --key qw-2026-12-05-form-routing --subject "Route the popups" --status intent

Exit codes: 0 allow, 10 duplicate, 11 held, 12 reconcile, 13 state denied,
2 bad arguments.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import datetime
from pathlib import Path

VALID_STATUS = {"intent", "sent", "failed", "unknown"}
OPEN_STATUS = {"intent", "unknown"}


def load_state(path: Path) -> tuple[dict, str | None]:
    if not path.exists():
        return {"schema_version": 1, "sends": []}, None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {}, f"state unreadable or corrupt: {exc.__class__.__name__}"
    if not isinstance(data, dict) or not isinstance(data.get("sends", []), list):
        return {}, "state has an unexpected shape"
    data.setdefault("schema_version", 1)
    return data, None


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".quickwins-", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(state, handle, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def evaluate(state: dict, date: str, key: str) -> dict:
    sends = state.get("sends", [])
    same_key = [row for row in sends if str(row.get("key")) == key]
    if any(str(row.get("status")) == "sent" for row in same_key):
        sent_row = next(row for row in same_key if str(row.get("status")) == "sent")
        return {"decision": "duplicate", "exit_code": 10, "reason": "this card key was already sent", "existing": sent_row}
    for row in reversed(same_key):
        if str(row.get("status")) in OPEN_STATUS:
            return {"decision": "reconcile", "exit_code": 12, "reason": "this card key has an unresolved send", "existing": row}
    todays = [row for row in sends if str(row.get("date")) == date and str(row.get("status")) in ({"sent"} | OPEN_STATUS)]
    for row in reversed(todays):
        if str(row.get("status")) == "sent":
            return {"decision": "held", "exit_code": 11, "reason": "a card already left the workflow today", "existing": row}
    for row in reversed(todays):
        if str(row.get("status")) in OPEN_STATUS:
            return {"decision": "reconcile", "exit_code": 12, "reason": "today's send outcome is unresolved", "existing": row}
    return {"decision": "allow", "exit_code": 0, "reason": "no card sent today and no unresolved key", "existing": None}


def record(path: Path, date: str, key: str, subject: str, status: str, note: str) -> dict:
    state, error = load_state(path)
    if error:
        raise ValueError(error)
    event = {
        "at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "date": date,
        "key": key,
        "subject": subject,
        "status": status,
        "note": note,
    }
    state.setdefault("sends", []).append(event)
    save_state(path, state)
    return event


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Quick Wins per-day cap and retry guard.")
    sub = parser.add_subparsers(dest="command", required=True)

    check = sub.add_parser("check")
    check.add_argument("--state", required=True)
    check.add_argument("--date", required=True, help="calendar date, YYYY-MM-DD")
    check.add_argument("--key", required=True, help="stable idempotency key")
    check.add_argument("--subject", default="", help="card subject (recorded only)")
    check.add_argument("--json", action="store_true")

    rec = sub.add_parser("record")
    rec.add_argument("--state", required=True)
    rec.add_argument("--date", required=True)
    rec.add_argument("--key", required=True)
    rec.add_argument("--subject", default="")
    rec.add_argument("--status", required=True, choices=sorted(VALID_STATUS))
    rec.add_argument("--note", default="")
    rec.add_argument("--json", action="store_true")

    args = parser.parse_args(argv)

    if args.command == "check":
        state, error = load_state(Path(args.state))
        if error:
            result = {"decision": "denied", "exit_code": 13, "reason": error, "existing": None}
        else:
            result = evaluate(state, args.date, args.key)
        if args.json:
            print(json.dumps(result, indent=2))
        else:
            print(f"{result['decision']}: {result['reason']}")
        return int(result["exit_code"])

    try:
        event = record(Path(args.state), args.date, args.key, args.subject, args.status, args.note)
    except ValueError as exc:
        print(f"quickwins_guard: {exc}", file=sys.stderr)
        return 13
    if args.json:
        print(json.dumps(event, indent=2))
    else:
        print(f"recorded {event['status']} {event['key']} on {event['date']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
