# Stage B — independent research protocol

Stage B answers the commission. It does not re-select the question, re-read the selector's context, or
inherit the selector's preferred answer.

## 1. The isolation checklist

Before starting, confirm:

- [ ] I have the `commission.json` path and nothing else from Stage A.
- [ ] I have not opened the audit file, the user's goals, prior runs, the full question ledger, or the
      selector's notes.
- [ ] I am in a fresh context, or the runtime has given me one.
- [ ] I will use live external sources, not a pre-packaged summary.

If the runtime cannot provide a fresh context, stop and report the isolation failure. Do not run Stage B in
the selector's context and call it independent.

If a tool result surfaces a forbidden file, ignore its content. Independence means independent judgment,
not ignorance of the use case: the commission's application context is allowed and intentional.

## 2. Plan first

Write 4–7 lines:

- the sub-questions;
- what evidence would settle each;
- where that evidence lives;
- what would falsify the emerging answer.

Do not start with a conclusion and collect support for it.

## 3. Source hierarchy

1. **Primary**: the paper, filing, pricing page, repository, changelog, dataset, documentation, raw
   interview, or the artifact itself.
2. **Independent analysis**: a third party that states its method and data.
3. **Secondary**: commentary, summaries, news. They orient; they do not settle.

Prefer the primary source even when it is less convenient. A screenshot of a dashboard is not a conversion
rate. A vendor's benchmark is a vendor's benchmark.

## 4. Evidence classes

Keep these separate in the record:

- **Causal evidence** — an intervention and an outcome, with a design that supports the link.
- **Observed implementation** — the artifact exists and does what it says; verified directly.
- **Self-reported result** — the subject claims an outcome; no independent verification.
- **Inference** — your conclusion from the above; label it.

Do not upgrade a self-reported result to an observed one, or an inference to a finding.

## 5. Depth

- 8–20 substantive sources, or a focused teardown supported by a few strong primary artifacts plus
  independent checks.
- A three-result summary is not research. If the evidence is thin, say so and lower confidence.
- Go one level deeper than page one: the value is in what a summary would miss.
- For a cross-domain transfer, name the mechanism and name where the analogy breaks in this context.
- For a teardown, verify what the artifact actually does, not what its marketing says.

## 6. Never fabricate

No invented sources, numbers, quotes, studies, or outcomes. A missing source is data: record it as a gap.
If a number is single-source, label it `[single source]`. If an answer cannot be supported, say so.

## 7. The research record

```markdown
# Research — <question>
**Commission:** <id> · **Completed:** <date>

## Question
## Direct answer
<3–8 sentences, confidence stated>

## Significant findings
<6–12 items: claim, evidence, source>

## Evidence
<URL + what it establishes; flag primary sources>

## Example teardown
<what the real artifact actually does; verified vs claimed>

## Counter-evidence and competing explanations
## Limits of the transfer
<what would not carry over to this context>

## Limitations and unresolved uncertainties
## Sources
<numbered, full URLs>

## Confidence
<low / medium / high, one line each>
```

It must stand alone for a reader who never sees the commission.

## 8. Handoff to the editorial gate

Write the research record before the gate. The gate may see the commission, the record, the Stage A audit,
and the user's focus; it judges relevance and credibility, so it is allowed the context the researcher was
denied. The gate scores; it does not publish.

## 9. Failure handling

- Retry a failed search or fetch at most twice.
- If a source is unavailable, record the gap; do not substitute a weaker claim silently.
- If the premise collapses, write that down. A negative finding is a valid research result.
- Never leave the question in `researching` without a reason and a failure record.
