#!/usr/bin/env python3
"""Deliver a proactive workflow's finding to its real Orbit destination.

This is the deterministic destination adapter for the four generalized workflows
(personal-strategist, curiosity-loop, quick-wins, papercut-finder). It exists because a
local outbox write is not a delivery: a run that wrote a file and recorded "sent" claimed
a product outcome it had not produced (Day 2 defect D4), and Feed workflows had no real
destination wired at all (D10).

The five destination states are distinct and truthful:

  held                nothing was sent: abstained, duplicate, or the per-day cap. No item.
  written-to-outbox   the item is durable locally; the destination is NOT confirmed.
  delivered-to-feed   the product API read back the published Feed item.
  delivered-to-inbox  the product API read back the Inbox item.
  delivery-failed     the destination definitively refused, or read back a different item.

The word "sent" is never a state. A local write records `written-to-outbox` and exits
non-zero; only a read-back that returns the same id, title and published/active status may
record `delivered-to-feed` or `delivered-to-inbox`.

Product surfaces this adapter speaks (the same ones the `orbit` CLI uses):

  Feed  = a dispatch:  POST /api/v1/dispatches  ->  POST /api/v1/dispatches/:id/publish
                       read back GET /api/v1/dispatches/:slug
  Inbox = an inbox item: POST /api/v1/inbox
                       read back GET /api/v1/inbox/:id

Idempotency: a Feed item is keyed by its slug and content hash; an Inbox item by its
externalId. Re-running a delivery after a crash returns the existing item instead of
creating a second one, so reconcile is always safe.

Usage:
  deliver.py publish --destination feed  --item item.json --state state
  deliver.py publish --destination inbox --item item.json --state state
  deliver.py reconcile --state state
  deliver.py status --state state
  deliver.py hold --state state --key <key> --destination feed --reason duplicate

Exit codes:
  0 delivered-to-feed / delivered-to-inbox (read-back confirmed)
  3 held
  4 written-to-outbox (not confirmed; retryable)
  5 delivery-failed (refused or read back as something else)
  2 bad arguments / unusable item
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

STATES = (
    "held",
    "written-to-outbox",
    "delivered-to-feed",
    "delivered-to-inbox",
    "delivery-failed",
)

EXIT_DELIVERED = 0
EXIT_HELD = 3
EXIT_OUTBOX = 4
EXIT_FAILED = 5

USER_AGENT = "orbit-workflow-delivery/1.1 (+https://orbit.notesfromtheloop.com)"


class UsageError(Exception):
    pass


class TransportError(Exception):
    """No HTTP response: connection refused/reset, DNS, TLS, timeout."""


class HttpRefusal(Exception):
    """An HTTP response the destination will not accept (4xx) or a transient 5xx."""

    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:300]}")
        self.status = status
        self.body = body

    @property
    def retryable(self) -> bool:
        return self.status in (408, 429) or self.status >= 500


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


# ---------------------------------------------------------------- configuration


def _read_config_file() -> dict:
    path = Path(os.environ.get("ORBIT_CONFIG") or Path.home() / ".config" / "orbit" / "config.json")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_connection(base_url: str | None, token_env: str | None) -> tuple[str, str | None, str]:
    """Resolve base URL and token the way the `orbit` CLI does.

    Explicit flags win, then the environment, then the CLI's own config file. The token is
    never printed; the returned source is only used in state records.
    """
    cfg = _read_config_file()
    base = base_url or os.environ.get("ORBIT_URL") or cfg.get("baseUrl")
    token = None
    source = "none"
    if token_env:
        token = os.environ.get(token_env)
        source = f"env {token_env}"
        if not token:
            raise UsageError(f"--token-env {token_env} is not set")
    if not token and os.environ.get("ORBIT_TOKEN"):
        token = os.environ["ORBIT_TOKEN"]
        source = "env ORBIT_TOKEN"
    if not token and cfg.get("token"):
        token = cfg["token"]
        source = "config"
    if not base:
        raise UsageError("no base URL: pass --base-url or set ORBIT_URL")
    return str(base).rstrip("/"), token, source


# ---------------------------------------------------------------- HTTP


def request_json(method: str, url: str, token: str | None, body: dict | None = None,
                 timeout: float = 20.0) -> dict:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"accept": "application/json", "user-agent": USER_AGENT}
    if data is not None:
        headers["content-type"] = "application/json"
    if token:
        headers["authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raise HttpRefusal(exc.code, exc.read().decode("utf-8", "replace")) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TransportError(str(getattr(exc, "reason", exc))) from None
    if not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except ValueError:
        raise TransportError(f"non-JSON response from {method} {url}") from None
    return value if isinstance(value, dict) else {"value": value}


def with_retries(call, *, attempts: int, base_delay: float, label: str, log=print):
    """Retry only transport failures and transient HTTP statuses."""
    last = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            return call()
        except (TransportError, HttpRefusal) as exc:
            last = exc
            retryable = isinstance(exc, TransportError) or exc.retryable
            if not retryable or attempt >= attempts:
                raise
            delay = base_delay * (2 ** (attempt - 1))
            log(f"{label}: attempt {attempt}/{attempts} failed ({exc}); retrying in {delay:.2f}s")
            time.sleep(delay)
    raise last  # pragma: no cover - the loop either returns or raises


# ---------------------------------------------------------------- state


def _atomic_write(path: Path, payload: dict, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
        os.chmod(temp, mode)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


class Ledger:
    """Append-only delivery ledger. One row per observed transition."""

    SCHEMA_VERSION = 2

    def __init__(self, state_dir: Path):
        self.path = Path(state_dir) / "delivery.json"

    def _load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"schema_version": self.SCHEMA_VERSION, "deliveries": []}
        if not isinstance(data, dict) or not isinstance(data.get("deliveries"), list):
            return {"schema_version": self.SCHEMA_VERSION, "deliveries": []}
        data.setdefault("schema_version", self.SCHEMA_VERSION)
        return data

    def record(self, entry: dict) -> dict:
        data = self._load()
        row = {"at": now_iso(), **entry}
        if row.get("state") not in STATES:
            raise UsageError(f"refusing to record unknown destination state {row.get('state')!r}")
        data["deliveries"].append(row)
        _atomic_write(self.path, data)
        return row

    def latest(self, key: str) -> dict | None:
        rows = [row for row in self._load()["deliveries"] if row.get("key") == key]
        return rows[-1] if rows else None

    def all(self) -> list[dict]:
        return self._load()["deliveries"]


class Outbox:
    """Durable local copy of an item whose delivery is not confirmed."""

    def __init__(self, state_dir: Path):
        self.dir = Path(state_dir) / "outbox"

    def file(self, key: str) -> Path:
        return self.dir / f"{re.sub(r'[^A-Za-z0-9._-]', '_', key)}.json"

    def put(self, key: str, entry: dict) -> Path:
        path = self.file(key)
        _atomic_write(path, {"key": key, **entry})
        return path

    def get(self, key: str) -> dict | None:
        try:
            return json.loads(self.file(key).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def entries(self) -> list[dict]:
        try:
            names = sorted(self.dir.glob("*.json"))
        except OSError:
            return []
        out = []
        for path in names:
            try:
                value = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(value, dict) and value.get("key"):
                out.append(value)
        return out


# ---------------------------------------------------------------- item handling


def slugify(value: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(value or "").lower()).strip("-")
    return slug[:80] or "item"


def load_item(path: str) -> dict:
    try:
        raw = sys.stdin.read() if path == "-" else Path(path).read_text(encoding="utf-8")
        item = json.loads(raw)
    except (OSError, ValueError) as exc:
        raise UsageError(f"cannot read item JSON ({exc})") from None
    if not isinstance(item, dict):
        raise UsageError("item JSON must be an object")
    return item


def feed_payload(item: dict, key: str) -> dict:
    title = str(item.get("title") or "").strip()
    content = str(item.get("content") or item.get("body") or item.get("markdown") or "").strip()
    if not title:
        raise UsageError("feed item needs a title")
    if not content:
        raise UsageError("feed item needs content/body")
    slug = str(item.get("slug") or "").strip() or slugify(key)
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        raise UsageError(f"feed slug {slug!r} is not URL-safe lowercase-hyphen form")
    tags = item.get("tags")
    if tags is None and item.get("category"):
        tags = [str(item["category"])]
    return {
        "payload": {
            "slug": slug,
            "title": title,
            "content": content,
            "summary": str(item.get("summary") or "").strip() or None,
            "tags": [str(tag) for tag in (tags or [])],
            "idempotencyKey": key,
            "source": str(item.get("source") or "workflow"),
        },
        "slug": slug,
    }


def inbox_payload(item: dict, key: str) -> dict:
    title = str(item.get("title") or "").strip()
    if not title:
        raise UsageError("inbox item needs a title")
    body = str(item.get("body") or item.get("content") or item.get("markdown") or "").strip()
    choices = item.get("choices")
    if choices is None and item.get("actions") is not None:
        choices = item["actions"]
    kind = str(item.get("type") or ("decision" if choices else "message")).strip()
    if kind not in ("message", "decision"):
        raise UsageError("inbox item type must be message or decision")
    if kind == "decision" and not choices and not str(item.get("instruction") or "").strip():
        raise UsageError("an inbox decision needs choices or an instruction")
    payload = {
        "type": kind,
        "title": title,
        "body": body,
        "summary": str(item.get("summary") or "").strip() or None,
        "choices": [str(choice) if not isinstance(choice, dict) else choice for choice in (choices or [])],
        "instruction": item.get("instruction"),
        "externalId": str(item.get("external_id") or item.get("externalId") or key),
        "source": str(item.get("source") or "workflow"),
    }
    if isinstance(item.get("details"), dict):
        payload["details"] = item["details"]
    return {"payload": payload, "external_id": payload["externalId"]}


# ---------------------------------------------------------------- delivery


def _stderr_log(*parts, **_kwargs) -> None:
    print(*parts, file=sys.stderr)


class Delivery:
    def __init__(self, base: str, token: str | None, state_dir: Path, *, timeout: float = 20.0,
                 attempts: int = 3, delay: float = 0.5, log=print):
        self.base = base.rstrip("/") + "/api/v1"
        self.token = token
        self.state_dir = Path(state_dir)
        self.ledger = Ledger(self.state_dir)
        self.outbox = Outbox(self.state_dir)
        self.timeout = timeout
        self.attempts = attempts
        self.delay = delay
        self.log = log

    def _post(self, path: str, body: dict) -> dict:
        return request_json("POST", self.base + path, self.token, body, self.timeout)

    def _get(self, path: str) -> dict:
        return request_json("GET", self.base + path, self.token, None, self.timeout)

    def _read_back(self, destination: str, payload: dict, created: dict) -> dict:
        """Return the confirmed item or raise on a definitive mismatch.

        A transport failure while reading back is NOT a mismatch: the item may exist and
        the caller records `written-to-outbox`, not a delivery.
        """
        def probe() -> dict:
            if destination == "feed":
                slug = created["slug"]
                doc = self._get(f"/dispatches/{urllib.parse.quote(slug)}")
                item = doc.get("dispatch") or {}
                if not item.get("id"):
                    raise TransportError("dispatch read-back returned no dispatch")
                if item.get("title") != created["title"]:
                    raise Mismatch(f"read-back title {item.get('title')!r} != {created['title']!r}")
                if item.get("status") != "published":
                    raise Mismatch(f"read-back status {item.get('status')!r} != 'published'")
                return item
            item_id = created["id"]
            doc = self._get(f"/inbox/{urllib.parse.quote(item_id)}")
            item = doc.get("item") or {}
            if not item.get("id"):
                raise TransportError("inbox read-back returned no item")
            if item.get("title") != created["title"]:
                raise Mismatch(f"read-back title {item.get('title')!r} != {created['title']!r}")
            if item.get("folder") not in ("active", None):
                raise Mismatch(f"read-back folder {item.get('folder')!r} is not active")
            if str(item.get("status") or "") in ("closed", "dismissed", "outbox"):
                raise Mismatch(f"read-back status {item.get('status')!r} is not active")
            return item

        return with_retries(probe, attempts=self.attempts, base_delay=self.delay,
                            label="read-back", log=self.log)

    def deliver(self, destination: str, item: dict, key: str) -> dict:
        if destination not in ("feed", "inbox"):
            raise UsageError(f"unknown destination {destination!r}")
        built = feed_payload(item, key) if destination == "feed" else inbox_payload(item, key)
        payload = built["payload"]
        state = f"delivered-to-{destination}"

        # 1. Durable local copy first. This is a local write, so the state says so.
        outbox_path = self.outbox.put(key, {
            "destination": destination,
            "state": "written-to-outbox",
            "item": item,
            "created_at": now_iso(),
        })
        self.ledger.record({
            "key": key, "destination": destination, "state": "written-to-outbox",
            "title": payload.get("title"), "outbox": str(outbox_path),
        })

        # 2. Create at the destination. Retries are safe: the server is idempotent by
        #    slug+content (Feed) or externalId (Inbox).
        attempts = 0
        try:
            def create() -> dict:
                nonlocal attempts
                attempts += 1
                return self._post("/dispatches" if destination == "feed" else "/inbox", payload)

            created_doc = with_retries(create, attempts=self.attempts, base_delay=self.delay,
                                       label="create", log=self.log)
        except HttpRefusal as exc:
            if exc.retryable:
                return self._defer(destination, key, payload, outbox_path,
                                   f"create unavailable: HTTP {exc.status}", attempts=attempts)
            return self._fail(destination, key, payload, outbox_path, f"refused: HTTP {exc.status}",
                              reason="destination_refused", attempts=attempts)
        except TransportError as exc:
            return self._defer(destination, key, payload, outbox_path, f"create transport: {exc}",
                               attempts=attempts)

        created = created_doc.get("dispatch") if destination == "feed" else created_doc.get("item")
        if not isinstance(created, dict) or not created.get("id"):
            return self._fail(destination, key, payload, outbox_path,
                              f"unexpected create response: {json.dumps(created_doc)[:200]}",
                              reason="bad_create_response", attempts=attempts)

        if destination == "feed":
            created = {"id": created["id"], "slug": created.get("slug") or payload["slug"],
                       "title": created.get("title") or payload["title"]}
            try:
                def publish() -> dict:
                    return self._post(f"/dispatches/{urllib.parse.quote(created['id'])}/publish", {})

                published = with_retries(publish, attempts=self.attempts, base_delay=self.delay,
                                         label="publish", log=self.log)
                view = published.get("dispatch") or {}
                if view.get("title"):
                    created["title"] = view["title"]
                if view.get("slug"):
                    created["slug"] = view["slug"]
            except HttpRefusal as exc:
                if exc.retryable:
                    return self._defer(destination, key, payload, outbox_path,
                                       f"publish unavailable: HTTP {exc.status}",
                                       destination_id=created["id"], attempts=attempts)
                return self._fail(destination, key, payload, outbox_path,
                                  f"publish refused: HTTP {exc.status}", reason="publish_refused",
                                  destination_id=created["id"], attempts=attempts)
            except TransportError as exc:
                return self._defer(destination, key, payload, outbox_path,
                                   f"publish transport: {exc}", destination_id=created["id"],
                                   attempts=attempts)
        else:
            created = {"id": created["id"], "title": created.get("title") or payload["title"]}

        # 3. Read back. Nothing is delivered until the product says the item is there.
        try:
            confirmed = self._read_back(destination, payload, created)
        except Mismatch as exc:
            return self._fail(destination, key, payload, outbox_path, f"read-back mismatch: {exc}",
                              reason="readback_mismatch", destination_id=created["id"],
                              attempts=attempts)
        except (TransportError, HttpRefusal) as exc:
            return self._defer(destination, key, payload, outbox_path,
                               f"read-back unconfirmed: {exc}", destination_id=created["id"],
                               attempts=attempts)

        evidence = {
            "destination_id": confirmed.get("id"),
            # Inbox items expose their idempotency identity as orbit_id (the external_id the
            # create carried); Feed items expose it as the slug. Record whichever the product
            # read back so a later reconcile can find the same item.
            "destination_ref": (confirmed.get("slug") if destination == "feed"
                                else (confirmed.get("orbit_id") or confirmed.get("externalId")
                                      or payload.get("externalId"))),
            "read_back_at": now_iso(),
            "read_back": {
                "title": confirmed.get("title"),
                "status": confirmed.get("status"),
                "folder": confirmed.get("folder"),
            },
        }
        self.outbox.put(key, {
            "destination": destination, "state": state, "item": item,
            "created_at": now_iso(), **evidence,
        })
        row = self.ledger.record({
            "key": key, "destination": destination, "state": state,
            "title": payload.get("title"), "attempts": attempts,
            "outbox": str(outbox_path), **evidence,
        })
        return {"ok": True, "state": state, "exit": EXIT_DELIVERED, "key": key,
                "destination": destination, "destination_id": confirmed.get("id"),
                "destination_ref": evidence["destination_ref"],
                "read_back_at": evidence["read_back_at"], "ledger": row}

    def _defer(self, destination: str, key: str, payload: dict, outbox_path: Path, error: str,
               *, destination_id: str | None = None, attempts: int = 0) -> dict:
        self.outbox.put(key, {
            "destination": destination, "state": "written-to-outbox", "item": payload,
            "created_at": now_iso(), "last_error": error,
            "destination_id": destination_id,
        })
        row = self.ledger.record({
            "key": key, "destination": destination, "state": "written-to-outbox",
            "title": payload.get("title"), "attempts": attempts, "last_error": error,
            "destination_id": destination_id, "outbox": str(outbox_path),
        })
        return {"ok": False, "state": "written-to-outbox", "exit": EXIT_OUTBOX, "key": key,
                "destination": destination, "reason": "not_confirmed", "error": error, "ledger": row}

    def _fail(self, destination: str, key: str, payload: dict, outbox_path: Path, error: str,
              *, reason: str, destination_id: str | None = None, attempts: int = 0) -> dict:
        self.outbox.put(key, {
            "destination": destination, "state": "delivery-failed", "item": payload,
            "created_at": now_iso(), "last_error": error, "destination_id": destination_id,
        })
        row = self.ledger.record({
            "key": key, "destination": destination, "state": "delivery-failed",
            "title": payload.get("title"), "attempts": attempts, "reason": reason,
            "last_error": error, "destination_id": destination_id, "outbox": str(outbox_path),
        })
        return {"ok": False, "state": "delivery-failed", "exit": EXIT_FAILED, "key": key,
                "destination": destination, "reason": reason, "error": error, "ledger": row}


class Mismatch(Exception):
    pass


# ---------------------------------------------------------------- commands


def cmd_publish(args) -> int:
    item = load_item(args.item)
    key = str(args.key or item.get("idempotency_key") or item.get("idempotencyKey") or "").strip()
    if not key:
        key = "workflow:" + slugify(item.get("slug") or item.get("title") or "item")
    base, token, token_source = resolve_connection(args.base_url, args.token_env)
    delivery = Delivery(base, token, Path(args.state), timeout=args.timeout,
                        attempts=args.attempts, delay=args.delay,
                        log=(lambda *_a, **_k: None) if args.quiet else _stderr_log)

    previous = delivery.ledger.latest(key)
    if previous and previous.get("state") in ("delivered-to-feed", "delivered-to-inbox") and not args.force:
        # Re-verify rather than re-post: a repeated run must not create a second item,
        # and it must not claim delivery from the ledger alone.
        built = feed_payload(item, key) if args.destination == "feed" else inbox_payload(item, key)
        payload = built["payload"]
        try:
            if args.destination == "feed":
                doc = delivery._get(f"/dispatches/{urllib.parse.quote(payload['slug'])}")
                found = doc.get("dispatch") or {}
            else:
                doc = delivery._get(f"/inbox/{urllib.parse.quote(payload['externalId'])}")
                found = doc.get("item") or {}
        except (TransportError, HttpRefusal) as exc:
            result = delivery._defer(args.destination, key, payload, delivery.outbox.file(key),
                                     f"already-delivered read-back failed: {exc}",
                                     destination_id=previous.get("destination_id"))
            return finish(result, args)
        result = {"ok": True, "state": previous["state"], "exit": EXIT_DELIVERED, "key": key,
                  "destination": args.destination, "already_delivered": True,
                  "destination_id": found.get("id") or previous.get("destination_id")}
        return finish(result, args)

    result = delivery.deliver(args.destination, item, key)
    if args.key_source:
        result["token_source"] = token_source
    return finish(result, args)


def cmd_reconcile(args) -> int:
    base, token, _ = resolve_connection(args.base_url, args.token_env)
    delivery = Delivery(base, token, Path(args.state), timeout=args.timeout,
                        attempts=args.attempts, delay=args.delay,
                        log=(lambda *_a, **_k: None) if args.quiet else _stderr_log)
    outcomes = []
    for entry in delivery.outbox.entries():
        if entry.get("state") not in ("written-to-outbox", "delivery-failed"):
            continue
        if entry.get("state") == "delivery-failed" and not args.include_failed:
            continue
        item = entry.get("item")
        if not isinstance(item, dict):
            continue
        outcomes.append(delivery.deliver(entry["destination"], item, entry["key"]))
    delivered = sum(1 for row in outcomes if row.get("exit") == EXIT_DELIVERED)
    payload = {"ok": delivered == len(outcomes), "reconciled": len(outcomes),
               "delivered": delivered, "outcomes": outcomes}
    print(json.dumps(payload, indent=2) if args.json else
          f"reconciled {len(outcomes)} entr{'y' if len(outcomes) == 1 else 'ies'}: {delivered} delivered")
    return EXIT_DELIVERED if delivered == len(outcomes) else EXIT_OUTBOX


def cmd_status(args) -> int:
    ledger = Ledger(Path(args.state))
    rows = ledger.all()
    latest = {}
    for row in rows:
        latest[row.get("key")] = row
    payload = {"state_dir": str(args.state), "counts": {}, "latest": list(latest.values())}
    for row in latest.values():
        payload["counts"][row.get("state")] = payload["counts"].get(row.get("state"), 0) + 1
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        if not latest:
            print("no deliveries recorded")
        for row in latest.values():
            ref = row.get("destination_id") or row.get("outbox") or "-"
            print(f"{row.get('at')}  {row.get('destination'):5}  {row.get('state'):20}  {row.get('key')}  {ref}")
    return EXIT_DELIVERED


def cmd_hold(args) -> int:
    ledger = Ledger(Path(args.state))
    row = ledger.record({
        "key": args.key, "destination": args.destination, "state": "held",
        "title": args.title, "reason": args.reason,
    })
    result = {"ok": True, "state": "held", "exit": EXIT_HELD, "key": args.key,
              "destination": args.destination, "reason": args.reason, "ledger": row}
    return finish(result, args)


def finish(result: dict, args) -> int:
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        state = result.get("state")
        if state == "delivered-to-feed" or state == "delivered-to-inbox":
            print(f"{state}: {result.get('destination_id')} (read back)")
        elif state == "held":
            print(f"held: {result.get('reason')}")
        else:
            print(f"{state}: {result.get('error') or result.get('reason')} — "
                  f"not delivered; kept in the outbox")
    return int(result.get("exit", EXIT_FAILED))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Deliver a workflow finding to Orbit Feed or Inbox.")
    # Options are accepted before OR after the subcommand. SUPPRESS keeps an unspecified
    # duplicate on the subparser from overwriting a value given in the global position.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--state", default=argparse.SUPPRESS, help="state directory (ledger + outbox)")
    common.add_argument("--base-url", default=argparse.SUPPRESS, help="Orbit base URL (default ORBIT_URL/config)")
    common.add_argument("--token-env", default=argparse.SUPPRESS, help="read the bearer token from this env var")
    common.add_argument("--timeout", type=float, default=argparse.SUPPRESS)
    common.add_argument("--attempts", type=int, default=argparse.SUPPRESS)
    common.add_argument("--delay", type=float, default=argparse.SUPPRESS)
    common.add_argument("--quiet", action="store_true", default=argparse.SUPPRESS)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
    parser.add_argument("--state", default="state", help="state directory (ledger + outbox)")
    parser.add_argument("--base-url", default=None, help="Orbit base URL (default ORBIT_URL/config)")
    parser.add_argument("--token-env", default=None, help="read the bearer token from this env var")
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--attempts", type=int, default=3)
    parser.add_argument("--delay", type=float, default=0.5)
    parser.add_argument("--quiet", action="store_true")
    parser.add_argument("--json", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)

    publish = sub.add_parser("publish", parents=[common])
    publish.add_argument("--destination", required=True, choices=("feed", "inbox"))
    publish.add_argument("--item", required=True, help="path to the item JSON, or - for stdin")
    publish.add_argument("--key", default=None, help="stable idempotency key")
    publish.add_argument("--force", action="store_true", help="re-run even if the ledger says delivered")
    publish.add_argument("--key-source", action="store_true", help=argparse.SUPPRESS)

    reconcile = sub.add_parser("reconcile", parents=[common])
    reconcile.add_argument("--include-failed", action="store_true")

    sub.add_parser("status", parents=[common])

    hold = sub.add_parser("hold", parents=[common])
    hold.add_argument("--key", required=True)
    hold.add_argument("--destination", required=True, choices=("feed", "inbox"))
    hold.add_argument("--reason", required=True)
    hold.add_argument("--title", default="")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "publish":
            return cmd_publish(args)
        if args.command == "reconcile":
            return cmd_reconcile(args)
        if args.command == "status":
            return cmd_status(args)
        if args.command == "hold":
            return cmd_hold(args)
        return 2
    except UsageError as exc:
        print(f"deliver: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
