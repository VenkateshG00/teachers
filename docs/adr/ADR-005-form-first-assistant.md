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
