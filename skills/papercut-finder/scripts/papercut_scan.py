#!/usr/bin/env python3
"""Turn an execution-event stream into evidence of recurring friction.

The papercut workflow's failure mode is not missing errors; it is grouping
unrelated failures under a broad symptom and calling the sum "recurrence". This
script enforces the evidence model:

  symptom    the observed failure text and when it happened
  signature  a coarse class (path-missing, cmd-missing, json-parse, ...)
  cause      the concrete normalised failure behind that signature
  root cause the mechanism, only when the event stream or a fix receipt supplies
             one; never inferred from the signature

It groups by *concrete cause*, not by signature. Two `No such file or
directory` events for different paths are different causes. A retry loop inside
one session counts once toward recurrence, while its raw occurrence count is
still reported. A cause recurs only when it appears in at least two distinct
sessions.

Input JSONL (one object per line) or a JSON array:

  {"at": "2026-12-05T10:00:00-08:00", "session": "s-1", "tool": "bash",
   "status": "error", "message": "sed: can't read /old/map.md: No such file or directory",
   "root_cause": "optional, only if verified", "fix": "optional, only if proposed"}

Usage:
  papercut_scan.py --events events.jsonl --days 7 --sessions-observed 47 \
      --coverage complete --out-json report.json --out-md report.md

Exit codes: 0 = report written, 2 = bad input.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

MIN_SESSIONS = 2
MIN_OBSERVED_SESSIONS = 5
MIN_DAYS = 7

KEEP = re.compile(
    r"could not find edits|bash failed|exec failed|command not found|no such file or directory|"
    r"permission denied|timed out|timeout|traceback|unsupported|not supported|silently|"
    r"approval|not-delivered|rate.?limit|429|quota|denied|cannot|can't|refused|"
    r"is not a directory|duplicate|already exists|checksum|encoding|escape|truncat|"
    r"no such|unknown|failed|error",
    re.I,
)
DROP = re.compile(
    r"^\s*(?:\./|drwx|-rw|total \d+|\d+\s*/)|exit code 1$|no matches|^0$|^\s*$|"
    r"^\s*<|latex-incompatible|strict mode is set to 'warn'|unrecognized unicode|unknownsymbol",
    re.I,
)

SIGS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"command not found", re.I), "cmd-missing"),
    (re.compile(r"JSONDecodeError|json\.decoder|Expecting value|Extra data|Unterminated string|Invalid control character", re.I), "json-parse"),
    (re.compile(r"No such file or directory|ENOENT|can't read|cannot open|os error 2", re.I), "path-missing"),
    (re.compile(r"HTTP 429|rate.?limit|quota", re.I), "rate-limit"),
    (re.compile(r"unauthori[sz]ed|\b403\b|permission denied|access denied", re.I), "auth-denied"),
    (re.compile(r"Could not find edits\[|Failed to find expected lines", re.I), "edit-no-match"),
    (re.compile(r"timed out|timeout", re.I), "timeout"),
    (re.compile(r"\b404\b", re.I), "http-404"),
]


def normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def clean_message(text: str) -> str:
    text = normalize_ws(text)
    text = re.sub(r"\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \w{3} +\d+ \d\d:\d\d:\d\d[^\n]*", " ", text)
    text = re.sub(r"\b[0-9a-f]{8}-[0-9a-f-]{20,}\b", "<id>", text, flags=re.I)
    text = re.sub(r"\b[0-9a-f]{16,}\b", "<hash>", text, flags=re.I)
    text = re.sub(r"\bline \d+\b", "line <n>", text, flags=re.I)
    return normalize_ws(text)


def signature(message: str) -> str:
    for pattern, name in SIGS:
        if pattern.search(message or ""):
            return name
    return "other"


def cause_detail(kind: str, message: str) -> str:
    text = clean_message(message)
    if kind == "cmd-missing":
        match = re.search(r"(?:line \d+:\s*)?([^\s:]+): command not found", text, re.I)
        return f"{match.group(1)}: command not found" if match else text[:140]
    if kind == "path-missing":
        match = re.search(r"(?:can't read|cannot open|open|access)\s+['\"]?([^'\":]+)", text, re.I)
        if match:
            return match.group(1).strip()[:180]
        match = re.search(r"ENOENT[^:]*:\s*['\"]?([^'\"]+)", text, re.I)
        return (match.group(1).strip()[:180] if match else text[:140])
    if kind == "json-parse":
        marker = "JSON parse failure"
        for candidate in ("Expecting value", "Invalid control character", "Extra data", "Unterminated string"):
            if candidate.lower() in text.lower():
                marker = candidate
                text = text[text.lower().index(candidate.lower()) + len(candidate) :].lstrip(": ")
                break
        return f"{marker}: {text[:100]}"
    if kind == "rate-limit":
        match = re.search(r"([\w.-]+(?:\.[\w.-]+)+)", text)
        provider = match.group(1) if match else ""
        if "429" in text:
            return f"{provider}: HTTP 429" if provider else "HTTP 429"
        if "quota" in text.lower():
            return f"{provider}: quota" if provider else "quota"
        return text[:140]
    if kind == "timeout":
        return text[:140]
    return text[:140]


def cause_key(kind: str, detail: str) -> str:
    return f"{kind}|{detail}".lower()


def is_friction(message: str) -> bool:
    text = normalize_ws(message)
    if not text:
        return False
    if DROP.search(text[:200]):
        return False
    return bool(KEEP.search(text[:250]))


def parse_events(path: Path) -> list[dict]:
    raw = path.read_text(encoding="utf-8", errors="replace").strip()
    if not raw:
        return []
    if raw.startswith("["):
        loaded = json.loads(raw)
        if not isinstance(loaded, list):
            raise ValueError("JSON input must be an array")
        return [row for row in loaded if isinstance(row, dict)]
    events = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        row = json.loads(line)
        if isinstance(row, dict):
            events.append(row)
    return events


def _parse_time(value: str) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed
    except ValueError:
        return None


def scan(
    events: list[dict],
    days: int | None = None,
    sessions_observed: int | None = None,
    coverage: str = "unknown",
    min_sessions: int = MIN_SESSIONS,
) -> dict:
    kept = []
    dropped = 0
    for event in events:
        status = str(event.get("status") or "").lower()
        if status and status not in {"error", "failed", "failure", "errored"}:
            dropped += 1
            continue
        message = str(event.get("message") or event.get("error") or "")
        if not is_friction(message):
            dropped += 1
            continue
        kept.append(event)

    groups: dict[str, dict] = {}
    for event in kept:
        message = str(event.get("message") or event.get("error") or "")
        kind = signature(message)
        detail = cause_detail(kind, message)
        key = cause_key(kind, detail)
        session = str(event.get("session") or event.get("source") or "").strip()
        timestamp = str(event.get("at") or "")
        group = groups.setdefault(
            key,
            {
                "signature": kind,
                "cause": detail,
                "occurrences": 0,
                "sessions": set(),
                "missing_session_events": 0,
                "tools": set(),
                "first": timestamp or None,
                "last": timestamp or None,
                "samples": [],
                "root_causes": set(),
                "root_cause_events": 0,
                "fixes": set(),
            },
        )
        group["occurrences"] += 1
        if session:
            group["sessions"].add(session)
        else:
            group["missing_session_events"] += 1
        if event.get("tool"):
            group["tools"].add(str(event["tool"]))
        if timestamp:
            group["first"] = min(filter(None, [group["first"], timestamp]), default=timestamp)
            group["last"] = max(filter(None, [group["last"], timestamp]), default=timestamp)
        if len(group["samples"]) < 3:
            group["samples"].append(clean_message(message)[:300])
        root_cause = str(event.get("root_cause") or "").strip()
        if root_cause:
            group["root_causes"].add(root_cause)
            group["root_cause_events"] += 1
        fix = str(event.get("fix") or "").strip()
        if fix:
            group["fixes"].add(fix)

    items = []
    for key, group in groups.items():
        sessions = len(group["sessions"])
        if group["root_causes"] and group["root_cause_events"] == group["occurrences"] and len(group["root_causes"]) == 1:
            root_status = "confirmed"
            root_cause = next(iter(group["root_causes"]))
        elif group["root_causes"]:
            root_status = "suspected"
            root_cause = "; ".join(sorted(group["root_causes"]))
        else:
            root_status = "unknown"
            root_cause = ""
        fix = next(iter(group["fixes"])) if len(group["fixes"]) == 1 else ""
        recurring = sessions >= min_sessions
        fix_ready = root_status == "confirmed" and bool(fix)
        if group["missing_session_events"] and not sessions:
            recurrence_basis = "no session ids; recurrence not established"
        elif group["missing_session_events"]:
            recurrence_basis = "partial session ids; recurrence uses known sessions only"
        else:
            recurrence_basis = "distinct sessions"
        items.append(
            {
                "key": key,
                "signature": group["signature"],
                "cause": group["cause"],
                "symptom": group["samples"][0] if group["samples"] else "",
                "samples": group["samples"],
                "occurrences": group["occurrences"],
                "sessions": sessions,
                "missing_session_events": group["missing_session_events"],
                "recurrence_basis": recurrence_basis,
                "recurring": recurring,
                "tools": sorted(group["tools"]),
                "first": group["first"],
                "last": group["last"],
                "root_cause": root_cause,
                "root_cause_status": root_status,
                "fix": fix,
                "fix_ready": fix_ready,
            }
        )

    observed = sessions_observed
    if observed is None:
        observed = len({str(e.get("session") or e.get("source") or "") for e in kept if (e.get("session") or e.get("source"))})
    span_days = days
    if span_days is None:
        times = sorted(filter(None, [_parse_time(str(e.get("at") or "")) for e in kept]))
        span_days = (times[-1] - times[0]).days + 1 if len(times) >= 2 else 0
    coverage_ok = coverage == "complete" and observed >= MIN_OBSERVED_SESSIONS and span_days >= MIN_DAYS
    coverage_status = "adequate" if coverage_ok else "insufficient"

    for item in items:
        item["actionable"] = bool(item["recurring"] and item["fix_ready"] and coverage_ok)
        item["blocked_by_coverage"] = bool(item["recurring"] and item["fix_ready"] and not coverage_ok)

    items.sort(key=lambda row: (not row["actionable"], -row["sessions"], -row["occurrences"], row["cause"]))
    actionable = [row for row in items if row["actionable"]]
    recurring = [row for row in items if row["recurring"] and not row["actionable"]]
    bursts = [row for row in items if not row["recurring"]]

    notes = [
        "Signatures are search classes, never fix targets.",
        "A cause recurs only across distinct sessions; repeated errors in one session are a burst.",
        "A root cause is 'confirmed' only when every event for that cause carries the same non-empty root cause.",
        "Coverage must be complete, at least 5 sessions, and at least 7 days before a fix card is eligible.",
    ]
    if coverage_status == "insufficient":
        notes.append(
            f"Coverage insufficient (coverage={coverage}, sessions_observed={observed}, days={span_days}); "
            "recurring items are still shown but no fix card is eligible."
        )

    return {
        "schema_version": 1,
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "window": {
            "days": span_days,
            "sessions_observed": observed,
            "coverage": coverage,
            "status": coverage_status,
        },
        "counts": {
            "raw_events": len(events),
            "kept_events": len(kept),
            "dropped_events": dropped,
            "causes": len(items),
            "recurring": len([row for row in items if row["recurring"]]),
            "fix_ready": len([row for row in items if row["fix_ready"]]),
            "actionable": len(actionable),
        },
        "card_eligible": bool(actionable),
        "actionable": actionable,
        "recurring": recurring,
        "single_session_bursts": bursts,
        "notes": notes,
    }


def render_markdown(report: dict) -> str:
    window = report["window"]
    lines = [
        "# Papercut report",
        "",
        f"**Coverage:** `{window['status']}` (coverage={window['coverage']}, "
        f"sessions={window['sessions_observed']}, days={window['days']}) · "
        f"**Kept events:** {report['counts']['kept_events']} · "
        f"**Causes:** {report['counts']['causes']} · "
        f"**Recurring:** {report['counts']['recurring']}",
        "",
    ]

    def item_block(item: dict, index: int) -> list[str]:
        tools = ", ".join(item["tools"]) or "unknown"
        block = [
            f"### {index}. `{item['signature']}` — {item['sessions']} session(s), "
            f"{item['occurrences']} occurrence(s)",
            "",
            f"**Symptom:** {item['symptom'] or '—'}",
            "",
            f"**Cause:** {item['cause'] or '—'}  ",
            f"**Tools:** {tools}  ",
            f"**First / last:** {item['first'] or '—'} / {item['last'] or '—'}  ",
            f"**Root cause:** {item['root_cause'] or 'not established'} "
            f"(`{item['root_cause_status']}`)",
        ]
        if item["fix"]:
            block.append(f"  \n**Proposed fix:** {item['fix']}")
        if item["blocked_by_coverage"]:
            block.append("  \n**Blocked:** fix is evidenced but coverage is insufficient for a card.")
        block.append("")
        return block

    lines += ["## Actionable (recurrence + confirmed root cause)" if report["actionable"] else "## Actionable", ""]
    if report["actionable"]:
        for index, item in enumerate(report["actionable"], 1):
            lines += item_block(item, index)
    else:
        lines += ["No item has both demonstrated recurrence and a confirmed root cause.", ""]

    lines += ["## Recurring, root cause not confirmed", ""]
    if report["recurring"]:
        for index, item in enumerate(report["recurring"], 1):
            lines += item_block(item, index)
    else:
        lines += ["None.", ""]

    lines += ["## Single-session items (not recurrence)", ""]
    if report["single_session_bursts"]:
        for item in report["single_session_bursts"]:
            lines.append(
                f"- `{item['signature']}` ×{item['occurrences']} in {item['sessions']} session(s) — "
                f"{(item['cause'] or '')[:140]}"
            )
    else:
        lines.append("None.")
    lines += ["", "## Method notes", ""] + [f"- {note}" for note in report["notes"]]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Group execution events into evidence of recurring friction.")
    parser.add_argument("--events", required=True)
    parser.add_argument("--days", type=int)
    parser.add_argument("--sessions-observed", type=int)
    parser.add_argument("--coverage", choices=["complete", "partial", "unknown"], default="unknown")
    parser.add_argument("--min-sessions", type=int, default=MIN_SESSIONS)
    parser.add_argument("--out-json")
    parser.add_argument("--out-md")
    parser.add_argument("--json", action="store_true", help="print the JSON report to stdout")
    args = parser.parse_args(argv)

    try:
        events = parse_events(Path(args.events))
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"papercut_scan: {exc}", file=sys.stderr)
        return 2

    report = scan(
        events,
        days=args.days,
        sessions_observed=args.sessions_observed,
        coverage=args.coverage,
        min_sessions=args.min_sessions,
    )
    if args.out_json:
        Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if args.out_md:
        Path(args.out_md).write_text(render_markdown(report), encoding="utf-8")
    if args.json:
        print(json.dumps(report, indent=2))
    elif not (args.out_json or args.out_md):
        print(render_markdown(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
