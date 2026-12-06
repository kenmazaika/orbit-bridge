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
  6. the `body` contains at least one external http(s) URL;
  7. every external URL in the `body` is a locator declared on a citation, so
     no evidence link reaches the reader without passing this gate;
  8. every declared locator is resolved at gate time. A DOI or URL that 404s
     is a rejection. A locator that resolves to a work whose title (and first
     author, when declared) does not match the work the draft says it cited is
     a rejection;
  9. a locator that cannot be resolved at all (offline, timeout, rate limit,
     upstream error, unreadable metadata) holds the draft instead of passing
     it. A held draft is not published; the finding stays held with a reason.

It cannot check the one-sentence gap, novelty, or whether the recommendation is
any good, and it cannot check whether body prose characterises a paper
correctly. Those are review questions. Do not describe this gate as checking
them.

Draft JSON:

{
  "decision": "publish" | "skip",
  "body": "...",
  "novelty_claim": "...",
  "citations": [
    {
      "quote": "...",
      "source_file": "records.md",
      "record_id": "## 3. INTENT",
      "doi": "10.1038/nature14539",                 # optional locator
      "source_url": "https://doi.org/10.1038/...",  # optional locator
      "work_title": "Deep learning",                # identity of the cited work
      "work_authors": ["LeCun"],                    # optional
      "work_year": 2015                             # optional
    }
  ]
}

A citation that cites an external work declares a locator (`doi` and/or
`source_url`) plus `work_title`; the gate resolves the locator and compares the
resolved title (and first author, when declared) with what the draft says it
cited. Citations of only the user's own local records may omit a locator.

Usage:
  citation_gate.py --draft draft.json --sources notes/
  citation_gate.py --draft draft.json --sources notes/ --derived analysis.md --json
  citation_gate.py --draft draft.json --sources notes/ --offline

Exit codes: 0 = pass (or skip), 1 = reject, 2 = bad input/config,
            3 = hold (one or more external sources could not be verified).
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from difflib import SequenceMatcher
from pathlib import Path

MIN_QUOTE_CHARS = 12
HEADING_RE = re.compile(r"^(#{1,6})\s+\S")
BOLD_HEADER_RE = re.compile(r"^\*\*[^*]+\*\*\s*$")
NUMERAL_RE = re.compile(r"(?<![\w.])(\d+(?:\.\d+)?%?)(?![\w])")
URL_RE = re.compile(r"https?://[^\s)>\]\"']+")
DOI_RE = re.compile(r"^10\.\d{4,9}/\S+$", re.IGNORECASE)
DOI_IN_URL_RE = re.compile(r"^https?://(?:dx\.)?doi\.org/(10\..+)$", re.IGNORECASE)
DOI_PREFIX_RE = re.compile(r"^(?:doi:\s*|https?://(?:dx\.)?doi\.org/)", re.IGNORECASE)
HTML_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)
META_TITLE_RE = re.compile(
    r"<meta\s+[^>]*name=[\"'](?:citation_title|dc\.title|og:title)[\"'][^>]*>", re.IGNORECASE
)
META_CONTENT_RE = re.compile(r"content=[\"']([^\"']*)[\"']", re.IGNORECASE)
TRAILING_JUNK = ".,;:!?*_~'\""

DEFAULT_DOI_BASE = os.environ.get("CITATION_GATE_DOI_BASE", "https://doi.org")
DEFAULT_CACHE_DIR = Path(os.environ.get("XDG_CACHE_HOME") or (Path.home() / ".cache")) / "orbit-citation-gate"
DEFAULT_CACHE_TTL_OK = 30 * 24 * 3600        # a resolved work rarely changes identity
DEFAULT_CACHE_TTL_MISSING = 24 * 3600        # a DOI can be registered later; recheck daily
DEFAULT_CACHE_TTL_UNRESOLVED = 3600          # transient failures are retried soon
USER_AGENT = "orbit-citation-gate/1.1 (personal-strategist workflow)"


def normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def normalize_title(text: str) -> str:
    text = unicodedata.normalize("NFKC", html.unescape(text or "")).casefold()
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[^0-9a-z]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def title_similarity(declared: str, actual: str) -> float:
    """Similarity of two titles, tolerant of punctuation and subtitles."""
    left, right = normalize_title(declared), normalize_title(actual)
    if not left or not right:
        return 0.0
    if left == right:
        return 1.0
    ratio = SequenceMatcher(None, left, right).ratio()
    left_tokens, right_tokens = set(left.split()), set(right.split())
    jaccard = len(left_tokens & right_tokens) / len(left_tokens | right_tokens) if left_tokens | right_tokens else 0.0
    return max(ratio, jaccard)


def normalize_surname(name: str) -> str:
    name = unicodedata.normalize("NFKC", name or "").casefold()
    return re.sub(r"[^0-9a-z]+", "", name)


def authors_agree(declared: list[str], resolved: list[str]) -> bool | None:
    """True/False when checkable, None when the source exposes no authors."""
    declared_names = [normalize_surname(name) for name in declared if normalize_surname(name)]
    if not declared_names:
        return None
    resolved_names = [normalize_surname(name) for name in resolved if normalize_surname(name)]
    if not resolved_names:
        return None
    resolved_joined = " ".join(resolved_names)
    return any(name in resolved_joined for name in declared_names)


def normalize_doi(raw: str) -> str:
    value = DOI_PREFIX_RE.sub("", normalize_ws(raw))
    return value.rstrip(TRAILING_JUNK)


def doi_from_url(url: str) -> str | None:
    match = DOI_IN_URL_RE.match((url or "").strip())
    if not match:
        return None
    candidate = normalize_doi(match.group(1))
    return candidate if DOI_RE.match(candidate) else None


def canonical_url(raw: str) -> str:
    """A stable comparison form of a URL: scheme/host lowercased, no fragment."""
    value = (raw or "").strip().rstrip(TRAILING_JUNK)
    try:
        parts = urllib.parse.urlsplit(value)
        port = parts.port
    except ValueError:
        return value
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    if port and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
        host = f"{host}:{port}"
    path = parts.path.rstrip("/") or "/"
    return urllib.parse.urlunsplit((scheme, host, path, parts.query, ""))


def cover_key(raw: str) -> str:
    """How a locator is compared for body coverage: DOIs compare by DOI."""
    doi = doi_from_url(raw)
    if doi:
        return f"doi:{doi.lower()}"
    return f"url:{canonical_url(raw)}"


# ---------------------------------------------------------------------------
# Local source checks (unchanged behaviour from 1.0.0)
# ---------------------------------------------------------------------------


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


# ---------------------------------------------------------------------------
# Resolution: existence and identity of the cited external work
# ---------------------------------------------------------------------------


class ResolutionUnavailable(Exception):
    """The locator could not be checked. Abstain; never pass silently."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class ResolutionCache:
    """On-disk cache of resolution outcomes.

    One small JSON object, atomic replace, per-status TTLs. A cache hit lets the
    gate stay usable when the network is unavailable, which is the only way an
    unverifiable draft can proceed offline without pretending it was checked.
    """

    def __init__(self, directory: Path | None):
        self.directory = Path(directory) if directory else None
        self.path = self.directory / "resolution-cache.json" if self.directory else None
        self.entries: dict[str, dict] = {}
        self._load()

    def _load(self) -> None:
        if not self.path:
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("entries"), dict):
                self.entries = data["entries"]
        except (OSError, ValueError):
            self.entries = {}

    def _save(self) -> None:
        if not self.path:
            return
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"version": 1, "entries": self.entries}, indent=1), encoding="utf-8")
            os.replace(tmp, self.path)
        except OSError:
            pass  # a cache that cannot be written must not break the gate

    def get(self, key: str) -> dict | None:
        entry = self.entries.get(key)
        if not isinstance(entry, dict):
            return None
        ttl = {
            "ok": DEFAULT_CACHE_TTL_OK,
            "missing": DEFAULT_CACHE_TTL_MISSING,
            "unresolved": DEFAULT_CACHE_TTL_UNRESOLVED,
        }.get(entry.get("status"))
        if ttl is None:
            return None
        try:
            age = time.time() - float(entry.get("checked_at", 0))
        except (TypeError, ValueError):
            return None
        if age < 0 or age > ttl:
            return None
        return entry

    def put(self, key: str, status: str, http_status: int | None, reason: str | None, meta: dict | None) -> None:
        self.entries[key] = {
            "checked_at": time.time(),
            "status": status,
            "http_status": http_status,
            "reason": reason,
            "meta": meta or {},
        }
        self._save()


class Resolver:
    """Resolve DOIs (via doi.org content negotiation) and plain URLs.

    Politeness: one request at a time with a minimum interval, a named
    User-Agent, Retry-After honoured on 429, bounded retries. Every ambiguity
    becomes an abstention, not a pass.
    """

    def __init__(
        self,
        doi_base: str = DEFAULT_DOI_BASE,
        timeout: float = 8.0,
        min_interval: float = 0.5,
        offline: bool = False,
        cache: ResolutionCache | None = None,
        mailto: str | None = None,
        title_threshold: float = 0.75,
    ):
        self.doi_base = doi_base.rstrip("/")
        self.timeout = max(0.1, float(timeout))
        self.min_interval = max(0.0, float(min_interval))
        self.offline = offline
        self.cache = cache or ResolutionCache(None)
        self.title_threshold = max(0.1, min(1.0, float(title_threshold)))
        self.mailto = mailto
        self._last_request = 0.0
        self.requests_made = 0

    # -- HTTP ---------------------------------------------------------------
    def _user_agent(self) -> str:
        return f"{USER_AGENT} mailto:{self.mailto}" if self.mailto else USER_AGENT

    def _throttle(self) -> None:
        wait = self.min_interval - (time.monotonic() - self._last_request)
        if wait > 0:
            time.sleep(wait)
        self._last_request = time.monotonic()

    def _request(self, url: str, accept: str) -> tuple[int, dict, bytes]:
        if self.offline:
            raise ResolutionUnavailable("offline_no_cached_resolution")
        headers = {"User-Agent": self._user_agent(), "Accept": accept}
        attempts = 0
        while True:
            attempts += 1
            self._throttle()
            self.requests_made += 1
            request = urllib.request.Request(url, headers=headers, method="GET")
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return response.status, dict(response.headers), response.read(2_000_000)
            except urllib.error.HTTPError as exc:
                status = exc.code
                body = b""
                try:
                    body = exc.read(2_000_000)
                except OSError:
                    pass
                retry_after = None
                try:
                    retry_after = exc.headers.get("Retry-After") if exc.headers else None
                except (AttributeError, TypeError):
                    retry_after = None
                if status == 429 and attempts <= 2:
                    delay = 1.0
                    if retry_after:
                        try:
                            delay = min(30.0, max(0.5, float(retry_after)))
                        except ValueError:
                            delay = 2.0
                    time.sleep(delay)
                    continue
                if 500 <= status < 600 and attempts <= 2:
                    time.sleep(0.5 * attempts)
                    continue
                return status, dict(exc.headers or {}), body
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                reason = getattr(exc, "reason", exc)
                raise ResolutionUnavailable(f"network_error:{type(reason).__name__}") from exc
            except ValueError as exc:  # malformed URL
                raise ResolutionUnavailable("invalid_url") from exc

    # -- DOI ----------------------------------------------------------------
    def resolve_doi(self, doi: str) -> dict:
        key = f"doi:{doi.lower()}"
        cached = self.cache.get(key)
        if cached:
            return self._from_cache(cached)
        if self.offline:
            return {"status": "unresolved", "http_status": None, "reason": "offline_no_cached_resolution",
                    "meta": {}, "cached": False}
        url = f"{self.doi_base}/{urllib.parse.quote(doi, safe='/')}"
        try:
            status, headers, body = self._request(url, "application/vnd.citationstyles.csl+json")
        except ResolutionUnavailable as exc:
            return self._unresolved(key, None, exc.reason)
        if status in (404, 410):
            return self._store(key, "missing", status, "doi_does_not_resolve", {})
        if status in (401, 403):
            return self._unresolved(key, status, f"access_denied:{status}")
        if status == 406:
            return self._unresolved(key, status, "metadata_negotiation_refused")
        if status >= 500:
            return self._unresolved(key, status, f"upstream_error:{status}")
        if status != 200:
            return self._unresolved(key, status, f"unexpected_status:{status}")
        content_type = (headers.get("Content-Type") or headers.get("content-type") or "").lower()
        if "json" not in content_type:
            return self._unresolved(key, status, "metadata_not_json")
        try:
            data = json.loads(body.decode("utf-8", "replace"))
        except ValueError:
            return self._unresolved(key, status, "metadata_unparseable")
        meta = csl_meta(data, doi)
        if not meta.get("title"):
            return self._unresolved(key, status, "metadata_has_no_title")
        return self._store(key, "ok", status, None, meta)

    # -- URL ----------------------------------------------------------------
    def resolve_url(self, url: str, declared_title: str) -> dict:
        key = f"url:{canonical_url(url)}"
        cached = self.cache.get(key)
        if cached:
            return self._from_cache(cached)
        if self.offline:
            return {"status": "unresolved", "http_status": None, "reason": "offline_no_cached_resolution",
                    "meta": {}, "cached": False}
        try:
            status, headers, body = self._request(url, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")
        except ResolutionUnavailable as exc:
            return self._unresolved(key, None, exc.reason)
        if status in (404, 410):
            return self._store(key, "missing", status, "url_does_not_resolve", {})
        if status in (401, 403):
            return self._unresolved(key, status, f"access_denied:{status}")
        if status >= 500:
            return self._unresolved(key, status, f"upstream_error:{status}")
        if not 200 <= status < 300:
            return self._unresolved(key, status, f"unexpected_status:{status}")
        content_type = (headers.get("Content-Type") or headers.get("content-type") or "").lower()
        if "html" not in content_type and "xml" not in content_type:
            return self._unresolved(key, status, "identity_unverifiable_non_html")
        title = page_title(body)
        if not title:
            return self._unresolved(key, status, "identity_unverifiable_no_page_title")
        return self._store(key, "ok", status, None, {"title": title, "authors": [], "doi": None, "year": None})

    # -- outcomes -----------------------------------------------------------
    def _store(self, key: str, status: str, http_status: int | None, reason: str | None, meta: dict) -> dict:
        self.cache.put(key, status, http_status, reason, meta)
        return {"status": status, "http_status": http_status, "reason": reason, "meta": meta, "cached": False}

    def _unresolved(self, key: str, http_status: int | None, reason: str) -> dict:
        return self._store(key, "unresolved", http_status, reason, {})

    @staticmethod
    def _from_cache(entry: dict) -> dict:
        return {
            "status": entry.get("status"),
            "http_status": entry.get("http_status"),
            "reason": entry.get("reason"),
            "meta": entry.get("meta") or {},
            "cached": True,
        }


def csl_meta(data: dict, doi: str) -> dict:
    """Extract title/authors/year from CSL JSON (Crossref or DataCite shape)."""
    if not isinstance(data, dict):
        return {}
    title = data.get("title")
    if isinstance(title, list):
        title = title[0] if title else ""
    authors: list[str] = []
    for author in data.get("author") or []:
        if not isinstance(author, dict):
            continue
        name = author.get("family") or author.get("literal") or author.get("name")
        if name:
            authors.append(str(name))
    year = None
    issued = data.get("issued") or {}
    if isinstance(issued, dict):
        parts = issued.get("date-parts") or []
        if parts and isinstance(parts[0], list) and parts[0]:
            try:
                year = int(parts[0][0])
            except (TypeError, ValueError):
                year = None
    return {
        "title": normalize_ws(str(title or "")),
        "authors": authors,
        "year": year,
        "doi": (data.get("DOI") or doi or "").lower() or None,
    }


def page_title(body: bytes) -> str | None:
    text = body.decode("utf-8", "replace")
    for tag in META_TITLE_RE.findall(text):
        content = META_CONTENT_RE.search(tag)
        if content:
            value = normalize_ws(html.unescape(content.group(1)))
            if value:
                return value
    match = HTML_TITLE_RE.search(text)
    if match:
        value = normalize_ws(html.unescape(match.group(1)))
        if value:
            return value
    return None


def locator_items(citation: dict) -> list[tuple[str, str]]:
    """Every distinct external locator a citation declares, DOI first.

    A citation may name the same work twice (`doi` plus its `doi.org` URL);
    those collapse to one item so the work is fetched once. A distinct second
    URL is kept: every link that can reach the reader must resolve.
    """
    candidates: list[tuple[str, str]] = []
    doi = normalize_ws(str(citation.get("doi") or ""))
    if doi:
        normalized = normalize_doi(doi)
        candidates.append(("doi", normalized) if DOI_RE.match(normalized) else ("doi_invalid", doi))
    url = normalize_ws(str(citation.get("source_url") or ""))
    if url:
        embedded = doi_from_url(url)
        if embedded:
            candidates.append(("doi", embedded))
        elif re.match(r"^https?://", url, re.IGNORECASE):
            candidates.append(("url", url))
        else:
            candidates.append(("url_invalid", url))
    seen: set[str] = set()
    items: list[tuple[str, str]] = []
    for kind, value in candidates:
        if kind == "doi":
            key = f"doi:{value.lower()}"
        elif kind == "url":
            key = f"url:{canonical_url(value)}"
        else:
            key = f"{kind}:{value}"
        if key in seen:
            continue
        seen.add(key)
        items.append((kind, value))
    return items


def declared_locators(citation: dict) -> set[str]:
    """Every cover key a citation declares, for body-URL coverage."""
    keys: set[str] = set()
    doi = normalize_doi(str(citation.get("doi") or ""))
    if DOI_RE.match(doi):
        keys.add(f"doi:{doi.lower()}")
    url = normalize_ws(str(citation.get("source_url") or ""))
    if url:
        keys.add(cover_key(url))
    return keys


def declared_authors(citation: dict) -> list[str]:
    raw = citation.get("work_authors")
    if isinstance(raw, str):
        return [part.strip() for part in re.split(r",|;|\band\b|&", raw) if part.strip()]
    if isinstance(raw, list):
        return [str(item).strip() for item in raw if str(item).strip()]
    return []


def check_identity(citation: dict, outcome: dict, threshold: float) -> tuple[list[str], dict]:
    """Compare the resolved work with the work the draft says it cited."""
    declared_title = normalize_ws(str(citation.get("work_title") or ""))
    authors = declared_authors(citation)
    meta = outcome.get("meta") or {}
    detail = {
        "declared_title": declared_title,
        "declared_authors": authors,
        "resolved_title": meta.get("title"),
        "resolved_authors": meta.get("authors") or [],
        "resolved_year": meta.get("year"),
        "title_similarity": None,
        "authors_agree": None,
    }
    failures: list[str] = []
    if not declared_title:
        failures.append("declared_work_title_missing")
        return failures, detail
    if not meta.get("title"):
        failures.append("identity_unverifiable")
        detail["reason"] = "resolved source exposed no title"
        return failures, detail
    score = title_similarity(declared_title, meta["title"])
    detail["title_similarity"] = round(score, 3)
    if score < threshold:
        failures.append("locator_identity_mismatch:title")
    agree = authors_agree(authors, list(meta.get("authors") or []))
    detail["authors_agree"] = agree
    if agree is False:
        failures.append("locator_identity_mismatch:authors")
    return failures, detail


# ---------------------------------------------------------------------------
# Audit
# ---------------------------------------------------------------------------


def verify_citation(
    citation: dict,
    sources_root: Path,
    derived: set[str],
    resolver: Resolver,
    resolve_enabled: bool = True,
) -> dict:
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
        "locators": locator_items(citation),
        "locator": None,
        "resolution": {"status": "not_checked", "kind": None, "locator": None, "details": None},
        "resolutions": [],
        "held": [],
        "identity": None,
    }
    result["locator"] = result["locators"][0] if result["locators"] else None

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
                break
        if result["ok"]:
            break
    if not result["ok"]:
        result["failures"].append("quote_not_in_cited_record_or_section")
        return result

    # The local citation is sound; now verify the external work it names.
    if not resolve_enabled:
        result["resolution"] = {"status": "not_checked_skip", "kind": None, "locator": None, "details": None}
        return result

    locators = result["locators"]
    if not locators:
        result["resolution"] = {
            "status": "not_required",
            "kind": None,
            "locator": None,
            "details": {"reason": "citation cites only the user's local records"},
        }
        return result

    declared_doi = any(kind == "doi" for kind, _ in locators)
    primary: dict | None = None
    for kind, value in locators:
        if kind in {"doi_invalid", "url_invalid"}:
            reason = "doi_form_invalid" if kind == "doi_invalid" else "source_url_invalid"
            result["failures"].append(reason)
            result["resolutions"].append({
                "kind": kind, "locator": value, "status": "rejected", "http_status": None,
                "cached": False, "details": {}, "reason": reason,
            })
            continue

        try:
            if kind == "doi":
                outcome = resolver.resolve_doi(value)
            else:
                outcome = resolver.resolve_url(value, str(citation.get("work_title") or ""))
        except Exception as exc:  # a resolver bug must hold the draft, never crash the run
            outcome = {
                "status": "unresolved",
                "http_status": None,
                "reason": f"resolver_error:{type(exc).__name__}",
                "meta": {},
                "cached": False,
            }

        entry = {
            "kind": kind,
            "locator": value,
            "status": outcome.get("status"),
            "http_status": outcome.get("http_status"),
            "cached": bool(outcome.get("cached")),
            "details": outcome.get("meta") or {},
            "reason": outcome.get("reason"),
        }
        result["resolutions"].append(entry)
        if primary is None:
            primary = entry

        if entry["status"] == "missing":
            result["failures"].append("locator_not_found")
            continue
        if entry["status"] == "unresolved":
            result["held"].append({"kind": kind, "locator": value,
                                   "reason": entry["reason"] or "unresolved"})
            continue

        # The DOI is the identity anchor; when no DOI is declared, the URL is.
        # A distinct second URL on a DOI citation still has to be live, but its
        # page title is not the identity check (journal landing pages differ).
        if kind == "doi" or not declared_doi:
            identity_failures, detail = check_identity(citation, outcome, resolver.title_threshold)
            result["identity"] = detail
            result["failures"] += identity_failures

    if primary is not None:
        result["resolution"] = primary
    return result


def audit_draft(draft: dict, sources_root: Path, derived: set[str], resolver: Resolver | None = None) -> dict:
    draft = draft if isinstance(draft, dict) else {}
    decision = str(draft.get("decision") or "publish").lower()
    body = str(draft.get("body") or "")
    claim = str(draft.get("novelty_claim") or "")
    citations_in = draft.get("citations") or []
    if isinstance(citations_in, dict):
        citations_in = [citations_in]
    if not isinstance(citations_in, list):
        citations_in = []

    resolver = resolver or Resolver(offline=True)
    resolve_enabled = decision != "skip"
    citations = [verify_citation(c, sources_root, derived, resolver, resolve_enabled) for c in citations_in]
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

    body_urls = []
    seen_urls: set[str] = set()
    covered: set[str] = set()
    for citation in citations_in:
        if isinstance(citation, dict):
            covered |= declared_locators(citation)
    for raw in URL_RE.findall(body):
        url = raw.rstrip(TRAILING_JUNK)
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)
        body_urls.append({"url": url, "covered_by_citation": cover_key(url) in covered})

    has_external_url = bool(body_urls)

    failures: list[str] = []
    for idx, citation in enumerate(citations):
        failures += [f"citation[{idx}]:{reason}" for reason in citation["failures"]]
    failures += [f"numeral_not_in_cited_record:{row['token']}" for row in numeral_rows if not row["ok"]]
    failures += [f"citation[{row['index']}]:quote_not_in_body" for row in quote_in_body if not row["ok"]]
    if not has_external_url:
        failures.append("body_has_no_external_url")
    failures += [f"body_url_not_gate_checked:{row['url']}" for row in body_urls if not row["covered_by_citation"]]

    held = []
    for idx, citation in enumerate(citations):
        for item in citation.get("held") or []:
            held.append({
                "citation": idx,
                "locator": item.get("locator"),
                "reason": item.get("reason") or "unresolved",
                "kind": item.get("kind"),
                "what": "external source could not be verified at gate time",
                "action": "retry when the locator is resolvable, or replace the citation; do not publish it as verified",
            })

    if decision == "skip":
        preflight = "N/A"
    elif failures:
        preflight = "REJECT"
    elif held:
        preflight = "HOLD"
    elif (claim.strip() and citations and len(valid) == len(citations)
          and all(row["ok"] for row in numeral_rows)
          and all(row["ok"] for row in quote_in_body)
          and has_external_url):
        preflight = "PASS"
    else:
        preflight = "REJECT"

    return {
        "decision": decision,
        "preflight": preflight,
        "n_citations": len(citations),
        "n_valid_citations": len(valid),
        "n_verified_locators": sum(
            1 for c in citations
            if c.get("resolutions") and all(r.get("status") == "ok" for r in c["resolutions"])
        ),
        "locator_modes": [c["locator_mode"] for c in citations],
        "claim_numerals": numeral_rows,
        "quote_in_body": quote_in_body,
        "has_external_url": has_external_url,
        "body_urls": body_urls,
        "failures": failures,
        "held_findings": held,
        "citations": citations,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic citation gate for strategist drafts.")
    parser.add_argument("--draft", required=True, help="draft JSON")
    parser.add_argument("--sources", required=True, help="directory of source records")
    parser.add_argument("--derived", action="append", default=[], help="derived file name to refuse (repeatable)")
    parser.add_argument("--json", action="store_true", help="emit JSON")
    parser.add_argument("--offline", action="store_true",
                        help="do not contact the network; cached resolutions are used, everything else is held")
    parser.add_argument("--cache-dir", default=str(DEFAULT_CACHE_DIR),
                        help="resolution cache directory (default: ~/.cache/orbit-citation-gate)")
    parser.add_argument("--no-cache", action="store_true", help="neither read nor write the resolution cache")
    parser.add_argument("--doi-base", default=DEFAULT_DOI_BASE,
                        help="DOI resolver base URL (default: https://doi.org; env CITATION_GATE_DOI_BASE)")
    parser.add_argument("--timeout", type=float, default=8.0, help="per-request timeout in seconds")
    parser.add_argument("--min-interval", type=float, default=0.5,
                        help="minimum seconds between outbound requests (rate-limit courtesy)")
    parser.add_argument("--mailto", default=None, help="contact address for the resolver User-Agent")
    parser.add_argument("--title-threshold", type=float, default=0.75,
                        help="minimum title similarity for identity acceptance (0-1)")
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

    try:
        cache = ResolutionCache(None) if args.no_cache else ResolutionCache(Path(args.cache_dir))
    except Exception:  # an unusable cache must not break the run
        cache = ResolutionCache(None)
    resolver = Resolver(
        doi_base=args.doi_base,
        timeout=args.timeout,
        min_interval=args.min_interval,
        offline=args.offline,
        cache=cache,
        mailto=args.mailto,
        title_threshold=args.title_threshold,
    )

    result = audit_draft(draft, sources, set(args.derived), resolver)
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        if result["preflight"] == "HOLD":
            print(f"HOLD: {result['n_valid_citations']}/{result['n_citations']} citations valid, "
                  f"{len(result['held_findings'])} external source(s) unverified")
            for finding in result["held_findings"]:
                print(f"  held citation[{finding['citation']}] {finding['locator'] or '(no locator)'}: {finding['reason']}")
            print("  nothing was published. This finding is held with a reason, not a published claim.")
            print("  retry when the locator resolves, or replace the citation.")
        else:
            print(f"{result['preflight']}: {result['n_valid_citations']}/{result['n_citations']} citations valid, "
                  f"{result['n_verified_locators']} external source(s) verified")
            for failure in result["failures"]:
                print(f"  - {failure}")
        for citation in result["citations"]:
            if citation["ok"]:
                print(f"  ok [{citation['locator_mode']}] {citation['record_id']} in {citation['source_file']}")

    if result["preflight"] in {"PASS", "N/A"}:
        return 0
    if result["preflight"] == "HOLD":
        return 3
    return 1


if __name__ == "__main__":
    sys.exit(main())
