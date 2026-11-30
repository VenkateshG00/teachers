# LessonWell

A private, all-subject workspace for school teachers. Plan classes, prepare
teaching materials, teach from saved lessons, manage school work, and decide what
to revise.

Built to run on free tiers only, with a strict **$0 operating budget**: Cloudflare
Workers Free, Supabase Free, and the Gemini free tier. Billing is never enabled
and there is no paid fallback — when a free limit is reached the affected feature
degrades and says so, and everything else keeps working.

> The product name is configurable. It appears in the interface, the PWA manifest
> and the eventual Android package name, and is read from `APP_NAME` /
> `VITE_APP_NAME` rather than hard-coded.

---

## What it does

- **Today** — the next period, its lesson, the day's timetable, a board-ready
  quote and due tasks. One tap opens the lesson in a projector-friendly Class Mode.
- **Planner** — a weekly timetable with recurring periods, holidays, cancellations,
  moved periods and spreadsheet import.
- **Teaching assistant** — drafts lessons, quizzes and worksheets in English,
  Telugu or both, for any subject, through one short form. Every output is a draft
  the teacher edits and approves.
- **Class Mode** — large type, one question at a time, diagrams, and an answer
  reveal the teacher controls. Works offline for downloaded lessons.
- **Review** — syllabus coverage, class results and recurring misconceptions, each
  suggestion linked to the record it came from.
- **Resources** — a searchable library with explicit, reversible sharing.
- **Administration** — invitations, suspension, school settings, AI limits and an
  audit log.

Every school subject works the same way. A subject a teacher invents is an
ordinary row, so it flows through onboarding, the timetable, planning, AI,
quizzes, Class Mode, offline downloads, reports and Excel import/export with no
code change and no deployment.

## Architecture in one paragraph

A React 19 PWA and a `/api` surface are served by **one Cloudflare Worker from one
origin**, which removes CORS entirely and gives the eventual Android package a
single host to verify. **Supabase Postgres is the source of truth**, and Row Level
Security — not the API — is the access-control boundary: ordinary queries run
under the teacher's own JWT, so a bug in a route handler cannot return another
teacher's rows. Membership is re-read on every request, which is how suspending a
teacher stops a session that is already signed in. The AI provider is called only
from the Worker, holds no tools, and its output is validated against the same
schemas the editor uses.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and
[docs/adr/](docs/adr/) for the decisions and their trade-offs.

## Quick start

Requires Node 22.12 or newer.

```bash
npm install
cp .dev.vars.example .dev.vars     # Worker secrets for local development
cp .env.example .env               # public client variables

npm run verify                     # lint, typecheck, tests, production build
```

`npm run verify` runs entirely offline — the integration tests boot a real
PostgreSQL in WebAssembly — so you can confirm the project is sound before
connecting any service.

To run the app locally you need a Supabase project; see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

```bash
npm run db:migrate -- --seed       # apply migrations, load seed functions
npm run bootstrap:admin -- --email you@school.example --school "Your School"
npm run dev                        # Vite on :5173, proxying /api
npm run dev:worker                 # wrangler on :8787
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server, proxying `/api` to the local Worker |
| `npm run dev:worker` | `wrangler dev` on port 8787 |
| `npm run build` | Production build, then a verified service-worker build |
| `npm run verify` | lint → typecheck → tests → build. Use this before deploying |
| `npm test` | Vitest, including integration tests against real Postgres |
| `npm run lint` / `npm run typecheck` | ESLint (zero warnings) / both TypeScript projects |
| `npm run db:migrate` | Apply pending SQL migrations (`--dry-run`, `--seed`) |
| `npm run bootstrap:admin` | Create the workspace and its Super Admin |
| `npm run backup` / `npm run restore` | JSON backup and restore |
| `npm run deploy` | `npm run verify` then `wrangler deploy` |

## Project layout

```
shared/      Domain model and schemas used by BOTH the client and the Worker.
             Lesson structure, quizzes, diagrams, the teaching-day builder,
             the Class Mode projection, API contracts, error vocabulary.
worker/      The Cloudflare Worker: auth, routing, routes, AI, spreadsheets, push.
src/         The React PWA: screens, components, design system, offline store.
supabase/    Versioned SQL migrations and synthetic seed data.
scripts/     Operational commands: migrate, bootstrap, backup, restore, build.
tests/       Unit tests and integration tests against real PostgreSQL.
docs/        Documentation, including the decision records and the security audit.
```

The `shared/` directory is deliberate: the lesson schema that validates an AI
response in the Worker is the same schema the editor renders from, so they cannot
drift apart.

## Documentation

**Start here**
- [docs/PRD.md](docs/PRD.md) — what this is and who it is for
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how it fits together
- [docs/STATUS.md](docs/STATUS.md) — **what is built, what is verified, and what is not**

**Building on it**
- [docs/DATABASE.md](docs/DATABASE.md) · [docs/API.md](docs/API.md) ·
  [docs/CODE_STYLE.md](docs/CODE_STYLE.md) · [docs/TESTING.md](docs/TESTING.md)
- [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) · [docs/UX_FLOWS.md](docs/UX_FLOWS.md)
- [docs/adr/](docs/adr/) — decision records
- [docs/REFERENCES.md](docs/REFERENCES.md) — the open-source projects studied, what
  each informed, and the licence position

**Running it**
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) ·
  [docs/SUPER_ADMIN_BOOTSTRAP.md](docs/SUPER_ADMIN_BOOTSTRAP.md) ·
  [docs/TEACHER_ONBOARDING.md](docs/TEACHER_ONBOARDING.md)
- [docs/AI_PROVIDER.md](docs/AI_PROVIDER.md) · [docs/OPERATIONS.md](docs/OPERATIONS.md) ·
  [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md) ·
  [docs/APK_PACKAGING.md](docs/APK_PACKAGING.md)

**Security**
- [docs/SECURITY.md](docs/SECURITY.md) — the posture
- [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) — a check-by-check audit with
  evidence, including what is *not* covered

[CHANGEBOOK.md](CHANGEBOOK.md) is the version history.
[AGENTS.md](AGENTS.md) tells an AI coding agent how to work in this repository,
and [CLAUDE.md](CLAUDE.md) holds the rules that must not be broken — including
that pages are written as `.html` files in this repository, never published as
Artifacts.

## Things worth knowing before you change anything

- **Access control is in the database.** If you add a table, it needs a policy in
  `supabase/migrations/0006_rls.sql`. A table with RLS enabled and no policy
  returns nothing, which is the right failure direction but is surprising.
- **Never accept an ownership field from a request body.** `workspace_id` and
  `owner_id` come from the authenticated session. Every request schema in
  `shared/api.ts` is `.strict()`, so an extra field is an error rather than
  something silently ignored.
- **`shared/present.ts` is a security boundary.** It builds the Class Mode and
  printed-worksheet payloads from an allowlist. Adding a field there can put a
  quiz answer on a projector.
- **The service worker must never cache `/api`.** See
  [ADR-007](docs/adr/ADR-007-offline-strategy.md).
- **Secrets are Worker secrets.** The browser receives only the Supabase URL, the
  anon key and the VAPID *public* key, all via `/api/config`.

## Status

Phases 1 to 3 of the brief are implemented, and the application is **deployed and
working**: https://teachers.lessonwell01.workers.dev, backed by a live Supabase
project, with a real Super Admin sign-in reading real rows through the deployed
Worker.

Still outstanding, because each needs a credential or a device: no live Gemini
call has been made (so the AI assistant is switched off and the app degrades to
manual editing, as designed), no invitation email has been sent, no push
notification delivered, and the Android APK has not been built.

[docs/STATUS.md](docs/STATUS.md) separates *planned*, *implemented*, *verified
locally*, and *needs the owner* for every feature. Read it before trusting
anything here to be production-ready.

## Licence

No licence has been chosen yet. All rights reserved by the repository owner until
one is added. The open-source projects studied during design are credited in
[docs/REFERENCES.md](docs/REFERENCES.md); no code was copied from any of them.
