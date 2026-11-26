# ADR-008: Diagrams are validated data, not markup

**Status:** Accepted

## Context

The brief gives a concrete acceptance test: "'3 groups of 4 pencils' must show
three groups of four and match `3 × 4 = 12`." It also requires rendered content to
be sanitised.

The tempting shortcut is to ask the model for SVG, or for Markdown with an image.

## Decision

The model returns a small numeric payload and a `kind`
([worker/ai/schemas.ts](../../worker/ai/schemas.ts)). Zod bounds it,
`checkDiagramConsistency` re-derives every arithmetic claim it makes, and
[src/components/Diagram.tsx](../../src/components/Diagram.tsx) draws it with our
own SVG components.

A diagram whose caption disagrees with its own numbers is rejected before storage.

## Why not model-authored SVG

- It would be unvalidated markup entering the DOM — the exact shape of an XSS
  problem, and impossible to sanitise confidently.
- A model cannot reliably produce an SVG whose *picture* matches its *caption*.
  Numbers it can produce reliably; geometry it cannot.
- Our renderer can size the same diagram for a phone and a projector from one
  payload, which model-authored SVG cannot.

## Consequences

Good:
- The acceptance test is enforced mechanically, with cases in
  [tests/unit/diagram.test.ts](../../tests/unit/diagram.test.ts) including the
  subtle one: a caption of `2 x 6 = 12` is *arithmetically true* but describes a
  different picture, and is rejected.
- There is no `dangerouslySetInnerHTML` anywhere in the application.
- Diagrams work offline, in print, and in Class Mode with no extra path.

Bad:
- Only eight diagram kinds exist. Anything else is unavailable until a kind is
  added, which is a code change in two places (schema and renderer).
- An inconsistent diagram is **dropped** rather than failing the whole generation.
  A lesson with correct text and no picture is still useful, and the alternative
  spends another unit of a very small daily quota on a retry.
