#!/usr/bin/env python3
"""Tests for the Quick Wins per-day cap, retry guard and destination states (stdlib only).

The state names are the Day 2 D4 fix: a local outbox write is `written-to-outbox`, and only
a product read-back can produce `delivered-to-feed` / `delivered-to-inbox`. `sent` is
rejected and legacy `sent` rows are unverified.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "quickwins_guard.py"


def run(args: list[str]) -> tuple[int, dict | None, str]:
    proc = subprocess.run([sys.executable, str(SCRIPT)] + args, capture_output=True, text=True, check=False)
    payload = None
    if "--json" in args:
        try:
            payload = json.loads(proc.stdout)
        except json.JSONDecodeError:
            payload = None
    return proc.returncode, payload, proc.stderr


def record(state: Path, key: str, status: str, date: str = "2026-12-05", extra: list[str] | None = None):
    return run(["record", "--state", str(state), "--date", date, "--key", key, "--status", status]
               + (extra or []))


class QuickWinsGuardTests(unittest.TestCase):
    def test_first_send_is_allowed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 0)
        self.assertEqual(result["decision"], "allow")

    def test_second_card_same_day_is_held(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "delivered-to-inbox", extra=["--destination-id", "itm_1"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-2", "--json"]
            )
        self.assertEqual(code, 11)
        self.assertEqual(result["decision"], "held")

    def test_same_key_is_duplicate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "delivered-to-feed", extra=["--destination-id", "dsp_1"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 10)
        self.assertEqual(result["decision"], "duplicate")

    def test_intent_forces_reconcile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "intent")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 12)
        self.assertEqual(result["decision"], "reconcile")

    def test_outbox_only_write_forces_reconcile_and_is_not_a_delivery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            made = record(state, "qw-1", "written-to-outbox", extra=["--note", "outbox/qw-1.json", "--json"])
            self.assertEqual(made[0], 0)
            self.assertEqual(made[1]["status"], "written-to-outbox")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 12)
        self.assertEqual(result["decision"], "reconcile")

    def test_delivered_without_a_destination_id_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            code, _, err = record(state, "qw-1", "delivered-to-feed")
            self.assertNotEqual(code, 0)
            self.assertIn("destination-id", err)
            self.assertFalse(state.exists(), "a refused record must not write the ledger")

    def test_sent_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            code, _, err = record(state, "qw-1", "sent", extra=["--destination-id", "dsp_1"])
            self.assertNotEqual(code, 0)
            self.assertIn("not a destination state", err)

    def test_legacy_sent_row_is_unverified(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            state.write_text(json.dumps({"schema_version": 1, "sends": [
                {"date": "2026-12-05", "key": "qw-1", "status": "sent", "note": "wrote local outbox"}
            ]}), encoding="utf-8")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 12)
        self.assertEqual(result["decision"], "reconcile")

    def test_delivered_wins_over_a_later_intent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "delivered-to-feed", extra=["--destination-id", "dsp_1"])
            record(state, "qw-1", "intent")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 10)
        self.assertEqual(result["decision"], "duplicate")

    def test_failed_send_can_retry_the_same_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "delivery-failed")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 0)
        self.assertEqual(result["decision"], "allow")

    def test_held_state_does_not_consume_the_slot(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "held", extra=["--note", "duplicate of open card"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-2", "--json"]
            )
        self.assertEqual(code, 0)
        self.assertEqual(result["decision"], "allow")

    def test_next_day_is_allowed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            record(state, "qw-1", "delivered-to-inbox", extra=["--destination-id", "itm_1"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-06", "--key", "qw-2", "--json"]
            )
        self.assertEqual(code, 0)
        self.assertEqual(result["decision"], "allow")

    def test_corrupt_state_denies_send(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            state.write_text("{not json", encoding="utf-8")
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 13)
        self.assertEqual(result["decision"], "denied")


if __name__ == "__main__":
    unittest.main()
