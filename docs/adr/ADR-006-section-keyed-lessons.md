# ADR-006: A lesson is a section-keyed document

**Status:** Accepted

## Context

The brief requires that "Regenerating the practice section must preserve teacher
edits in the explanation, activity, and other sections."

Oak's Aila solves the equivalent problem with a JSON Patch protocol: the model
emits typed patch operations, each validated against a schema for the key it
targets.

## Decision

A lesson body is `sections: Record<SectionKind, LessonSection>` with a canonical
order and a per-section schema
([shared/lesson.ts](../../shared/lesson.ts)). Regenerating a section validates the
model's output against that one section's schema and writes only that key.

A full patch protocol was **not** adopted.

## Rationale

Aila needs patches because it streams an evolving document through a multi-turn
chat. This assistant is form-driven (ADR-005) and regenerates whole named
sections, so "replace one key" is sufficient — and far less code to get wrong.

The guarantee then holds **by construction rather than by a merge rule**: the
other sections are not in the request, not in the response, and not in the write
path. `replaceSection` reuses the other section objects by reference, which
[tests/unit/lesson.test.ts](../../tests/unit/lesson.test.ts) asserts directly.

## Consequences

Good:
- The acceptance criterion is structural. There is no merge to review.
- Each section carries its own `origin` and `revision`, so the UI can label which
  parts are AI-written, which the teacher edited, and what changed.
- The projector projection can allowlist section kinds (ADR-007 and
  [shared/present.ts](../../shared/present.ts)).

Bad:
- A change that spans sections (renaming a term everywhere) is several writes.
- Sections are a fixed set. A subject needing a genuinely new section kind
  requires a schema change — though in practice the eight sections have covered
  every subject tried, which was the point of choosing generic names.
