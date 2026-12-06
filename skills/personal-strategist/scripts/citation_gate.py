#!/usr/bin/env python3
"""Deterministic citation gate for the personal-strategist workflow.

This is the portable form of the one component Orbit RSI v1 proved out
deterministically: a draft cannot publish unless its citation records resolve
and its quoted material is actually present in the source it names. The gate
also carries the corrected locator rule from RSI v1: `record_id` may resolve to
the containing record OR to an enclosing section. The tighter rule produced
false negatives on every section-level citation.

It checks:
  1. each `source_file` resolves inside the sources directory and is not a
     derived/analysis file;
  2. each `quote` is verbatim in that file (whitespace-normalised);
  3. each `record_id` occurs in the file, and the quote lies inside either the
     record block or the enclosing heading section;
  4. every numeral in `novelty_claim` appears in a cited record or quote;
  5. each citation's quote appears in the draft `body`;
  6. the `body` contains at least one external http(s) URL.

It cannot check the one-sentence gap, novelty, or whether the recommendation is
any good. Those are review questions. Do not describe this gate as checking
them.

Draft JSON:

{
  "decision": "publish" | "skip",
  "body": "...",
  "novelty_claim": "...",
  "citations": [
    {"quote": "...", "source_file": "records.md", "record_id": "## 3. INTENT"}
  ]
}

Usage:
  citation_gate.py --draft draft.json --sources notes/
  citation_gate.py --draft draft.json --sources notes/ --derived analysis.md --json

Exit codes: 0 = pass (or skip), 1 = reject, 2 = bad input/config.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

MIN_QUOTE_CHARS = 12
HEADING_RE = re.compile(r"^(#{1,6})\s+\S")
BOLD_HEADER_RE = re.compile(r"^\*\*[^*]+\*\*\s*$")
NUMERAL_RE = re.compile(r"(?<![\w.])(\d+(?:\.\d+)?%?)(?![\w])")
URL_RE = re.compile(r"https?://[^\s)>\]]+")


def normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def resolve_source(root: Path, rel: str) -> Path | None:
    if not rel:
        return None
    try:
        root_resolved = root.resolve()
        candidate = (root_resolved / rel).resolve()
        if candidate != root_resolved and root_resolved not in candidate.parents:
            return None
        if not candidate.is_file():
            return None
        return candidate
    except (OSError, ValueError):
        return None


def locate_quote(quote_norm: str, lines: list[str]) -> list[int]:
    """Return the smallest line span covered by a verbatim quote match."""
    norm_lines = [normalize_ws(line) for line in lines]
    best: list[int] | None = None
    for start in range(len(lines)):
        acc = ""
        for end in range(start, len(lines)):
            acc = (acc + " " + norm_lines[end]).strip()
            if quote_norm in acc:
                span = list(range(start, end + 1))
                if best is None or len(span) < len(best):
                    best = span
                break
            if len(acc) > len(quote_norm) + 400:
                break
    return best or []


def record_block(lines: list[str], start: int) -> tuple[int, int]:
    """The block a record owns: until the next heading, rule, or bold header."""
    end = len(lines) - 1
    for idx in range(start + 1, len(lines)):
        stripped = lines[idx].strip()
        if HEADING_RE.match(stripped) or stripped in {"---", "***", "___"} or BOLD_HEADER_RE.match(stripped):
            end = idx - 1
            break
    return start, end


def heading_section(lines: list[str], index: int) -> tuple[int, int] | None:
    """The section owned by a heading at `index`, including its subsections."""
    match = HEADING_RE.match(lines[index].strip())
    if not match:
        return None
    level = len(match.group(1))
    end = len(lines) - 1
    for idx in range(index + 1, len(lines)):
        nxt = HEADING_RE.match(lines[idx].strip())
        if nxt and len(nxt.group(1)) <= level:
            end = idx - 1
            break
    return index, end


def extract_numerals(claim: str) -> list[str]:
    seen: list[str] = []
    for match in NUMERAL_RE.finditer(claim or ""):
        token = match.group(1)
        if token not in seen:
            seen.append(token)
    return seen


def verify_citation(citation: dict, sources_root: Path, derived: set[str]) -> dict:
    citation = citation if isinstance(citation, dict) else {}
    quote = str(citation.get("quote") or "")
    source_file = str(citation.get("source_file") or "")
    record_id = str(citation.get("record_id") or "")
    result = {
        "quote": quote,
        "source_file": source_file,
        "record_id": record_id,
        "source_file_resolved": None,
        "quote_found": False,
        "locator_mode": None,
        "ok": False,
        "failures": [],
        "record_text": "",
    }

    resolved = resolve_source(sources_root, source_file)
    if resolved is None:
        result["failures"].append("source_file_not_found_or_outside_sources")
        return result
    rel = resolved.relative_to(sources_root.resolve()).as_posix()
    result["source_file_resolved"] = rel
    if rel in derived or resolved.name in derived:
        result["failures"].append("source_is_derived_dossier")
        return result

    lines = resolved.read_text(encoding="utf-8", errors="replace").splitlines()
    quote_norm = normalize_ws(quote)
    if len(quote_norm) < MIN_QUOTE_CHARS or not re.search(r"[A-Za-z]", quote_norm):
        result["failures"].append("quote_too_short")
        return result

    quote_lines = locate_quote(quote_norm, lines)
    result["quote_found"] = bool(quote_lines)
    if not quote_lines:
        result["failures"].append("quote_not_found_in_file")
        return result

    record_norm = normalize_ws(record_id)
    if not record_norm:
        result["failures"].append("record_id_missing")
        return result
    starts = [idx for idx, line in enumerate(lines) if record_norm in normalize_ws(line)]
    if not starts:
        result["failures"].append("record_id_not_found_in_file")
        return result

    for start in starts:
        block = record_block(lines, start)
        section = heading_section(lines, start)
        for mode, span in (("record", block), ("section", section)):
            if span and all(span[0] <= q <= span[1] for q in quote_lines):
                result["locator_mode"] = mode
                result["record_text"] = "\n".join(lines[span[0] : span[1] + 1])
                result["ok"] = True
                return result

    result["failures"].append("quote_not_in_cited_record_or_section")
    return result


def audit_draft(draft: dict, sources_root: Path, derived: set[str]) -> dict:
    draft = draft if isinstance(draft, dict) else {}
    decision = str(draft.get("decision") or "publish").lower()
    body = str(draft.get("body") or "")
    claim = str(draft.get("novelty_claim") or "")
    citations_in = draft.get("citations") or []
    if isinstance(citations_in, dict):
        citations_in = [citations_in]
    if not isinstance(citations_in, list):
        citations_in = []

    citations = [verify_citation(c, sources_root, derived) for c in citations_in]
    valid = [c for c in citations if c["ok"]]
    body_norm = normalize_ws(body)
    numerals = extract_numerals(claim)
    numeral_rows = []
    for token in numerals:
        supporting = [
            idx
            for idx, citation in enumerate(valid)
            if token in normalize_ws(citation["record_text"]) or token in normalize_ws(citation["quote"])
        ]
        numeral_rows.append({"token": token, "supported_by": supporting, "ok": bool(supporting)})

    quote_in_body = [
        {
            "index": idx,
            "ok": normalize_ws(citation["quote"]) in body_norm,
            "failure": None if normalize_ws(citation["quote"]) in body_norm else "quote_not_in_body",
        }
        for idx, citation in enumerate(citations)
    ]
    has_external_url = bool(URL_RE.search(body))

    failures: list[str] = []
    for idx, citation in enumerate(citations):
        failures += [f"citation[{idx}]:{reason}" for reason in citation["failures"]]
    failures += [f"numeral_not_in_cited_record:{row['token']}" for row in numeral_rows if not row["ok"]]
    failures += [f"citation[{row['index']}]:quote_not_in_body" for row in quote_in_body if not row["ok"]]
    if not has_external_url:
        failures.append("body_has_no_external_url")

    if decision == "skip":
        preflight = "N/A"
    else:
        preflight = (
            "PASS"
            if (claim.strip() and citations and len(valid) == len(citations)
                and all(row["ok"] for row in numeral_rows)
                and all(row["ok"] for row in quote_in_body)
                and has_external_url)
            else "REJECT"
        )
    return {
        "decision": decision,
        "preflight": preflight,
        "n_citations": len(citations),
        "n_valid_citations": len(valid),
        "locator_modes": [c["locator_mode"] for c in citations],
        "claim_numerals": numeral_rows,
        "quote_in_body": quote_in_body,
        "has_external_url": has_external_url,
        "failures": failures,
        "citations": citations,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic citation gate for strategist drafts.")
    parser.add_argument("--draft", required=True, help="draft JSON")
    parser.add_argument("--sources", required=True, help="directory of source records")
    parser.add_argument("--derived", action="append", default=[], help="derived file name to refuse (repeatable)")
    parser.add_argument("--json", action="store_true", help="emit JSON")
    args = parser.parse_args(argv)

    try:
        draft = json.loads(Path(args.draft).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"citation_gate: cannot read draft: {exc}", file=sys.stderr)
        return 2
    sources = Path(args.sources)
    if not sources.is_dir():
        print(f"citation_gate: sources directory not found: {sources}", file=sys.stderr)
        return 2

    result = audit_draft(draft, sources, set(args.derived))
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"{result['preflight']}: {result['n_valid_citations']}/{result['n_citations']} citations valid")
        for failure in result["failures"]:
            print(f"  - {failure}")
        for citation in result["citations"]:
            if citation["ok"]:
                print(f"  ok [{citation['locator_mode']}] {citation['record_id']} in {citation['source_file']}")
    return 0 if result["preflight"] in {"PASS", "N/A"} else 1


if __name__ == "__main__":
    sys.exit(main())
