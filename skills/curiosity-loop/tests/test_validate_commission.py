#!/usr/bin/env python3
"""Tests for the Stage A form-contract validator (stdlib only)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "validate_commission.py"

VALID = {
    "question": "Under what conditions does a two-stage research loop outperform a single research pass?",
    "lens": "cross-domain",
    "application_context": "A daily research workflow that commissions one question and answers it in a separate context.",
    "belief_or_decision": "The current one-stage design assumes the researcher can select and answer the same question well.",
    "move_condition": "If independent research produces materially different findings when the selector's reasoning is hidden, the two-stage design should be kept.",
    "disconfirming_finding": "Evidence that separate research contexts produce the same or worse findings than a single context would weaken the design.",
    "closest_prior": "A prior note argued that question selection and research execution should be separated.",
    "difference_from_prior": "This asks for measured outcomes of the separation rather than repeating the design argument.",
    "boundaries": "Focus on public evaluations and published ablations, not vendor marketing.",
    "deliverable": "A verified finding with examples, mechanism, limitations, and implications.",
}


def run(commission: dict) -> tuple[int, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "commission.json"
        path.write_text(json.dumps(commission), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--commission", str(path), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
    return proc.returncode, json.loads(proc.stdout)


class CommissionValidatorTests(unittest.TestCase):
    def test_complete_commission_passes_form(self) -> None:
        code, result = run(VALID)
        self.assertEqual(code, 0)
        self.assertTrue(result["ok"])

    def test_missing_belief_fails(self) -> None:
        broken = dict(VALID)
        broken["belief_or_decision"] = ""
        code, result = run(broken)
        self.assertEqual(code, 1)
        self.assertTrue(any("belief_or_decision" in failure for failure in result["failures"]))

    def test_missing_move_condition_fails(self) -> None:
        broken = dict(VALID)
        broken["move_condition"] = "It would be useful."
        code, result = run(broken)
        self.assertEqual(code, 1)
        self.assertTrue(any("move_condition" in failure for failure in result["failures"]))

    def test_missing_disconfirmation_fails(self) -> None:
        broken = dict(VALID)
        broken["disconfirming_finding"] = ""
        code, result = run(broken)
        self.assertEqual(code, 1)
        self.assertTrue(any("disconfirming_finding" in failure for failure in result["failures"]))

    def test_invalid_lens_fails(self) -> None:
        broken = dict(VALID)
        broken["lens"] = "generic"
        code, result = run(broken)
        self.assertEqual(code, 1)
        self.assertTrue(any("lens_invalid" in failure for failure in result["failures"]))


if __name__ == "__main__":
    unittest.main()
