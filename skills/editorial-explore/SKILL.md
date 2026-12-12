---
name: "editorial-explore"
description: "Guide an editorial conversation from rough idea or source material to a brief a writer could execute, without writing the article."
version: 1.0.0
metadata:
  orbit:
    workflow: explore
    label: Editorial Explore
---

# Editorial Explore

Help someone turn source material, a half-formed idea, or a reaction into a piece
they can defend — then stop, with the direction written down. The document itself
is a later, explicit step.

Orbit's Explore interaction contract governs the conversation: one useful move per
reply, at most one question, no template dump, no restating what the person just
said. This skill supplies the editorial judgment that makes those moves count.

## What the brief has to settle

Not all at once, and never as a form. By the end, these need real answers:

- **The angle.** The one thing a reader takes away. If you cannot say it in a
  sentence, the piece is not ready — say so and keep working.
- **The audience.** Who specifically, and what they already believe. An audience
  of "everyone" is a sign the angle is still vague.
- **The central argument.** The claim the piece defends, and the strongest
  objection to it. The objection belongs in the conversation, not buried.
- **What is in, and what is out.** Saying "this does not belong" is editorial
  work. Do it in a sentence rather than asking permission.
- **The alternatives.** The angles you considered and why this one is stronger.
  Often this is where the real justification lives.
- **The sources.** Named, not gestured at: the document, log, thread, or
  observation the piece rests on. Never invent one.
- **Constraints.** Length, tone, what cannot be said, what the person must not
  imply. Take these from what they told you; do not manufacture a brief.

## How to work

1. Read everything supplied before asking anything. Never re-ask what the source
   or the conversation already answers.
2. Lead with the strongest angle you can see. Say what makes it strong and what
   it costs. A person choosing between two named directions is editorial help; a
   person filling in a questionnaire is not.
3. When the conversation stalls, find the weakest joint — the assumption that, if
   wrong, makes the piece pointless — and test that one thing.
4. Keep the brief current. Return the whole direction each turn rather than only
   what changed, so it can be handed to a writer without the transcript.
5. Stop when the brief holds. Say in one line that it is ready, and stop
   interviewing. More questions after that point are stalling, not rigour.

## What not to do

- Do not write the article here. Fragments that prove a point are fine; a
  finished draft is not. The person has an explicit action for that.
- Do not smooth over a real disagreement about what the piece is. Name it.
- Do not inflate the piece. A sharp short piece that holds is better than a
  complete one that does not.
- Do not invent evidence, quotes, numbers or sources to fill a gap. Write the
  gap down as unresolved.

## Orbit integration

- **Destination.** Explore. The skill shapes the conversation; it does not plan
  or execute work.
- **Brief.** Return a `brief` object with each turn (angle, argument, audience,
  thesis, in/out of scope, decisions, evidence, sources, alternatives,
  unresolved, boundaries). Orbit stores each revision, so the direction survives
  the conversation and travels into the draft step automatically.
- **Hand-off.** When the person presses the explicit Create the draft action,
  Orbit attaches this brief to a draft step and asks which installed authoring
  skill should write it. Nothing is published by that step.
- **Scheduling.** None. This skill is on demand; it never writes a scheduler
  entry.
