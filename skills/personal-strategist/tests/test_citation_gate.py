#!/usr/bin/env python3
"""Tests for the strategist citation gate (stdlib only)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "citation_gate.py"

RECORDS = """# Working record

## 3. INTENT

The owner wants fewer manual steps in the weekly review.

**Record A**

The onboarding page took 21 requests in nine days.

**Record B**

The weekly review still uses the retired path.

## 4. ACTIVITY

**Record C**

A separate activity record.
"""


def run_gate(draft: dict, extra: list[str] | None = None) -> tuple[int, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        sources = root / "sources"
        sources.mkdir()
        (sources / "records.md").write_text(RECORDS, encoding="utf-8")
        (sources / "analysis.md").write_text("The onboarding page took 21 requests in nine days.\n", encoding="utf-8")
        (root / "secret.md").write_text("The onboarding page took 21 requests in nine days.\n", encoding="utf-8")
        draft_path = root / "draft.json"
        draft_path.write_text(json.dumps(draft), encoding="utf-8")
        cmd = [sys.executable, str(SCRIPT), "--draft", str(draft_path), "--sources", str(sources), "--json"]
        if extra:
            cmd += extra
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    return proc.returncode, json.loads(proc.stdout)


def record_draft(**overrides) -> dict:
    draft = {
        "decision": "publish",
        "body": "I noticed that The onboarding page took 21 requests in nine days. Compare https://example.com/report.",
        "novelty_claim": "The onboarding page took 21 requests in nine days.",
        "citations": [
            {
                "quote": "The onboarding page took 21 requests in nine days.",
                "source_file": "records.md",
                "record_id": "**Record A**",
            }
        ],
    }
    draft.update(overrides)
    return draft


class CitationGateTests(unittest.TestCase):
    def test_record_level_citation_passes(self) -> None:
        code, result = run_gate(record_draft())
        self.assertEqual(code, 0)
        self.assertEqual(result["preflight"], "PASS")
        self.assertEqual(result["locator_modes"], ["record"])

    def test_section_level_citation_passes_with_corrected_locator(self) -> None:
        quote = "The weekly review still uses the retired path."
        draft = {
            "decision": "publish",
            "body": f"I noticed that {quote} Compare https://example.com/report.",
            "novelty_claim": quote,
            "citations": [{"quote": quote, "source_file": "records.md", "record_id": "## 3. INTENT"}],
        }
        code, result = run_gate(draft)
        self.assertEqual(code, 0)
        self.assertEqual(result["preflight"], "PASS")
        self.assertEqual(result["locator_modes"], ["section"])

    def test_skip_does_not_require_citations(self) -> None:
        code, result = run_gate({"decision": "skip", "body": "", "novelty_claim": "", "citations": []})
        self.assertEqual(code, 0)
        self.assertEqual(result["preflight"], "N/A")

    def test_quote_not_in_source_rejects(self) -> None:
        draft = record_draft()
        draft["citations"][0]["quote"] = "The onboarding page took 37 requests in nine days."
        code, result = run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any("quote_not_found_in_file" in failure for failure in result["failures"]))

    def test_unsupported_numeral_rejects(self) -> None:
        draft = record_draft()
        draft["novelty_claim"] = "The onboarding page took 37 requests in nine days."
        code, result = run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any("numeral_not_in_cited_record:37" in failure for failure in result["failures"]))

    def test_derived_source_rejects(self) -> None:
        draft = record_draft()
        draft["citations"][0]["source_file"] = "analysis.md"
        code, result = run_gate(draft, ["--derived", "analysis.md"])
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:source_is_derived_dossier", result["failures"])

    def test_source_outside_root_rejects(self) -> None:
        draft = record_draft()
        draft["citations"][0]["source_file"] = "../secret.md"
        code, result = run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:source_file_not_found_or_outside_sources", result["failures"])

    def test_body_without_external_url_rejects(self) -> None:
        draft = record_draft()
        draft["body"] = "I noticed that The onboarding page took 21 requests in nine days."
        code, result = run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("body_has_no_external_url", result["failures"])

    def test_quote_must_appear_in_body(self) -> None:
        draft = record_draft()
        draft["body"] = "A different note. https://example.com/report"
        code, result = run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any("quote_not_in_body" in failure for failure in result["failures"]))


if __name__ == "__main__":
    unittest.main()
