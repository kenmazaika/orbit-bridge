#!/usr/bin/env python3
"""Tests for the strategist citation gate (stdlib only).

Every resolution test runs against a local stub resolver over HTTP, so the
suite is deterministic and offline. `--doi-base` is always pointed at the stub;
nothing here depends on doi.org being reachable.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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

GOOD_DOI = "10.9999/good"
OTHER_DOI = "10.9999/other"
MISSING_DOI = "10.9999/missing"
SLOW_DOI = "10.9999/slow"
BOOM_DOI = "10.9999/boom"
NO_TITLE_DOI = "10.9999/no-title"


class StubResolverHandler(BaseHTTPRequestHandler):
    """A tiny stand-in for doi.org's content negotiation."""

    def log_message(self, *args):  # keep the test output clean
        pass

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the client timed out first; that is the case under test

    def _json(self, payload: dict) -> None:
        self._send(200, json.dumps(payload).encode("utf-8"), "application/json")

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        path = self.path.split("?")[0]
        if path == f"/{GOOD_DOI}":
            return self._json({
                "DOI": GOOD_DOI,
                "title": "Deep learning",
                "author": [{"family": "LeCun"}, {"family": "Bengio"}, {"family": "Hinton"}],
                "issued": {"date-parts": [[2015]]},
            })
        if path == f"/{OTHER_DOI}":
            return self._json({
                "DOI": OTHER_DOI,
                "title": "Attention Is All You Need",
                "author": [{"family": "Vaswani"}],
                "issued": {"date-parts": [[2017]]},
            })
        if path == f"/{MISSING_DOI}":
            return self._send(404, b"not found", "text/plain")
        if path == f"/{SLOW_DOI}":
            time.sleep(2.0)
            return self._json({"title": "Deep learning", "author": [{"family": "LeCun"}]})
        if path == f"/{BOOM_DOI}":
            return self._send(500, b"upstream exploded", "text/plain")
        if path == f"/{NO_TITLE_DOI}":
            return self._json({"author": [{"family": "Nobody"}]})
        if path == "/pages/good":
            return self._send(200, b"<html><head><title>Deep learning</title></head></html>", "text/html")
        if path == "/pages/missing":
            return self._send(404, b"gone", "text/plain")
        if path == "/pages/boom":
            return self._send(503, b"busy", "text/plain")
        if path == "/pages/file.pdf":
            return self._send(200, b"%PDF-1.4 fake", "application/pdf")
        return self._send(404, b"no route", "text/plain")


class StubServer:
    def __init__(self) -> None:
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), StubResolverHandler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}"

    def stop(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class GateHarness(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.stub = StubServer()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.stub.stop()

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.sources = self.root / "sources"
        self.sources.mkdir()
        (self.sources / "records.md").write_text(RECORDS, encoding="utf-8")
        (self.sources / "analysis.md").write_text(RECORDS, encoding="utf-8")
        (self.root / "secret.md").write_text(RECORDS, encoding="utf-8")
        self.cache_dir = self.root / "cache"

    # -- helpers ------------------------------------------------------------
    def run_gate(self, draft: dict, extra: list[str] | None = None, cache_dir: Path | None = None,
                 timeout: str = "1") -> tuple[int, dict, str]:
        draft_path = self.root / "draft.json"
        draft_path.write_text(json.dumps(draft), encoding="utf-8")
        cmd = [
            sys.executable, str(SCRIPT),
            "--draft", str(draft_path),
            "--sources", str(self.sources),
            "--json",
            "--doi-base", self.stub.base,
            "--cache-dir", str(cache_dir or self.cache_dir),
            "--timeout", timeout,
            "--min-interval", "0",
        ]
        if extra:
            cmd += extra
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        self.assertIn(proc.returncode, (0, 1, 2, 3), proc.stderr)
        try:
            result = json.loads(proc.stdout)
        except json.JSONDecodeError:
            self.fail(f"gate did not emit JSON: stdout={proc.stdout!r} stderr={proc.stderr!r}")
        return proc.returncode, result, proc.stdout

    def citation(self, **overrides) -> dict:
        citation = {
            "quote": "The onboarding page took 21 requests in nine days.",
            "source_file": "records.md",
            "record_id": "**Record A**",
        }
        citation.update(overrides)
        return citation

    def draft(self, **overrides) -> dict:
        draft = {
            "decision": "publish",
            "body": "I noticed that The onboarding page took 21 requests in nine days. "
                    f"See https://doi.org/{GOOD_DOI}",
            "novelty_claim": "The onboarding page took 21 requests in nine days.",
            "citations": [self.citation(doi=GOOD_DOI, work_title="Deep learning",
                                        work_authors=["LeCun"])],
        }
        draft.update(overrides)
        return draft


class CitationGateLocalTests(GateHarness):
    """The 1.0.0 local checks must keep their exact behaviour."""

    def test_record_level_citation_passes(self) -> None:
        code, result, _ = self.run_gate(self.draft())
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(result["preflight"], "PASS")
        self.assertEqual(result["locator_modes"], ["record"])

    def test_section_level_citation_passes_with_corrected_locator(self) -> None:
        quote = "The weekly review still uses the retired path."
        draft = {
            "decision": "publish",
            "body": f"I noticed that {quote} Compare https://doi.org/{GOOD_DOI}",
            "novelty_claim": quote,
            "citations": [self.citation(quote=quote, record_id="## 3. INTENT", doi=GOOD_DOI,
                                        work_title="Deep learning", work_authors=["LeCun"])],
        }
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(result["preflight"], "PASS")
        self.assertEqual(result["locator_modes"], ["section"])

    def test_skip_does_not_require_citations_or_resolution(self) -> None:
        code, result, _ = self.run_gate(
            {"decision": "skip", "body": "", "novelty_claim": "", "citations": []}
        )
        self.assertEqual(code, 0)
        self.assertEqual(result["preflight"], "N/A")

    def test_quote_not_in_source_rejects(self) -> None:
        draft = self.draft()
        draft["citations"][0]["quote"] = "The onboarding page took 37 requests in nine days."
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any("quote_not_found_in_file" in f for f in result["failures"]))

    def test_unsupported_numeral_rejects(self) -> None:
        draft = self.draft()
        draft["novelty_claim"] = "The onboarding page took 37 requests in nine days."
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("numeral_not_in_cited_record:37", result["failures"])

    def test_derived_source_rejects(self) -> None:
        draft = self.draft()
        draft["citations"][0]["source_file"] = "analysis.md"
        code, result, _ = self.run_gate(draft, ["--derived", "analysis.md"])
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:source_is_derived_dossier", result["failures"])

    def test_source_outside_root_rejects(self) -> None:
        draft = self.draft()
        draft["citations"][0]["source_file"] = "../secret.md"
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:source_file_not_found_or_outside_sources", result["failures"])

    def test_body_without_external_url_rejects(self) -> None:
        draft = self.draft(body="I noticed that The onboarding page took 21 requests in nine days.")
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("body_has_no_external_url", result["failures"])

    def test_quote_must_appear_in_body(self) -> None:
        draft = self.draft(body=f"A different note. https://doi.org/{GOOD_DOI}")
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any("quote_not_in_body" in f for f in result["failures"]))


class CitationGateResolutionTests(GateHarness):
    """D2: the gate resolves the work, not just the form of its locator."""

    def test_valid_doi_citation_passes(self) -> None:
        code, result, _ = self.run_gate(self.draft())
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(result["preflight"], "PASS")
        self.assertEqual(result["n_verified_locators"], 1)
        resolution = result["citations"][0]["resolution"]
        self.assertEqual(resolution["status"], "ok")
        self.assertEqual(resolution["kind"], "doi")
        self.assertEqual(resolution["details"]["title"], "Deep learning")
        self.assertIs(result["citations"][0]["identity"]["authors_agree"], True)

    def test_404_doi_rejects(self) -> None:
        draft = self.draft()
        draft["citations"][0].update({"doi": MISSING_DOI, "work_title": "Deep learning",
                                      "work_authors": ["LeCun"]})
        draft["body"] = draft["body"].replace(GOOD_DOI, MISSING_DOI)
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertEqual(result["preflight"], "REJECT")
        self.assertIn("citation[0]:locator_not_found", result["failures"])
        self.assertEqual(result["citations"][0]["resolution"]["http_status"], 404)
        self.assertEqual(result["held_findings"], [])

    def test_doi_resolving_to_a_different_paper_rejects(self) -> None:
        draft = self.draft()
        # The draft says it cites "Deep learning" but links the attention paper.
        draft["citations"][0].update({"doi": OTHER_DOI, "work_title": "Deep learning",
                                      "work_authors": ["LeCun"]})
        draft["body"] = draft["body"].replace(GOOD_DOI, OTHER_DOI)
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:locator_identity_mismatch:title", result["failures"])
        identity = result["citations"][0]["identity"]
        self.assertLess(identity["title_similarity"], 0.75)
        self.assertIs(identity["authors_agree"], False)

    def test_author_identity_mismatch_rejects_even_when_title_matches(self) -> None:
        draft = self.draft()
        draft["citations"][0]["work_authors"] = ["Vaswani"]
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:locator_identity_mismatch:authors", result["failures"])
        self.assertNotIn("citation[0]:locator_identity_mismatch:title", result["failures"])

    def test_malformed_doi_form_rejects_without_network(self) -> None:
        draft = self.draft()
        draft["citations"][0].update({"doi": "10.1038", "work_title": "Deep learning"})
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:doi_form_invalid", result["failures"])
        self.assertEqual(result["n_verified_locators"], 0)

    def test_locator_without_declared_identity_rejects(self) -> None:
        draft = self.draft()
        del draft["citations"][0]["work_title"]
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:declared_work_title_missing", result["failures"])

    def test_body_url_must_be_declared_on_a_citation(self) -> None:
        draft = self.draft(body="I noticed that The onboarding page took 21 requests in nine days. "
                                f"See https://doi.org/{GOOD_DOI} and https://example.com/unchecked-report")
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertTrue(any(f.startswith("body_url_not_gate_checked:https://example.com/")
                            for f in result["failures"]))
        # Only the declared locator was resolved; the extra link was never checked.
        self.assertEqual(result["n_verified_locators"], 1)

    def test_plain_url_locator_passes_when_page_title_matches(self) -> None:
        url = f"{self.stub.base}/pages/good"
        draft = {
            "decision": "publish",
            "body": f"I noticed that The onboarding page took 21 requests in nine days. See {url}",
            "novelty_claim": "The onboarding page took 21 requests in nine days.",
            "citations": [self.citation(source_url=url, work_title="Deep learning")],
        }
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(result["citations"][0]["resolution"]["kind"], "url")
        self.assertEqual(result["citations"][0]["resolution"]["details"]["title"], "Deep learning")

    def test_404_url_rejects(self) -> None:
        url = f"{self.stub.base}/pages/missing"
        draft = {
            "decision": "publish",
            "body": f"I noticed that The onboarding page took 21 requests in nine days. See {url}",
            "novelty_claim": "The onboarding page took 21 requests in nine days.",
            "citations": [self.citation(source_url=url, work_title="Deep learning")],
        }
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:locator_not_found", result["failures"])

    def test_secondary_url_404_rejects_even_when_the_doi_resolves(self) -> None:
        dead = f"{self.stub.base}/pages/missing"
        draft = self.draft(body="I noticed that The onboarding page took 21 requests in nine days. "
                                f"See https://doi.org/{GOOD_DOI} and {dead}")
        draft["citations"][0]["source_url"] = dead
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 1)
        self.assertIn("citation[0]:locator_not_found", result["failures"])
        self.assertEqual(result["citations"][0]["resolution"]["status"], "ok")
        self.assertEqual([row["status"] for row in result["citations"][0]["resolutions"]],
                         ["ok", "missing"])
        self.assertEqual(result["n_verified_locators"], 0)

    def test_secondary_live_url_passes(self) -> None:
        page = f"{self.stub.base}/pages/good"
        draft = self.draft(body="I noticed that The onboarding page took 21 requests in nine days. "
                                f"See https://doi.org/{GOOD_DOI} and {page}")
        draft["citations"][0]["source_url"] = page
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual([row["status"] for row in result["citations"][0]["resolutions"]], ["ok", "ok"])
        self.assertEqual(result["n_verified_locators"], 1)

    def test_doi_and_its_doi_org_url_are_one_locator(self) -> None:
        draft = self.draft()
        draft["citations"][0]["source_url"] = f"https://doi.org/{GOOD_DOI}"
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(len(result["citations"][0]["resolutions"]), 1)
        self.assertEqual(result["n_verified_locators"], 1)


class CitationGateAbstentionTests(GateHarness):
    """D2: an unverifiable citation is held with a reason, never published."""

    def test_timeout_holds_the_draft_and_does_not_crash(self) -> None:
        draft = self.draft()
        draft["citations"][0].update({"doi": SLOW_DOI, "work_title": "Deep learning",
                                      "work_authors": ["LeCun"]})
        draft["body"] = draft["body"].replace(GOOD_DOI, SLOW_DOI)
        code, result, _ = self.run_gate(draft, timeout="0.5")
        self.assertEqual(code, 3)
        self.assertEqual(result["preflight"], "HOLD")
        self.assertEqual(result["failures"], [])
        self.assertEqual(len(result["held_findings"]), 1)
        self.assertTrue(result["held_findings"][0]["reason"].startswith("network_error:"))
        self.assertEqual(result["citations"][0]["resolution"]["status"], "unresolved")

    def test_upstream_error_holds_the_draft(self) -> None:
        draft = self.draft()
        draft["citations"][0].update({"doi": BOOM_DOI, "work_title": "Deep learning",
                                      "work_authors": ["LeCun"]})
        draft["body"] = draft["body"].replace(GOOD_DOI, BOOM_DOI)
        code, result, _ = self.run_gate(draft, timeout="2")
        self.assertEqual(code, 3)
        self.assertEqual(result["preflight"], "HOLD")
        self.assertEqual(result["held_findings"][0]["reason"], "upstream_error:500")

    def test_secondary_url_unresolved_holds_the_draft(self) -> None:
        busy = f"{self.stub.base}/pages/boom"
        draft = self.draft(body="I noticed that The onboarding page took 21 requests in nine days. "
                                f"See https://doi.org/{GOOD_DOI} and {busy}")
        draft["citations"][0]["source_url"] = busy
        code, result, _ = self.run_gate(draft, timeout="2")
        self.assertEqual(code, 3)
        self.assertEqual(result["preflight"], "HOLD")
        self.assertEqual(result["failures"], [])
        self.assertEqual(result["held_findings"][0]["locator"], busy)
        self.assertEqual(result["held_findings"][0]["kind"], "url")
        self.assertEqual(result["n_verified_locators"], 0)

    def test_missing_metadata_holds_rather_than_passes(self) -> None:
        draft = self.draft()
        draft["citations"][0].update({"doi": NO_TITLE_DOI, "work_title": "Deep learning"})
        draft["body"] = draft["body"].replace(GOOD_DOI, NO_TITLE_DOI)
        code, result, _ = self.run_gate(draft)
        self.assertEqual(code, 3)
        self.assertEqual(result["held_findings"][0]["reason"], "metadata_has_no_title")

    def test_offline_with_cold_cache_holds(self) -> None:
        code, result, _ = self.run_gate(self.draft(), ["--offline"])
        self.assertEqual(code, 3)
        self.assertEqual(result["preflight"], "HOLD")
        self.assertEqual(result["held_findings"][0]["reason"], "offline_no_cached_resolution")

    def test_offline_with_warm_cache_passes(self) -> None:
        warm_code, warm, _ = self.run_gate(self.draft())
        self.assertEqual(warm_code, 0, warm["failures"])
        self.assertFalse(warm["citations"][0]["resolution"]["cached"])
        code, result, _ = self.run_gate(self.draft(), ["--offline"])
        self.assertEqual(code, 0, result["failures"])
        self.assertEqual(result["preflight"], "PASS")
        self.assertTrue(result["citations"][0]["resolution"]["cached"])

    def test_unreachable_resolver_holds_without_crashing(self) -> None:
        draft_path = self.root / "draft.json"
        draft_path.write_text(json.dumps(self.draft()), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--draft", str(draft_path), "--sources", str(self.sources),
             "--json", "--doi-base", "http://127.0.0.1:1", "--cache-dir", str(self.root / "cold"),
             "--timeout", "0.5", "--min-interval", "0"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(proc.returncode, 3, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertEqual(result["preflight"], "HOLD")
        self.assertTrue(result["held_findings"][0]["reason"].startswith("network_error:"))

    def test_invalid_resolver_base_holds_instead_of_raising(self) -> None:
        draft_path = self.root / "draft.json"
        draft_path.write_text(json.dumps(self.draft()), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--draft", str(draft_path), "--sources", str(self.sources),
             "--json", "--doi-base", "http://[::bad", "--cache-dir", str(self.root / "cold2"),
             "--timeout", "0.5", "--min-interval", "0"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(proc.returncode, 3, proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["preflight"], "HOLD")


if __name__ == "__main__":
    unittest.main()
