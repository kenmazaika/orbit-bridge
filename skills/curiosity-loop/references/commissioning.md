# Commissioning a discovery (Stage A)

The commission is nearly the whole input Stage B receives. It must be concrete, neutral, and free of the
commissioner's identity.

## Shape

1. **Type and format.** One of the investigation types (A–H) and one deliverable format (collection, deep
   dive, comparative, cross-domain, visual, explainer).
2. **Subject.** The actual thing: a named site, work, person, project, practice, or phenomenon.
3. **Context.** Enough factual background and scope for the investigator to start well.
4. **Starting discoveries.** Links, and what you actually saw in them. These are a floor, not a ceiling.
5. **What further investigation should uncover.** The open questions, the comparison, the body of work.
6. **Why it is interesting.** Neutral, plus one line naming the shared practice or problem that makes it adjacent to the user's interests (no private details). Not "this would help the user decide X".
7. **What credibility looks like.** Artifacts to inspect, sources to verify, limitations to check.

## Rules

- No preferred conclusion, no recommended use, no "find evidence that".
- Never include the user's private context, project names, or metrics.
- A candidate without a concrete artifact is not ready to commission.
- Stage B may reject the premise, replace the examples, or find a better angle. Say so in the commission.

## Test

- Can an honest investigator conclude this is not worth publishing? If not, rewrite.
- Is there something to open, not just something to search?
- Would the result be interesting to someone who does not share the user's projects?

Register:

```
python3 scripts/curiosity.py new --question "..." --commission-file <path> \
  --discovery-file <path> --slug <kebab>
```
