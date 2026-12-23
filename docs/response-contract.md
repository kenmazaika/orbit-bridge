# Agent response contract

The bridge asks the agent for one JSON object, but the runtime on the other end of the
adapter does not always hand back that object directly. This document is the contract
between a runtime's stdout and the reply a person sees. The parser is the only place that
knows about transport; nothing below the `reply` line may reach the chat pane.

Implemented in [`agent-payload.mjs`](../agent-payload.mjs) (`agentPayload`) and consumed by
[`agent-openclaw.mjs`](../agent-openclaw.mjs), [`agent-hermes.mjs`](../agent-hermes.mjs) and
[`bridge.mjs`](../bridge.mjs).

## Supported invocations

| Adapter | Invocation | What stdout usually is |
|---|---|---|
| OpenClaw | `openclaw agent exec --json --message-file <f>` | One envelope: `{ok, status, final, payloads[], usage, …}`. `final` is the model's own text. |
| OpenClaw Gateway | `openclaw agent --json --message-file <f>` | One envelope: `{status, result:{payloads:[{text}], …}}`. |
| Hermes | `hermes -z <prompt> --cli` | Plain text, or the contract object when the prompt asks for JSON. |

The adapter's own stdout is always one JSON object: the contract fields plus `reply`. A
non-zero exit means the turn failed; an empty `reply` is never a successful turn.

## The ten input classes

| # | Input | Parser behavior | Exit | Person sees |
|---|---|---|---|---|
| 1 | Ordinary prose, top level (`pong`, a sentence) | The prose is the reply. Leading known diagnostic lines are stripped. | 0 | The prose. |
| 2 | Markdown (headings, lists, code spans/fences) | Markdown is prose; it is preserved byte-for-byte apart from secret redaction. A leading fenced *contract* is parsed as a contract, not prose. | 0 | The Markdown. |
| 3 | Structured Orbit action result (`{"reply":…,"plan":…,"result":…,"artifact":…,"state":…}`) | The whole contract is the payload. `reply` is forwarded; every understood contract field (`plan`, `result`, `artifact`, `state`, `continue`, …) is preserved. Transport fields are dropped. Optional `plan.items` / `result.items` are filtered to contract-shaped entries (see invariant 7). | 0 | `reply`, with the structured fields applied by the bridge. |
| 4 | Valid runtime envelope wrapping any of the above | The envelope is unwrapped. Carriers are tried in contract order: top-level `final`, `result.final`, then payload/output records (last record first), then remaining text fields. A carrier is prose when it does not begin with `{`/`[` and has no `"reply":` marker outside code. | 0 | The inner answer/contract, never the envelope. |
| 5 | Multiple output records | Later stdout objects win over earlier ones; within an envelope, the explicit `final` answer wins over earlier payload records. Progress records are not reported as the answer. | 0 | The final record's answer. |
| 6 | Partial or malformed structured output | A complete `"reply"` string is recovered even when the object around it is truncated or one brace short. Recovery is marked `recovered:true`; an unterminated reply gets an explicit "cut off mid-message" notice. Machine fields from a malformed object are **not** half-applied. | 0 | The recovered reply plus the notice. |
| 7 | Empty response (no text, empty `final`, empty payloads) | Typed failure: `reply:''`, `unreadable:true`, reason `empty output` or `JSON without a readable reply`. Raw stdout is saved locally. | 1 | The bridge reports a failed step; nothing is posted as an answer. |
| 8 | Genuine runtime error (`{ok:false}`, `status:"error"`, or an `error` object) | Checked **before** carrier extraction. Typed failure with `runtimeError:true`. The error text is never returned — it can carry an endpoint, an auth header or a credential. | 1 | A failed step; the raw output stays in the local cache. |
| 9 | Diagnostic output (CLI retry lines, timestamped INFO/WARN on stdout) | Known leading diagnostic lines are stripped before the answer is taken. Diagnostics after a valid object do not displace it. | 0 | Only the answer. |
| 10 | Unreadable structured dump (transport JSON with no recoverable reply) | Typed failure. The raw object is **never** forwarded. | 1 | A failed step; raw output saved to `~/.cache/orbit-bridge/last-agent-output.txt` (0600). |

## Invariants

1. **Transport is not the answer.** No `ok`, `status`, `usage`, `sessionId`, `provider`,
   `model`, `payloads` or raw envelope text reaches the chat pane.
2. **Empty is not success.** An empty `reply` makes the adapter exit non-zero; the bridge
   rejects the step rather than posting a blank answer.
3. **A failed execution is not a reply.** A runtime error envelope fails even when its
   `final` contains a readable error sentence.
4. **The final answer outranks earlier records.** `final` is preferred over `payloads`;
   within a payload array the last record is the final one.
5. **Recovery is explicit.** A reply recovered from a malformed object carries
   `recovered:true` (and a truncation notice when the string itself was cut).
6. **Secrets are redacted** from every reply and every user-facing error line
   (`redactSecrets`). The unredacted raw output is kept local, 0600, for diagnosis only.
7. **Action items are filtered, never guessed.** Optional `plan.items` and `result.items`
   keep only entries that are objects with a non-empty string `id`. A present `status`
   must be one of the contract statuses (`pending`, `active`, `done`, `failed`, `skipped`,
   `not_run`; case-insensitive, normalized to lowercase) or the entry is dropped.
   `result.items` must carry a status (the server ledgers them by status); `plan.items`
   may omit one because a proposed plan's status is server-defaulted from its disposition.
   A non-list `items` field is removed rather than forwarded. Payloads without `items`
   pass through unchanged, so old plans and results behave exactly as before.

## Fixtures

Each class is pinned by a fixture in [`fixtures/`](../fixtures/README.md) and a test in
[`tests/agent-payload.test.mjs`](../tests/agent-payload.test.mjs) or
[`tests/agent-workspace.test.mjs`](../tests/agent-workspace.test.mjs). The regression that
motivated this contract — ordinary prose `pong` inside a valid OpenClaw envelope producing
an empty reply and exit 1 — is `fixtures/j3792e17-openclaw-prose-final.json`.

## Parity corpus (the wire contract, executable)

[`parity/cases.json`](../parity/cases.json) is the machine-readable form of this document:
37 cases, each an input plus the exact object `agentPayload()` must return. The corpus pins
the parser's git blob SHA-1, so editing `agent-payload.mjs` without regenerating it fails
`tests/parity-corpus.test.mjs`.

The hosted edition (`orbit-cloud/bin/agent-payload.mjs`) vendors this parser **byte-for-byte**.
Its copy of the corpus lives at `orbit-cloud/tests/fixtures/bridge-parity/cases.json`; its
`tests/bridge-parity.test.mjs` pins the same blob and cases, and `npm run check:parity` in that
repo compares both checkouts live. A parser change is not complete until the corpus is
regenerated and copied to the hosted edition.

The same mechanism carries the result-delivery contract: [`result-delivery.mjs`](../result-delivery.mjs),
[`parity/result-delivery-probe.mjs`](../parity/result-delivery-probe.mjs) and
[`parity/result-delivery.cases.json`](../parity/result-delivery.cases.json) are vendored
byte-for-byte into the hosted edition and compared by the same parity check. See
[`docs/result-delivery.md`](result-delivery.md).

```
node scripts/export-parity-cases.mjs   # regenerate after ANY parser or fixture change
```
