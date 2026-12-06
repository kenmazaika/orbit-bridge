#!/usr/bin/env python3
"""Tests for the Quick Wins per-day cap and retry guard (stdlib only)."""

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
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "sent"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-2", "--json"]
            )
        self.assertEqual(code, 11)
        self.assertEqual(result["decision"], "held")

    def test_same_key_is_duplicate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "sent"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 10)
        self.assertEqual(result["decision"], "duplicate")

    def test_intent_forces_reconcile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "intent"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 12)
        self.assertEqual(result["decision"], "reconcile")

    def test_sent_wins_over_a_later_intent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "sent"])
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "intent"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 10)
        self.assertEqual(result["decision"], "duplicate")

    def test_failed_send_can_retry_the_same_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "failed"])
            code, result, _ = run(
                ["check", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--json"]
            )
        self.assertEqual(code, 0)
        self.assertEqual(result["decision"], "allow")

    def test_next_day_is_allowed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "quickwins.json"
            run(["record", "--state", str(state), "--date", "2026-12-05", "--key", "qw-1", "--status", "sent"])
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
