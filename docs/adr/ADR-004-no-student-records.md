# ADR-004: No student accounts or student-level records

**Status:** Accepted

## Context

The brief says to keep student-level records outside the first release, to keep
student names, photos and individual marks out of AI prompts, and to support
"class-level scores and optional question-level aggregate counts".

Frappe Learning was reviewed as an assessment reference and models quizzes around
enrolled students and submissions (see [REFERENCES.md](../REFERENCES.md) §5).

## Decision

There is no student table, no student identifier, and no per-student column
anywhere in the schema. `quiz_results` stores a class-level row with an explicit
`present_count`; `quiz_question_results` stores `correct_count` and
`incorrect_count` per question.

## Consequences

Good:
- The most sensitive category of data in a school system simply is not present,
  so it cannot leak, cannot reach an AI provider, and cannot appear in a backup.
- Data-protection obligations are substantially narrower.
- Reports are honest by construction: a denominator is stored rather than inferred.

Bad:
- Per-pupil progress tracking is impossible without a schema change. That is the
  intended trade for this release, not an oversight.
- A teacher who wants to record an individual mark has nowhere to put it, and
  will use the free-text class log. That is a known rough edge.
