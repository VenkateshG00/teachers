# Architecture decision records

One short record per decision that would be expensive to reverse or that a reader
would otherwise reasonably question. Each states the context, the decision, the
alternatives considered, and the consequences — including the bad ones.

| ADR | Decision | Status |
|---|---|---|
| [ADR-001](ADR-001-single-worker-origin.md) | One Cloudflare Worker serves both the PWA and `/api` | Accepted |
| [ADR-002](ADR-002-rls-as-enforcement.md) | Row Level Security is the enforcement layer; the API is defence in depth | Accepted |
| [ADR-003](ADR-003-local-times-not-instants.md) | Schedule rules store local `HH:MM` plus a workspace timezone | Accepted |
| [ADR-004](ADR-004-no-student-records.md) | No student accounts or student-level records in this release | Accepted |
| [ADR-005](ADR-005-form-first-assistant.md) | The assistant is form-first, not chat-first | Accepted |
| [ADR-006](ADR-006-section-keyed-lessons.md) | A lesson is a section-keyed document, not a patch stream | Accepted |
| [ADR-007](ADR-007-offline-strategy.md) | Private content lives in account-scoped IndexedDB, never in the service worker cache | Accepted |
| [ADR-008](ADR-008-data-driven-diagrams.md) | Diagrams are validated data rendered by our own SVG components | Accepted |
| [ADR-009](ADR-009-own-xlsx-reader.md) | A small in-house `.xlsx` reader instead of a spreadsheet library | Accepted |
| [ADR-010](ADR-010-postgres-rate-limiting.md) | Rate limiting and quota accounting live in Postgres | Accepted |
