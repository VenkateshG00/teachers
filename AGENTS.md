# Instructions for AI coding agents

This file is the entry point for an AI agent working in this repository. It is
deliberately short and points at the documents that hold the detail.

## 1. Project context

**Project:** LessonWell — a private, invite-only workspace for school teachers.
**Purpose:** plan classes, prepare teaching materials, teach from saved lessons,
manage school work, and decide what to revise. Every school subject is supported
through configurable curriculum data.
**Primary users:** one Super Admin (the school owner) and invited teachers.
**Budget:** strictly $0. Free tiers only. Never enable billing or add a paid
fallback.

## 2. Source of truth

Read the relevant documents before a significant change:

| Question | Document |
|---|---|
| What are we building, and what is out of scope? | [docs/PRD.md](docs/PRD.md) |
| How does the system fit together? | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| What data exists? | [docs/DATABASE.md](docs/DATABASE.md) |
| What are the API contracts? | [docs/API.md](docs/API.md) |
| What must be protected, and how? | [docs/SECURITY.md](docs/SECURITY.md) |
| How should code be written here? | [docs/CODE_STYLE.md](docs/CODE_STYLE.md) |
| How do we know it works? | [docs/TESTING.md](docs/TESTING.md) |
| What should it look and feel like? | [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) |
| What are the user journeys? | [docs/UX_FLOWS.md](docs/UX_FLOWS.md) |
| Why was it done this way? | [docs/adr/](docs/adr/) |
| What is actually finished and verified? | [docs/STATUS.md](docs/STATUS.md) |

Do not contradict these documents without first naming the conflict.

## 3. Non-negotiable rules

These exist because breaking one has consequences that are not obvious from the
diff. If a change touches any of them, say so explicitly in your summary.

1. **Access control lives in the database.** A new table needs a policy in
   `supabase/migrations/0006_rls.sql`. Every policy must test
   `app_is_active_member(workspace_id)`, or suspension stops working for that
   table. See [ADR-002](docs/adr/ADR-002-rls-as-enforcement.md).
2. **Never accept `workspace_id`, `owner_id`, `role` or `status` from a request
   body.** They come from the authenticated session. Every request schema in
   `shared/api.ts` is `.strict()` so an unexpected field is rejected rather than
   ignored. This is the mass-assignment guard.
3. **`shared/present.ts` is a security boundary.** It builds the Class Mode and
   printed-worksheet payloads from an allowlist. Widening it can put a quiz
   answer on a projector in front of a class.
4. **The service worker must never handle `/api`.** See
   [ADR-007](docs/adr/ADR-007-offline-strategy.md).
5. **Secrets stay in the Worker.** The browser receives only the Supabase URL,
   the anon key and the VAPID *public* key, all through `/api/config`. The
   service-role key must never appear in `src/`.
6. **Use `userClient` for data access.** `serviceClient` bypasses RLS and is
   confined to administration, audit writes, the quota functions and the
   scheduled sweep. Every one of those call sites checks authorisation first.
7. **Validate AI output against the same schemas the editor uses.** The model has
   no tools and no authority; treat its response as untrusted data.
8. **Do not add a dependency to save a small amount of code.** Prefer ~100 lines
   you understand. See [ADR-009](docs/adr/ADR-009-own-xlsx-reader.md).

## 4. Before implementing

1. Read the relevant documentation above.
2. Read the existing code; match its patterns rather than introducing new ones.
3. Identify the affected files, any database or API change, and the tests needed.
4. For anything non-trivial, write a short plan before editing.

## 5. While implementing

- Make focused changes. Do not reformat or refactor unrelated code.
- Comments should explain **why**, record a trade-off, or flag something
  non-obvious. Do not restate what the code says.
- Put a comment at the point of implementation for anything security-relevant,
  so a reviewer sees the reasoning in the diff.
- Mirror any change to a Postgres enum in `shared/constants.ts`, and vice versa.
- If you add a durable table, add it to `scripts/lib/tables.mjs` or the backup
  test will fail — which is the intended behaviour.

## 6. Validation

Run `npm run verify` (lint → typecheck → tests → build). It must exit 0.

- `npm run lint` runs with `--max-warnings=0`.
- `npm run typecheck` checks **two** TypeScript projects. The client and the
  Worker see different global types on purpose; linting uses both configs for the
  same reason. Do not merge them into one.
- Integration tests run against real PostgreSQL in WebAssembly, so an RLS change
  is genuinely tested. Add a case when you change a policy.
- The build fails if the service worker's precache manifest is missing the app
  shell. That assertion has already caught one real defect; do not weaken it.

## 7. Reporting

State plainly what you changed, what you ran, and what you did **not** verify.

- Never describe a check as passing unless you ran it and saw it pass.
- Distinguish *implemented* from *verified*. Anything needing live credentials,
  a deployed origin or a physical Android device is unverified here, and
  [docs/STATUS.md](docs/STATUS.md) must be updated to say so.
- Record a user-visible or operationally significant change in
  [CHANGEBOOK.md](CHANGEBOOK.md).

## 8. Conflicts

If the documentation, the code and the request disagree, do not guess. Name the
conflict and ask.
