#!/usr/bin/env python3
"""Deterministic attention floor for the Quick Wins workflow.

The rubric used to leave "human attention (inverted)" to the model's judgment on
a 1-5 scale. The same candidate could then score 2 in one run and 3 in another,
which flips the floor (<=2) while the weighted total barely moves — the drift the
Day-2 review recorded as D3 (82/rejected vs 81/carded on one candidate).

This script replaces that number with three recorded facts about the candidate.
The facts are written into the candidate's run record once; the floor is then a
pure function of that record. The same record always produces the same verdict,
the same exit code, and the same fingerprint.

The three questions (each recorded with the evidence that answers it):

  Q1  Can the agent start and finish the work without the human doing anything
      first (no research, drafting, data-gathering or waiting on the human)?
  Q2  Is the human's one step an approval or a choice between options the agent
      prepared — not a task, and not producing content?
  Q3  Does that approval need a fact or preference only the human holds?

Decision tree:

  Q1 = no                 -> attention 3 -> floor FAIL
  Q2 = task/production    -> attention 3 -> floor FAIL
  Q2 = none               -> attention 3 -> floor FAIL (the agent could do it)
  Q2 = approval/choice
      Q3 = yes            -> attention 2 -> floor PASS
      Q3 = no             -> attention 1 -> floor PASS

Exit codes: 0 floor passed, 20 floor failed, 2 the record is invalid.

Usage:
  python3 scripts/attention_floor.py --record run/02-attention.json
  python3 scripts/attention_floor.py --record - < record.json

Record shape (all fields required; `evidence` keys correspond to the question):

{
  "schema_version": 1,
  "candidate_id": "overdue-contract-2026-12-05",
  "persona": "small business owner",
  "title": "Collect the overdue contract balance",
  "human_action": "Decide whether to waive the late fee, then write the reply.",
  "human_action_kind": "production",          // approval | choice | task | production | none
  "agent_can_start_without_human": "no",      // yes | no
  "approval_needs_human_only_information": "n/a",  // yes | no | n/a (n/a only when Q1/Q2 fail)
  "evidence": {
    "agent_can_start_without_human": "The owner must decide the concession first.",
    "human_action_kind": "The owner writes the customer reply; the agent may only draft.",
    "approval_needs_human_only_information": "No approval is reached."
  }
}
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys

SCHEMA_VERSION = 1
KINDS = {"approval", "choice", "task", "production", "none"}
APPROVAL_KINDS = {"approval", "choice"}
YES_NO = {"yes", "no"}

QUESTIONS = {
    "agent_can_start_without_human": (
        "Q1: Can the agent start and finish the work without the human doing anything first "
        "(no research, drafting, data-gathering, or waiting on the human)?"
    ),
    "human_action_kind": (
        "Q2: Is the human's one step an approval or a choice between options the agent prepared "
        "(approval | choice), rather than a task or producing content (task | production)?"
    ),
    "approval_needs_human_only_information": (
        "Q3: Does that approval need a fact or preference only the human holds?"
    ),
}

MAX_TEXT = 400


class InvalidRecord(Exception):
    pass


def _text(record: dict, key: str, field: str) -> str:
    value = record.get(key)
    if not isinstance(value, str) or not value.strip():
        raise InvalidRecord(f"{field} must be a non-empty string")
    if len(value) > MAX_TEXT:
        raise InvalidRecord(f"{field} is longer than {MAX_TEXT} characters")
    return value.strip()


def validate(record: dict) -> dict:
    if not isinstance(record, dict):
        raise InvalidRecord("record must be a JSON object")
    if record.get("schema_version") != SCHEMA_VERSION:
        raise InvalidRecord(f"schema_version must be {SCHEMA_VERSION}")
    kind = record.get("human_action_kind")
    if kind not in KINDS:
        raise InvalidRecord(f"human_action_kind must be one of {sorted(KINDS)}")
    start = record.get("agent_can_start_without_human")
    if start not in YES_NO:
        raise InvalidRecord("agent_can_start_without_human must be yes or no")
    needs = record.get("approval_needs_human_only_information")
    if needs not in YES_NO | {"n/a"}:
        raise InvalidRecord("approval_needs_human_only_information must be yes, no, or n/a")
    evidence = record.get("evidence")
    if not isinstance(evidence, dict):
        raise InvalidRecord("evidence must be an object with one entry per question")
    cleaned_evidence = {}
    for key in QUESTIONS:
        cleaned_evidence[key] = _text(evidence, key, f"evidence.{key}")

    # Consistency, not judgment: the recorded kind and the recorded Q3 answer
    # must be able to coexist. A record that says "approval" while the human
    # action is "write the reply" would let a model smuggle a 3 into a 1.
    if kind in APPROVAL_KINDS and needs == "n/a" and start != "no":
        raise InvalidRecord("approval_needs_human_only_information must be yes or no for an approval/choice")
    if (start == "no" or kind not in APPROVAL_KINDS) and needs != "n/a":
        raise InvalidRecord(
            "approval_needs_human_only_information must be n/a when the candidate already fails Q1 or Q2"
        )

    return {
        "schema_version": SCHEMA_VERSION,
        "candidate_id": _text(record, "candidate_id", "candidate_id"),
        "persona": _text(record, "persona", "persona"),
        "title": _text(record, "title", "title"),
        "human_action": _text(record, "human_action", "human_action"),
        "human_action_kind": kind,
        "agent_can_start_without_human": start,
        "approval_needs_human_only_information": needs,
        "evidence": cleaned_evidence,
    }


def evaluate(record: dict) -> dict:
    """Pure function: the whole verdict comes from the recorded facts."""
    if record["agent_can_start_without_human"] == "no":
        attention, verdict, reason, path = 3, "fail", "human_work_before_agent_can_start", ["Q1=no"]
    elif record["human_action_kind"] in {"task", "production"}:
        attention, verdict, reason, path = 3, "fail", "human_does_the_work", ["Q1=yes", f"Q2={record['human_action_kind']}"]
    elif record["human_action_kind"] == "none":
        attention, verdict, reason, path = 3, "fail", "no_human_action", ["Q1=yes", "Q2=none"]
    elif record["approval_needs_human_only_information"] == "yes":
        attention, verdict, reason, path = 2, "pass", "one_decision_plus_input", ["Q1=yes", "Q2=approval", "Q3=yes"]
    else:
        attention, verdict, reason, path = 1, "pass", "one_approval", ["Q1=yes", "Q2=approval", "Q3=no"]

    fingerprint_source = json.dumps({
        "candidate_id": record["candidate_id"],
        "persona": record["persona"],
        "human_action": record["human_action"],
        "human_action_kind": record["human_action_kind"],
        "agent_can_start_without_human": record["agent_can_start_without_human"],
        "approval_needs_human_only_information": record["approval_needs_human_only_information"],
        "evidence": record["evidence"],
    }, sort_keys=True, separators=(",", ":"))
    fingerprint = "sha256:" + hashlib.sha256(fingerprint_source.encode("utf-8")).hexdigest()

    return {
        "schema_version": SCHEMA_VERSION,
        "candidate_id": record["candidate_id"],
        "attention": attention,
        "floor": verdict,           # pass | fail
        "verdict": "cardable" if verdict == "pass" else "not_cardable",
        "reason": reason,
        "decision_path": path,
        "questions": [
            {"id": "Q1", "question": QUESTIONS["agent_can_start_without_human"],
             "answer": record["agent_can_start_without_human"],
             "evidence": record["evidence"]["agent_can_start_without_human"]},
            {"id": "Q2", "question": QUESTIONS["human_action_kind"],
             "answer": record["human_action_kind"],
             "evidence": record["evidence"]["human_action_kind"]},
            {"id": "Q3", "question": QUESTIONS["approval_needs_human_only_information"],
             "answer": record["approval_needs_human_only_information"],
             "evidence": record["evidence"]["approval_needs_human_only_information"]},
        ],
        "fingerprint": fingerprint,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic Quick Wins attention floor.")
    parser.add_argument("--record", required=True, help="candidate attention record (JSON file, or - for stdin)")
    args = parser.parse_args(argv)

    try:
        if args.record == "-":
            raw = sys.stdin.read()
        else:
            with open(args.record, encoding="utf-8") as handle:
                raw = handle.read()
        record = json.loads(raw)
    except (OSError, json.JSONDecodeError) as exc:
        sys.stdout.write(json.dumps({"error": "record_unreadable", "detail": exc.__class__.__name__}) + "\n")
        return 2

    try:
        result = evaluate(validate(record))
    except InvalidRecord as exc:
        sys.stdout.write(json.dumps({"error": "invalid_record", "detail": str(exc)}) + "\n")
        return 2

    sys.stdout.write(json.dumps(result, indent=2, sort_keys=True) + "\n")
    return 0 if result["floor"] == "pass" else 20


if __name__ == "__main__":
    raise SystemExit(main())
