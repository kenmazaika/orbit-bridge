#!/usr/bin/env python3
"""Per-day publication cap and retry guard for the Quick Wins workflow.

The Quick Wins line allows at most one new card per calendar day, including retry storms.
This guard makes that invariant enforceable outside the prose contract and protects the
retry path: a send is recorded as an *intent* before the destination call, so a crashed or
retried run reconciles instead of sending a second card.

Day 2 defect D4: a run wrote the card to a local outbox and recorded it as `sent`. A local
write is not a delivery. The terminal states now name the real destination, and the guard
refuses to record a delivery without the destination id the product API returned on
read-back:

  intent              a send started; outcome not yet known (reconcile before anything else)
  held                nothing was sent (duplicate, cap, abstention); the best candidate is named
  written-to-outbox   the card is durable locally; the destination is NOT confirmed
  delivered-to-feed   read-back confirmed the Feed (dispatch) item
  delivered-to-inbox  read-back confirmed the Inbox item
  delivery-failed     the destination refused, or read back a different item
  unknown             the outcome is ambiguous (timeout, crash); reconcile at the destination

`sent` is not a valid state and is rejected. A schema-v1 ledger written before this change
may contain `sent`; those rows carry no destination id and therefore cannot prove delivery,
so they are treated as unverified and force a reconcile. That is the correction D4 asked
for, applied to history instead of a later run.

State file:

{
  "schema_version": 2,
  "sends": [
    {"at": "...", "date": "2026-12-05", "key": "qw-card-...", "subject": "...",
     "status": "delivered-to-inbox", "destination_id": "itm_...", "read_back_at": "...",
     "note": "..."}
  ]
}

Rules:
  - same key delivered-to-feed/inbox          -> duplicate
  - same key intent/unknown/written-to-outbox -> reconcile (verify at destination)
  - another key delivered today                -> held
  - another key open today                     -> reconcile
  - same key delivery-failed                   -> allowed (retry is legitimate)
  - legacy `sent` without a destination id     -> reconcile (unverified)
  - state missing                              -> allowed (first run)
  - state unreadable or corrupt                -> denied (send nothing)

Usage:
  quickwins_guard.py check  --state state/quickwins.json --date 2026-12-05 \
      --key qw-2026-12-05-form-routing --subject "Route the popups"
  quickwins_guard.py record --state state/quickwins.json --date 2026-12-05 \
      --key qw-2026-12-05-form-routing --subject "Route the popups" \
      --status delivered-to-inbox --destination-id itm_abc --read-back-at 2026-12-05T09:00:00Z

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

DELIVERED_STATUS = {"delivered-to-feed", "delivered-to-inbox"}
OPEN_STATUS = {"intent", "unknown", "written-to-outbox"}
FAILED_STATUS = {"delivery-failed", "failed"}  # `failed` is the schema-v1 spelling
VALID_STATUS = {"held", "intent", *DELIVERED_STATUS, *OPEN_STATUS, *FAILED_STATUS}
LEGACY_DELIVERED = {"sent"}


def load_state(path: Path) -> tuple[dict, str | None]:
    if not path.exists():
        return {"schema_version": 2, "sends": []}, None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {}, f"state unreadable or corrupt: {exc.__class__.__name__}"
    if not isinstance(data, dict) or not isinstance(data.get("sends", []), list):
        return {}, "state has an unexpected shape"
    data.setdefault("schema_version", 2)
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


def effective_status(row: dict) -> str:
    """Resolve what a stored row actually proves about delivery.

    A schema-v1 `sent` row proves nothing about the destination: it was written by a run
    that could have only written a local outbox (D4). Only a destination id makes it
    trustworthy. Everything else keeps its declared meaning.
    """
    status = str(row.get("status") or "")
    if status in LEGACY_DELIVERED:
        return "delivered" if str(row.get("destination_id") or "").strip() else "unverified"
    if status in DELIVERED_STATUS:
        return "delivered"
    if status in OPEN_STATUS:
        return "open"
    if status in FAILED_STATUS:
        return "failed"
    return "other"


def evaluate(state: dict, date: str, key: str) -> dict:
    sends = state.get("sends", [])
    same_key = [row for row in sends if str(row.get("key")) == key]
    for row in same_key:
        if effective_status(row) == "delivered":
            return {"decision": "duplicate", "exit_code": 10,
                    "reason": "this card key was already delivered (read-back confirmed)",
                    "existing": row}
    for row in reversed(same_key):
        if effective_status(row) in ("open", "unverified"):
            return {"decision": "reconcile", "exit_code": 12,
                    "reason": "this card key has an unresolved or unverified send",
                    "existing": row}
    todays = [row for row in sends if str(row.get("date")) == date
              and effective_status(row) in ("delivered", "open", "unverified")]
    for row in reversed(todays):
        if effective_status(row) == "delivered":
            return {"decision": "held", "exit_code": 11,
                    "reason": "a card already left the workflow today", "existing": row}
    for row in reversed(todays):
        if effective_status(row) in ("open", "unverified"):
            return {"decision": "reconcile", "exit_code": 12,
                    "reason": "today's send outcome is unresolved", "existing": row}
    return {"decision": "allow", "exit_code": 0,
            "reason": "no card delivered today and no unresolved key", "existing": None}


def record(path: Path, date: str, key: str, subject: str, status: str, note: str,
           destination_id: str | None, read_back_at: str | None) -> dict:
    if status in LEGACY_DELIVERED:
        raise ValueError(
            "`sent` is not a destination state: a local write is not a delivery. "
            "Use written-to-outbox when only the outbox was written, or "
            "delivered-to-feed / delivered-to-inbox with --destination-id from the read-back.")
    if status in DELIVERED_STATUS and not str(destination_id or "").strip():
        raise ValueError(
            f"{status} requires --destination-id: the product API must have read back the "
            "item before a delivery can be recorded")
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
    if destination_id:
        event["destination_id"] = destination_id
    if read_back_at:
        event["read_back_at"] = read_back_at
    state.setdefault("sends", []).append(event)
    state["schema_version"] = 2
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
    rec.add_argument("--status", required=True,
                     help="one of: " + ", ".join(sorted(VALID_STATUS)))
    rec.add_argument("--destination-id", default=None,
                     help="id returned by the product API read-back (required for delivered-*)")
    rec.add_argument("--read-back-at", default=None)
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
        if str(args.status) not in VALID_STATUS:
            raise ValueError(
                f"unknown status {args.status!r}"
                + ("; `sent` is not a destination state" if args.status in LEGACY_DELIVERED else "")
                + ". Valid: " + ", ".join(sorted(VALID_STATUS)))
        event = record(Path(args.state), args.date, args.key, args.subject, args.status,
                       args.note, args.destination_id, args.read_back_at)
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
