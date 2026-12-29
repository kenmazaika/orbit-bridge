#!/usr/bin/env python3
"""Tests for the papercut evidence grouper (stdlib only).

The fixtures encode the exact failure RSI/papercut history hit: broad signatures
inflate recurrence by grouping unrelated causes, and retry bursts inside one
session look like many sessions.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "papercut_scan.py"


def event(at: str, session: str, message: str, tool: str = "bash", **extra) -> dict:
    row = {"at": at, "session": session, "tool": tool, "status": "error", "message": message}
    row.update(extra)
    return row


def run_scan(events: list[dict], *args: str) -> tuple[int, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "events.jsonl"
        path.write_text("\n".join(json.dumps(row) for row in events) + "\n", encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--events", str(path), "--json", *args],
            capture_output=True,
            text=True,
            check=False,
        )
    if proc.returncode != 0:
        raise AssertionError(proc.stderr)
    return proc.returncode, json.loads(proc.stdout)


def fixture_events() -> list[dict]:
    events: list[dict] = []
    # One path, repeated inside one session: a burst, not recurrence yet.
    for i in range(5):
        events.append(event(f"2026-12-01T10:0{i}:00-08:00", "s1", "sed: can't read /old/map.md: No such file or directory"))
    # Same path in a second session: now it recurs.
    events.append(event("2026-12-02T10:00:00-08:00", "s2", "sed: can't read /old/map.md: No such file or directory"))
    # A different path under the same broad signature: a different cause.
    events.append(event("2026-12-02T11:00:00-08:00", "s3", "open /tmp/other.txt: No such file or directory"))
    # Rate-limit burst in one session, then a second session.
    for i in range(8):
        events.append(event(f"2026-12-03T09:0{i}:00-08:00", "s1", "exa.web_search_exa responded with HTTP 429 (rate limit)"))
    events.append(event("2026-12-04T09:00:00-08:00", "s2", "exa.web_search_exa responded with HTTP 429 (rate limit)"))
    # Two different JSON parsing failures that would be merged by a broad signature.
    events.append(event("2026-12-04T10:00:00-08:00", "s1", "JSONDecodeError: Expecting value: line 1 column 1 (char 0)"))
    events.append(event("2026-12-04T11:00:00-08:00", "s2", "JSONDecodeError: Extra data: line 1 column 4 (char 5)"))
    # A cause with a verified root cause and a fix, recurring across two sessions.
    for session in ("s4", "s5"):
        events.append(
            event(
                f"2026-12-05T12:00:00-08:00",
                session,
                "jq: command not found",
                root_cause="jq is not installed on the host",
                fix="install jq and verify one representative JSON pipeline",
            )
        )
    return events


class PapercutScanTests(unittest.TestCase):
    def test_unrelated_paths_are_not_grouped(self) -> None:
        _, report = run_scan(fixture_events(), "--days", "7", "--sessions-observed", "6", "--coverage", "complete")
        causes = [row["cause"] for row in report["recurring"] + report["single_session_bursts"]]
        self.assertTrue(any("/old/map.md" in cause for cause in causes))
        self.assertTrue(any("/tmp/other.txt" in cause for cause in causes))
        self.assertEqual(len([cause for cause in causes if "map.md" in cause]), 1)
        other = next(row for row in report["single_session_bursts"] if "/tmp/other.txt" in row["cause"])
        self.assertFalse(other["recurring"])

    def test_retry_burst_in_one_session_is_not_recurrence(self) -> None:
        _, report = run_scan(fixture_events(), "--days", "7", "--sessions-observed", "6", "--coverage", "complete")
        map_cause = next(row for row in report["recurring"] if "/old/map.md" in row["cause"])
        self.assertEqual(map_cause["sessions"], 2)
        self.assertEqual(map_cause["occurrences"], 6)

    def test_different_json_failures_are_separate(self) -> None:
        _, report = run_scan(fixture_events(), "--days", "7", "--sessions-observed", "6", "--coverage", "complete")
        json_rows = [row for row in report["single_session_bursts"] if row["signature"] == "json-parse"]
        self.assertEqual(len(json_rows), 2)
        self.assertNotEqual(json_rows[0]["cause"], json_rows[1]["cause"])

    def test_only_confirmed_root_cause_with_fix_is_actionable(self) -> None:
        _, report = run_scan(fixture_events(), "--days", "7", "--sessions-observed", "6", "--coverage", "complete")
        self.assertTrue(report["card_eligible"])
        self.assertEqual(len(report["actionable"]), 1)
        self.assertEqual(report["actionable"][0]["signature"], "cmd-missing")
        self.assertEqual(report["actionable"][0]["root_cause_status"], "confirmed")

    def test_insufficient_coverage_blocks_fix_card(self) -> None:
        _, report = run_scan(fixture_events(), "--days", "3", "--sessions-observed", "2", "--coverage", "partial")
        self.assertFalse(report["card_eligible"])
        self.assertEqual(report["actionable"], [])
        jq = next(row for row in report["recurring"] if row["signature"] == "cmd-missing")
        self.assertTrue(jq["blocked_by_coverage"])
        self.assertFalse(jq["actionable"])

    def test_noise_is_dropped(self) -> None:
        events = [
            event("2026-12-01T10:00:00-08:00", "s1", "total 12"),
            event("2026-12-01T10:01:00-08:00", "s1", "drwxr-xr-x 2 user user 4096 file"),
            event("2026-12-01T10:02:00-08:00", "s1", "jq: command not found"),
        ]
        _, report = run_scan(events, "--days", "7", "--sessions-observed", "6", "--coverage", "complete")
        self.assertEqual(report["counts"]["kept_events"], 1)
        self.assertEqual(report["counts"]["dropped_events"], 2)


if __name__ == "__main__":
    unittest.main()
