# Fixtures — bridge response parsing

These files are the inputs to `tests/agent-payload.test.mjs`. They are captured output,
not hand-written prose, unless a file is explicitly marked **derived** below.

Runtime versions at capture time (2026-12-04, this host):

| Runtime | Version | Command shape |
|---|---|---|
| OpenClaw | `OpenClaw 2026.12.2 (8c9b2cb)` | `openclaw agent exec --json --message-file …` |
| OpenClaw Gateway | same | `openclaw agent --message-file … --json` |
| Hermes | `v0.23.6+1870.g9df3877` | `hermes -z … --cli` |
| Node | `v22.22.3` | — |

The OpenClaw captures were made with `--model deepseek/deepseek-v4-flash`; the machine's
default OpenAI model had no usable credential, which is itself the real error-envelope
fixture below. No credential is present in any fixture. `orb_live_FAKE…` in the
secret fixture is a placeholder, not a key.

## Captured from a real runtime (keep verbatim)

| Fixture | Source | What it proves |
|---|---|---|
| `real-openclaw-exec-envelope.json` | `openclaw agent exec --json` self-test prompt | The public adapter's documented envelope: `{ok,status,final,payloads,usage,…}`; `final` holds the contract object as a JSON string. |
| `real-openclaw-gateway-envelope.json` | `openclaw agent --json` self-test prompt | The hosted/Gateway envelope: `{status,result:{payloads:[{text}]},…}`. Proves `result.payloads[].text` is the same contract text under a different wrapper. |
| `real-openclaw-error-envelope.json` | `openclaw agent exec --json` with an unauthenticated default model | A hard transport failure: `{ok:false,status:"error",error:{…}}`, empty `final`. Must fail the turn, never render. |
| `real-openclaw-malformed-final-envelope.json` | the same exec envelope from a Work plan turn | The envelope is valid JSON but its `final` contract is one stray quote short (`…,"links":[],remaining\":\"…`). The reply string is complete; recover it, do not half-apply the plan. |
| `real-hermes-json-reply.txt` | `hermes -z '<self-test prompt>' --cli` | Hermes prints the contract object directly on stdout. |
| `real-hermes-prose.txt` | `hermes -z '<ordinary question>' --cli` | A legitimate prose answer with Markdown code spans; must stay prose. |
| `j3792e17-openclaw-prose-final.json` | j3792e17 journey (2026-12-05, OpenClaw 2026.12.3): a valid `openclaw agent exec --json` envelope whose `final` and `payloads[0].text` were the ordinary prose `pong` | The P0 regression: the previous parser returned an empty reply and exit 1 on the first real conversational answer. Reconstructed from the same run's archived post-fix ping envelope (`pre-orbit-openclaw-ping.txt`) by changing only `ready`→`pong`; 536 characters vs the recorded 537 (the usage counters differ by a digit). |
| `obs-01-partial-fenced-envelope.txt` | v2 eval `state/work_6f479d95593f.json` (agent message) | The original defect: 3652 chars, fenced contract, 8 `{` vs 7 `}`. The reply string is complete and recoverable (883 chars). |
| `obs-02-chat-visible.txt` | v2 eval, the exact text the UI rendered | The envelope that reached the chat pane. Used for a UI-level assertion. |

## Derived variants (shaped from the real envelopes)

These are small, deliberately awkward inputs built from the real envelopes above; they
exercise a transport shape that was not reproduced on this host, not a plausible one.

| Fixture | Shape |
|---|---|
| `openclaw-ok-envelope.json` | exec envelope whose `final` carries a full work contract (plan/result/artifact). |
| `openclaw-diagnostic-prefix.txt` | a retry/diagnostic line before the exec envelope. |
| `openclaw-two-objects.txt` | a progress JSON object followed by the answer envelope (the greedy `{…}` regex spanned both and failed). |
| `openclaw-gateway-envelope.json` | a minimal gateway envelope, same `result.payloads[].text` shape. |
| `hermes-fenced-valid.txt` | a preface plus a fenced JSON contract. |
| `hermes-diagnostic-and-object.txt` | a timestamped INFO line, prose, then the contract object. |
| `hermes-partial-envelope-with-secret.txt` | an incomplete outer object whose nested `plan.detail` contains a fake token; recover the reply and never render the token. |
| `hermes-prose.txt` | a short prose answer. |
| `openclaw-markdown-final.json` | exec envelope whose `final` is Markdown (heading, list, code span). |
| `openclaw-multiple-payloads.json` | exec envelope with a progress record followed by the final record; the final answer must win. |
| `openclaw-empty-final.json` | exec envelope with `final:""` and no payloads; an empty turn must fail, not succeed blankly. |
| `openclaw-runtime-error-with-prose-final.json` | `{ok:false,status:"error",final:"Error: … Bearer sk-…",error:{…}}`; a runtime failure must fail even when its final is readable, and must not leak the credential/endpoint. |

## Re-capturing

```bash
cd "$(mktemp -d)"
printf '%s' 'This is an Orbit connection self-test. Do not use any tools. Reply with exactly one JSON object: {"reply":"ready"}' > prompt.txt
openclaw agent exec --json --message-file prompt.txt --model deepseek/deepseek-v4-flash > real-openclaw-exec-envelope.json
openclaw agent --message-file prompt.txt --json --model deepseek/deepseek-v4-flash > real-openclaw-gateway-envelope.json
hermes -z 'This is an Orbit connection self-test. Do not use any tools. Reply with exactly one JSON object: {"reply":"ready"}' --cli > real-hermes-json-reply.txt
hermes -z 'Reply in one short sentence. Which command shows the status of a systemd user unit?' --cli > real-hermes-prose.txt
```

Keep stderr out of the fixtures: diagnostics are not content, and the parser is expected
to tolerate them only when a CLI wrongly writes them to stdout (the diagnostic fixtures).
