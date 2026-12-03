# ADR-005: The assistant is form-first, not chat-first

**Status:** Accepted

## Context

The brief names two references with different shapes and asks for an explicit
tie-break: "If Aila and Lesson Loom suggest different approaches, choose the one
that makes the teacher's first useful action fastest."

Oak's Aila is chat-first: a conversation that builds a lesson over several turns.
Lesson Loom is form-first: a short wizard, then one structured draft to edit.

## Decision

Form-first, and shorter than Lesson Loom's four steps.

Subject, grade, topic and learning objectives already exist on the
`syllabus_topics`, `classes` and `schedule_slots` records. Opening the assistant
from a planner period pre-fills all of them, leaving the teacher to choose a mode
and a language and press one button.

## Consequences

Good:
- The first useful action is one tap from Today.
- A form maps cleanly onto an idempotency key, which matters when the free AI
  quota may be as low as ~20 requests per day: a retry of the same submission
  costs nothing.
- No conversation state to store, which keeps the database and the free tier small.

Bad:
- Open-ended iteration ("make it shorter, now add a starter") is not supported as
  a conversation. The substitute is per-section regeneration with an optional
  instruction, which covers most of the need in one round trip but is not as
  fluent.
- A teacher who wants to think out loud has the **Ask a Question** mode, which is
  single-turn and does not remember the previous answer.
  **Amended 2026-12-03 — this consequence no longer holds.**

## Amendment, 2026-12-03: Ask a Question remembers four turns

The decision above stands; one of its accepted consequences does not.

Single-turn was chosen for two reasons, and only one of them survived contact
with use. "No conversation state to store" is still true and still the reason
nothing is written to the database: the transcript lives in React state and
dies with the page.

The other reason — token cost against a ceiling measured at 8,000 per minute
for the whole school — turned out to cut the other way. A follow-up such as
"why?" or "what about class 7?" was not merely unanswered; it was answered
*wrongly*, because the model had no way to know the question was a follow-up.
That wrong answer cost a request out of the same allowance the single-turn
rule was protecting, and then the teacher asked again.

So the assistant now receives the last **four** turns, bounded in
`AiChatSchema` rather than by client discipline, at roughly 500 tokens. The
injection concern is answered by the cap plus fencing every turn exactly as
the question is fenced, so the surface no longer grows with the conversation.

What has NOT changed: the form-first assistant for producing a lesson or a
quiz. This amendment is about the chat panel only, and nothing here makes the
chat a place where material is authored — rule 6 of the chat system prompt
still sends a teacher to the Assistant for that.
