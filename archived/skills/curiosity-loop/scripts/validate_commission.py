#!/usr/bin/env python3
"""Form-contract validator for the curiosity loop's Stage A commission.

RSI v1 shipped the Stage A form change (belief / move condition / disconfirming
finding / non-coverage) as a *form contract*. The artifact changed in 6/6 vs
2/5 cases, but no quality improvement was established: the judged result was
not validated, and the judge failed predictive validity against real decisions.
This validator therefore checks FORM ONLY. Passing it does not mean the
question is good.

Commission JSON:

{
  "question": "...",
  "lens": "strategy|inspiration|cross-domain|artifact",
  "application_context": "...",
  "belief_or_decision": "...",
  "move_condition": "...",
  "disconfirming_finding": "...",
  "closest_prior": "...",
  "difference_from_prior": "...",
  "boundaries": "...",
  "deliverable": "..."
}

Exit codes: 0 = form complete, 1 = form incomplete, 2 = bad input.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

FIELDS = {
    "question": 20,
    "application_context": 20,
    "belief_or_decision": 20,
    "move_condition": 20,
    "disconfirming_finding": 20,
    "closest_prior": 10,
    "difference_from_prior": 10,
    "boundaries": 10,
    "deliverable": 10,
}
LENSES = {"strategy", "inspiration", "cross-domain", "artifact"}


def validate(commission: dict) -> dict:
    failures: list[str] = []
    if not isinstance(commission, dict):
        return {"ok": False, "failures": ["commission_not_an_object"], "fields": {}}
    lens = str(commission.get("lens") or "").strip().lower()
    if lens not in LENSES:
        failures.append(f"lens_invalid:{lens or 'missing'}")
    rows = {}
    for field, minimum in FIELDS.items():
        value = str(commission.get(field) or "").strip()
        ok = len(value) >= minimum
        rows[field] = {"chars": len(value), "minimum": minimum, "ok": ok}
        if not ok:
            failures.append(f"field_missing_or_too_short:{field}")
    return {"ok": not failures, "failures": failures, "lens": lens, "fields": rows}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate the Stage A commission form contract.")
    parser.add_argument("--commission", required=True, help="commission JSON")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    try:
        commission = json.loads(Path(args.commission).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"validate_commission: cannot read commission: {exc}", file=sys.stderr)
        return 2

    result = validate(commission)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print("FORM PASS" if result["ok"] else "FORM FAIL")
        for failure in result["failures"]:
            print(f"  - {failure}")
        print("This checks form only. It does not validate the question's quality.")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
