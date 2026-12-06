#!/usr/bin/env python3
"""Tests for the Quick Wins deterministic attention floor (stdlib only).

D3: the same candidate must produce the same attention verdict on every run.
These tests pin the decision tree, the invalid-record failures, and the
byte-identical output of repeated runs on one record.
"""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

SKILL = Path(__file__).resolve().parents[1]
SCRIPT = SKILL / "scripts" / "attention_floor.py"

OVERDUE_CONTRACT = {
    "schema_version": 1,
    "candidate_id": "overdue-contract-2026-12-05",
    "persona": "small business owner",
    "title": "Collect the overdue balance on the expired contract",
    "human_action": "Decide whether to waive the late fee and write the customer reply.",
    "human_action_kind": "production",
    "agent_can_start_without_human": "no",
    "approval_needs_human_only_information": "n/a",
    "evidence": {
        "agent_can_start_without_human": (
            "The concession, and therefore the message, depends on the owner's read of the "
            "relationship; the agent cannot pick it from any readable source."
        ),
        "human_action_kind": (
            "The owner writes the reply in their own words. A draft from the agent would still "
            "be rewritten before it is sent."
        ),
        "approval_needs_human_only_information": "No approval is reached; the candidate fails Q1 and Q2.",
    },
}

APPROVAL_CASE = {
    "schema_version": 1,
    "candidate_id": "signup-form-2026-12-05",
    "persona": "newsletter author",
    "title": "Attach the existing welcome sequence to the signup form",
    "human_action": "Approve the form change the agent prepared and verified in staging.",
    "human_action_kind": "approval",
    "agent_can_start_without_human": "yes",
    "approval_needs_human_only_information": "no",
    "evidence": {
        "agent_can_start_without_human": "The form, the list and the sequence were read from the live site.",
        "human_action_kind": "One approval; the agent built and tested the change.",
        "approval_needs_human_only_information": "Nothing is needed beyond a yes.",
    },
}

CHOICE_CASE = dict(APPROVAL_CASE, **{
    "candidate_id": "pricing-copy-2026-12-05",
    "human_action": "Choose between the two headline options the agent prepared.",
    "human_action_kind": "choice",
    "approval_needs_human_only_information": "yes",
    "evidence": dict(APPROVAL_CASE["evidence"], **{
        "human_action_kind": "One choice between two named, already-drafted options.",
        "approval_needs_human_only_information": "Which wording matches their voice is only in their head.",
    }),
})


def run_record(record: dict | str) -> tuple[int, dict | None, str]:
    payload = record if isinstance(record, str) else json.dumps(record)
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--record", "-"],
        input=payload, capture_output=True, text=True, check=False,
    )
    try:
        parsed = json.loads(proc.stdout)
    except json.JSONDecodeError:
        parsed = None
    return proc.returncode, parsed, proc.stdout


class AttentionFloorTests(unittest.TestCase):
    def test_production_work_fails_the_floor(self) -> None:
        code, result, _ = run_record(OVERDUE_CONTRACT)
        self.assertEqual(code, 20)
        self.assertEqual(result["attention"], 3)
        self.assertEqual(result["floor"], "fail")
        self.assertEqual(result["verdict"], "not_cardable")
        self.assertEqual(result["decision_path"], ["Q1=no"])

    def test_one_approval_passes(self) -> None:
        code, result, _ = run_record(APPROVAL_CASE)
        self.assertEqual(code, 0)
        self.assertEqual(result["attention"], 1)
        self.assertEqual(result["reason"], "one_approval")
        self.assertEqual(result["decision_path"], ["Q1=yes", "Q2=approval", "Q3=no"])

    def test_one_choice_with_private_information_passes(self) -> None:
        code, result, _ = run_record(CHOICE_CASE)
        self.assertEqual(code, 0)
        self.assertEqual(result["attention"], 2)
        self.assertEqual(result["reason"], "one_decision_plus_input")

    def test_a_task_fails_even_without_prework(self) -> None:
        record = dict(APPROVAL_CASE, human_action_kind="task", approval_needs_human_only_information="n/a")
        code, result, _ = run_record(record)
        self.assertEqual(code, 20)
        self.assertEqual(result["attention"], 3)
        self.assertEqual(result["reason"], "human_does_the_work")

    def test_no_human_action_is_not_a_quick_win(self) -> None:
        record = dict(APPROVAL_CASE, human_action_kind="none", approval_needs_human_only_information="n/a")
        code, result, _ = run_record(record)
        self.assertEqual(code, 20)
        self.assertEqual(result["reason"], "no_human_action")

    def test_human_work_before_the_agent_can_start_fails(self) -> None:
        record = dict(APPROVAL_CASE, agent_can_start_without_human="no",
                      approval_needs_human_only_information="n/a")
        code, result, _ = run_record(record)
        self.assertEqual(code, 20)
        self.assertEqual(result["reason"], "human_work_before_agent_can_start")

    def test_contradictory_answer_sets_are_rejected_not_scored(self) -> None:
        # "approval" with Q3 unanswered-vs-required.
        bad = dict(APPROVAL_CASE, approval_needs_human_only_information="n/a")
        code, result, _ = run_record(bad)
        self.assertEqual(code, 2)
        self.assertEqual(result["error"], "invalid_record")
        # A failing kind must not carry a Q3 answer that could rescue it.
        bad = dict(APPROVAL_CASE, human_action_kind="task", approval_needs_human_only_information="no")
        code, result, _ = run_record(bad)
        self.assertEqual(code, 2)
        self.assertIn("n/a", result["detail"])

    def test_missing_evidence_is_rejected(self) -> None:
        record = json.loads(json.dumps(APPROVAL_CASE))
        del record["evidence"]["human_action_kind"]
        code, result, _ = run_record(record)
        self.assertEqual(code, 2)
        self.assertIn("evidence.human_action_kind", result["detail"])

    def test_unknown_kind_is_rejected(self) -> None:
        code, result, _ = run_record(dict(APPROVAL_CASE, human_action_kind="vibes"))
        self.assertEqual(code, 2)
        self.assertIn("human_action_kind", result["detail"])

    def test_repeated_runs_are_byte_identical(self) -> None:
        outputs = set()
        for _ in range(25):
            code, result, stdout = run_record(OVERDUE_CONTRACT)
            self.assertEqual(code, 20)
            outputs.add(stdout)
        self.assertEqual(len(outputs), 1, "one record, one output — no drift across runs")

    def test_fingerprint_depends_on_the_record_not_the_run(self) -> None:
        _, first, _ = run_record(OVERDUE_CONTRACT)
        _, second, _ = run_record(OVERDUE_CONTRACT)
        _, other, _ = run_record(APPROVAL_CASE)
        self.assertEqual(first["fingerprint"], second["fingerprint"])
        self.assertNotEqual(first["fingerprint"], other["fingerprint"])
        self.assertEqual(first["attention"], second["attention"])


if __name__ == "__main__":
    unittest.main()
