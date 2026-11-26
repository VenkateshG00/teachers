# ADR-009: A small in-house `.xlsx` reader

**Status:** Accepted

## Context

Timetable import must parse a file the user supplies. That is the most dangerous
input this application accepts.

The Obsidian planner reference notes that it never parses user-supplied Excel and
uses a write-only library specifically to avoid the risk
([REFERENCES.md](../REFERENCES.md) §2). LessonWell must import, so that option is
not available.

The widely used pure-JavaScript reader has had prototype-pollution and
denial-of-service advisories, and its npm distribution has at times lagged its
published fixes. Heavier alternatives are Node-oriented and awkward in a Worker.

## Decision

[worker/sheets/read.ts](../../worker/sheets/read.ts) reads exactly the subset the
import template needs — one worksheet, shared strings, inline strings, numbers —
over `fflate`, a small focused inflate implementation.

Defences, all tested in [tests/unit/sheets.test.ts](../../tests/unit/sheets.test.ts):
- the compressed file is capped before inflation,
- the zip **entry count** is capped, so an archive with a million members is refused,
- per-entry and total decompressed sizes are capped (zip bomb),
- only the three entries we need are inflated, so an embedded macro or image is
  never touched,
- the XML is scanned with bounded expressions, not parsed into a DOM, and no DTD
  or external entity is resolved.

## Consequences

Good:
- No parser dependency with a history of advisories, and `npm audit` reports zero.
- It runs in a Worker with no Node polyfills.
- The threat model is one 200-line file that can be read in full.

Bad:
- It handles a subset. A file using features outside that subset — styles that
  change a value's meaning, dates as serial numbers in unusual formats, a second
  worksheet — will not import, and the error must be clear about why.
- Maintenance is ours. If the template grows, the reader grows.
- Export is also ours: `write.ts` emits every cell as an inline string, which
  keeps a class code like `007` from becoming `7`, at the cost of a larger file.
