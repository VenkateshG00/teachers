# Code style

The conventions this codebase actually follows, inferred from the code rather than
imported from a style guide. Where a rule exists because of a specific risk, the risk is
named. Formatting is settled by Prettier and is not discussed except where the settings
themselves matter.

---

## 1. General principles, as practised

**Comments explain why, and record the trade-off.** Almost every module opens with a block
comment that states what the module is for and which decisions were taken against which
alternatives. Those comments do not restate the code; they record what a later reader
cannot recover from it. The pattern is consistent enough to be a rule:
[`shared/lesson.ts`](../shared/lesson.ts) explains why a lesson body is a map keyed by
section rather than a blob, and what three properties follow;
[`src/lib/offline.ts`](../src/lib/offline.ts) lists four design decisions and the
requirement each answers; [`worker/env.ts`](../worker/env.ts) explains why capability flags
exist instead of per-route `is the key set?` checks;
[`scripts/build-sw.mjs`](../scripts/build-sw.mjs) explains the plugin ordering bug it
exists to defeat and why it exits non-zero rather than warning.

A decision large enough to constrain future work is additionally recorded as an ADR in
[`docs/adr/`](adr) and referenced from the code by number — `shared/lesson.ts` cites
ADR-006 for the section-keyed lesson body, `vite.config.ts` cites ADR-007 for the offline
strategy. The comment beside the code stays; the ADR carries the alternatives considered.

Inline comments are used for the same purpose at a smaller scale, and they earn their place
by saying something the line cannot:

```ts
// A loading button stays disabled so a second tap cannot double-submit.
disabled={disabled || loading}
```

```ts
// RLS returning no row and the row not existing are indistinguishable to the
// caller, which is intentional: a 404 here must not confirm that an id exists
// for someone else (security check 33).
if (!row) throw new ApiError('not_found');
```

**Security-relevant decisions are commented at the point of implementation**, not collected
in a document that drifts. The codebase uses a numbered `security check NN` reference for
these, so an implementation detail and its justification sit on the same screen —
`security check 12` on the error vocabulary in [`shared/errors.ts`](../shared/errors.ts),
`14` on the service-role key never entering the bundle in
[`src/lib/auth.ts`](../src/lib/auth.ts), `17` on never concatenating a value into a
PostgREST filter in [`worker/supabase.ts`](../worker/supabase.ts), `46` on the response
headers in [`worker/http.ts`](../worker/http.ts). Requirements are referenced the same way
("the brief requires…", "docs/REFERENCES.md §1"). When you implement something
security-relevant, write the reason beside it.

**One write path, one source of truth.** Where a value or an ordering must agree in several
places, it is defined once and read everywhere: `SECTION_ORDER` and `SECTION_SPECS` in
[`shared/lesson.ts`](../shared/lesson.ts) are read by the editor, the printer, Class Mode
and the prompt; `TABLES` in [`scripts/lib/tables.mjs`](../scripts/lib/tables.mjs) is read by
the backup script, the restore script and the round-trip test; `LIMITS` in
[`shared/constants.ts`](../shared/constants.ts) is the only place an input bound is written.
`PRESENTABLE_SECTIONS` is _derived_ from `SECTION_SPECS[kind].teacherOnly` rather than
hand-listed, so marking a section teacher-only removes it from the projector automatically.
Prefer deriving a list over maintaining a parallel one.

**Make the dangerous thing conspicuous.** `serviceClient(env)` bypasses RLS, so it is
exported separately from `userClient(principal, env)`, documented in capitals, and named to
stand out in a diff. `db.update` and `db.delete` refuse to run without filters. The
projector payload is checked by `assertNoTeacherContent` at runtime even though the
projection already excludes teacher content. Belt and braces is the house position where the
failure would be unrecoverable.

**Prefer a small amount of code over a dependency.** The production dependency list is five
packages: React, React DOM, Zod, `@supabase/supabase-js` and `fflate`. The path router in
[`worker/http.ts`](../worker/http.ts) is about seventy lines and is written rather than
imported, with the reason stated in the comment: exact segments and `:name` parameters are
all that is needed, and a dependency would be one more thing in the supply chain for no
benefit. The xlsx reader and writer, the VAPID signing and the design tokens are all
hand-written for the same reason. Before adding a package, write the few lines and see.

---

## 2. Naming

| Thing                   | Convention                                                 | Examples                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| React components        | `PascalCase` function, `PascalCase` file                   | `TodayScreen` in [`src/screens/Today.tsx`](../src/screens/Today.tsx), `Button`, `Callout` in [`src/components/ui.tsx`](../src/components/ui.tsx) |
| Screen components       | `PascalCase` + `Screen` suffix                             | `TodayScreen`, `LessonEditorScreen`, `AdminScreen`                                                                                               |
| Functions and variables | `camelCase`                                                | `buildTeachingDay`, `replaceSection`, `userClient`, `actorRef`                                                                                   |
| Module-level constants  | `SCREAMING_SNAKE_CASE`                                     | `SECTION_KINDS`, `LIMITS`, `ERROR_CODES`, `MAX_JSON_BYTES`, `DEFAULT_TIMEOUT_MS`, `ALLOWED_METADATA_KEYS`                                        |
| Types and interfaces    | `PascalCase`, no `I` prefix                                | `LessonBody`, `TeachingDay`, `Principal`, `ApiErrorBody`                                                                                         |
| Zod schemas             | `PascalCase` + `Schema`                                    | `LessonBodySchema`, `CreateSubjectSchema`, `DiagramSchema`                                                                                       |
| Inferred input types    | `PascalCase` + `Input`                                     | `CreateSubjectInput`                                                                                                                             |
| Database columns        | `snake_case`                                               | `workspace_id`, `owner_id`, `period_date`, `duration_minutes`                                                                                    |
| Row types               | `snake_case` fields, because they are the database's shape | `LessonRow` in [`worker/routes/lessons.ts`](../worker/routes/lessons.ts)                                                                         |
| Postgres functions      | `app_` prefix, `snake_case`                                | `app_ai_reserve`, `app_is_active_member`, `app_claim_reminder`                                                                                   |
| Migrations              | `NNNN_topic.sql`, applied in sorted order                  | `0001_core.sql` … `0007_storage.sql`                                                                                                             |
| API routes              | `/api/kebab-case`                                          | `/api/carry-forward`, `/api/class-logs`, `/api/quiz-results`, `/api/attachments/upload-url`                                                      |
| Route parameters        | `:name`                                                    | `/api/lessons/:id/presentation`                                                                                                                  |
| CSS custom properties   | category prefix, `kebab-case`                              | `--c-primary`, `--space-4`, `--text-lg`, `--radius-md` in [`src/styles/tokens.css`](../src/styles/tokens.css)                                    |
| Registration functions  | `register*Routes`                                          | `registerLessonRoutes`, `registerAdminRoutes`                                                                                                    |

Two naming rules are worth stating explicitly because they are easy to get wrong:

**Row types keep `snake_case`.** A type describing a database row is not converted to
camelCase. `LessonRow` has `subject_id` and `duration_minutes`. Request and response
contracts in [`shared/api.ts`](../shared/api.ts) use camelCase (`subjectId`,
`durationMinutes`), and the route handler is where the two meet — explicitly, field by
field, as in the `PATCH /api/lessons/:id` handler. There is no automatic case-mapping layer,
deliberately: the mapping is visible and a field is only written when a handler names it.

**British spellings are used in identifiers as well as prose**, except where SQL, a
third-party API or a web standard dictates otherwise: `colour` (including the database
column `colour`), `sanitise`, `neutralise`, `normalise`. Keep this consistent in new code.

---

## 3. Folder structure

```
shared/     domain logic and contracts, imported by BOTH the Worker and the client
worker/     the Cloudflare Worker: API, auth, provider adapters, scheduled work
src/        the React PWA
supabase/   migrations and seed functions — the schema and the access model
scripts/    Node operational and build scripts (.mjs)
tests/      unit and integration suites plus the PGlite harness
docs/       this file and its neighbours
```

**`shared/` is for what both sides must agree on**, and for nothing else. It holds the Zod
request and response contracts ([`api.ts`](../shared/api.ts)), the domain documents
([`lesson.ts`](../shared/lesson.ts), [`quiz.ts`](../shared/quiz.ts),
[`diagram.ts`](../shared/diagram.ts)), the pure derivations
([`day.ts`](../shared/day.ts), [`time.ts`](../shared/time.ts),
[`present.ts`](../shared/present.ts)), the error vocabulary
([`errors.ts`](../shared/errors.ts)) and the constants that must match the database
([`constants.ts`](../shared/constants.ts)). The hard constraint: **nothing in `shared/` may
touch a runtime.** No `fetch`, no `Request`, no DOM, no Worker globals, no environment
variables, no `Date.now()` where an instant can be a parameter instead. That is what lets
`shared/` be type-checked under both TypeScript projects and unit-tested without a harness.
The rule also has a second payoff: a guarantee implemented in `shared/` — such as the
presentation projection — holds identically on the server and in an offline client.

**`worker/` is for everything that needs a secret, a network or a request.** Authentication
and authorisation ([`auth.ts`](../worker/auth.ts)), HTTP plumbing and security headers
([`http.ts`](../worker/http.ts)), the two Supabase clients
([`supabase.ts`](../worker/supabase.ts)), logging ([`log.ts`](../worker/log.ts)), the audit
trail ([`audit.ts`](../worker/audit.ts)), rate limiting, the scheduled sweep, the AI provider
adapter under [`ai/`](../worker/ai), push under [`push/`](../worker/push), spreadsheet
reading and writing under [`sheets/`](../worker/sheets), and one file per route group under
[`routes/`](../worker/routes). Route files export a single `register*Routes(router)` function
and are wired in [`worker/index.ts`](../worker/index.ts), which is the only place
authentication is resolved — a handler cannot be written that forgets to check it.

**`src/` is the client, and holds no rule that matters.** Screens in
[`src/screens/`](../src/screens) (one file per screen), the shared component vocabulary in
[`src/components/ui.tsx`](../src/components/ui.tsx), plumbing in
[`src/lib/`](../src/lib) (API client, session provider, router, offline store, formatting),
styles in [`src/styles/`](../src/styles), and the service worker in
[`src/sw.ts`](../src/sw.ts). The client mirrors server limits only to give earlier feedback;
it never _enforces_ anything. If a check exists only in `src/`, it does not exist.

**`scripts/` is plain `.mjs` with no TypeScript project**, which is why
[`eslint.config.js`](../eslint.config.js) disables type-aware linting for it rather than
inventing a tsconfig to satisfy the parser. Shared script data lives in
[`scripts/lib/`](../scripts/lib) as side-effect-free modules so a test can import it.

---

## 4. Imports

**Relative paths with a `.js` extension, always.** Every intra-project import names the
emitted specifier, not the source file:

```ts
import { ApiError } from '../shared/errors.js';
import { LIMITS, LANGUAGES } from './constants.js';
import { minutesUntil, resolvePeriodPhase } from '../../shared/day.js';
```

The extension is required because both projects set `verbatimModuleSyntax: true` with
`allowImportingTsExtensions: false`: TypeScript emits the specifier exactly as written, so
it must be the specifier that resolves at runtime. Writing `'./constants'` or
`'./constants.ts'` is wrong in this codebase even though `moduleResolution: "bundler"` would
tolerate the former. Tests follow the same rule
(`from '../support/db.js'`, `from '../../shared/lesson.js'`).

**The `@shared` and `@` aliases exist but are not used.** They are configured in
[`tsconfig.json`](../tsconfig.json), [`tsconfig.worker.json`](../tsconfig.worker.json)
(`@shared/*` only), [`vite.config.ts`](../vite.config.ts) and
[`vitest.config.ts`](../vitest.config.ts), and no file in `src/`, `worker/`, `shared/` or
`tests/` currently imports through them. New code should follow the code that exists and use
relative `.js` paths; if the aliases are ever adopted, adopt them everywhere in one change
rather than leaving two conventions in place.

**Type-only imports are separate and explicit**, which `verbatimModuleSyntax` requires:

```ts
import { toPresentation, assertNoTeacherContent } from '../../shared/present.js';
import type { LessonBody } from '../../shared/lesson.js';
import type { AuthedContext } from '../context.js';
```

**Named exports only.** There is exactly one `export default` in the repository — the
Worker's `fetch`/`scheduled` object in [`worker/index.ts`](../worker/index.ts), where the
platform requires it.

Import order, as practised: external packages first (`react`, `zod`,
`@supabase/supabase-js`), then project values, then project types.

---

## 5. Component conventions

Function components, never classes. Props are a `readonly` interface named
`<Component>Props`, and the return type is annotated `ReactNode`:

```ts
export interface ButtonProps {
  readonly children: ReactNode;
  readonly onClick?: () => void;
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  readonly disabled?: boolean;
}

export function Button({ children, onClick, variant = 'secondary', ... }: ButtonProps): ReactNode {
```

Defaults are set by destructuring, not by a `defaultProps` object or a `??` inside the body.
Variants and sizes are string unions, never free strings.

**Build from the component vocabulary.** Every screen composes
[`src/components/ui.tsx`](../src/components/ui.tsx) — `Button`, `Card`, `Callout`, `Badge`,
`EmptyState`, `ErrorState`, `SkeletonLines`, the field components — so loading, empty, error
and saved states look and behave the same everywhere. Each wrapper is thin over semantic
HTML with token classes applied; none of them hides a `<div>` behind a fake button, and
accessibility is handled inside the wrapper (`useId` binding label, hint and error; `aria-busy`
on a loading button; `aria-hidden` on decorative marks) so a screen cannot forget it.

**Data loading follows one shape**, visible in [`src/screens/Today.tsx`](../src/screens/Today.tsx):
a `useCallback` loader that sets `loading`, clears `error`, awaits the API and always clears
`loading` in a `finally`; a `useEffect(() => { void load(); }, [load])` to run it; explicit
early returns for the loading, error and empty cases before the main tree. `void` on the
promise is deliberate and required — `@typescript-eslint/no-floating-promises` is an error,
because a dropped promise here is a save that silently never happens.

This is also the pattern that `react-hooks/set-state-in-effect` objects to, and
[`eslint.config.js`](../eslint.config.js) turns the rule off for the client with its
reasoning written out: the effect synchronises with an external system, each screen renders
a handful of nodes, and the alternative the rule points at is a data-fetching library this
project does not need. Note that the override's glob is `src/**/*.{ts,tsx}` — the whole
client — while the comment describes an intent to scope it to the screens and the session
provider. Treat the comment as the intent: do not reach for `setState` inside an effect in
a component that is not a screen or a provider.

Styling is CSS classes against the tokens in [`src/styles/`](../src/styles). Inline `style`
is used only for computed geometry — diagram coordinates derived from validated numbers —
never for layout a class could express. There is no CSS-in-JS and no utility framework.

---

## 6. Function conventions

**Exported functions are `function` declarations; local helpers are arrow consts.** The
pattern holds across the codebase: `export function readConfig(env: Env): Config` beside a
module-private `function present(value: string | undefined): value is string`, and inside
`createClient` a local `const request = async (...) => {...}`.

**Return types are annotated on exported functions**, including `Promise<void>`. This is not
enforced by a lint rule; it is uniform in the code.

**Parameters: positional up to about three, then an options object.** `QueryOptions` in
[`worker/supabase.ts`](../worker/supabase.ts) and the `{ fields, detail }` object on
`ApiError` are the pattern. Option objects and data interfaces are declared `readonly`
field by field.

**Validate at the edge, then trust.** A function that has received a Zod-parsed value does
not re-check it. `parseLessonBody` exists so a _stored_ value is validated once before other
modules use it, and it throws `internal_error` rather than `validation_failed` because a
corrupt stored row is not the caller's fault.

**Return data, throw for failure.** Handlers return a `Response` from `json()`,
`noContent()` or a file response, and signal every failure by throwing `ApiError`. There is
no result-object convention and no error return value. Two deliberate exceptions, each
documented where it lives: `configProblems(env)` _returns_ a list of problems so
`/api/health` can answer with a diagnosis instead of a 500, and `audit()` never throws,
because failing to write an audit row must not roll back the administrative action the user
asked for — it logs loudly instead.

**Guard clauses over nesting.** `if (!row) throw new ApiError('not_found');` then continue
at the top level. Deep `else` branches do not appear.

---

## 7. Error handling

One vocabulary, defined in [`shared/errors.ts`](../shared/errors.ts) and shared by the
Worker and the client.

**An error is a code, and the code determines the status.** `ERROR_CODES` maps every code to
its HTTP status, and `ApiError` derives `status` from the code in its constructor, so a route
cannot accidentally answer 200 with an error body or invent a status. Codes are specific
enough for the UI to act on: `session_expired` and `unauthenticated` are distinct;
`account_suspended`, `not_a_member` and `forbidden` are distinct; `ai_quota_exhausted`,
`ai_unavailable`, `ai_invalid_output` and `ai_timeout` are four different situations with four
different messages.

**The message is written for a teacher, and is fixed per code.** `ERROR_MESSAGES` holds one
short sentence each, with no internals and no jargon — "The free daily AI limit has been
reached. Planning, editing and saved lessons still work." Messages are never built from an
exception, a database error, a provider response or a file path. `toBody()` serialises only
`code`, `message`, optional `fields` and an optional `requestId`.

**`detail` is for the server log and is never serialised.** This is the pattern to follow
when you throw:

```ts
throw new ApiError('conflict', { detail: `expected ${input.expectedVersion}` });
throw new ApiError('upstream_unavailable', {
  detail: `postgrest fetch failed: ${(error as Error).name}`,
});
throw new ApiError('internal_error', {
  detail: `postgrest ${response.status}: ${body.slice(0, 300)}`,
});
```

The PostgREST error body often contains failing SQL and column names; it is read for the
detail and never returned. `fields` is the one channel from a failure to the user interface,
and `parseOrThrow` fills it only from our own Zod schema messages — at most twenty, keyed by
path, never including the offending value.

**The client mirrors the vocabulary.** `ApiClientError` in
[`src/lib/api.ts`](../src/lib/api.ts) carries the same `ErrorCode` plus two client-only codes,
`'network'` and `'offline'`, and exposes `retryable` so a screen can offer "try again"
without hard-coding a list of statuses. Screens branch on `caught.code`, not on message text.

**Refuse to be ambiguous where ambiguity is the point.** A lesson that does not exist and a
lesson RLS will not show both produce `not_found`, so a 404 cannot be used to discover that
an id exists for someone else.

---

## 8. Comments

- A module-level block comment on anything non-obvious: what it is for, the decision taken,
  the alternative rejected, and the requirement it serves. This is the dominant form of
  documentation in the repository and new modules are expected to have one.
- `/** ... */` on exported functions, types and individual interface fields where the name
  does not carry the whole meaning — `/** Never serialised to the client. For the server log
only. */` on `ApiError.detail`, `/** Route PATTERN, e.g. `/api/lessons/:id` — never the
concrete path */` on `LogFields.route`.
- Inline `//` comments for a reason, a trade-off or a hazard. Not for narration: there is no
  `// loop over the rows` anywhere in this codebase.
- Capitals for emphasis on the one word that matters — `BYPASSES RLS`, `ORDER IS
LOAD-BEARING`, `PRESERVES the original date` — used sparingly.
- Section dividers inside longer files:
  `/* ------------------------------------------------------- body parsing */`.
- Tests carry the same style: each suite opens with a comment saying which guarantee it
  pins, and individual assertions that encode a trade-off say so ("asserted so the behaviour
  is explicit rather than accidental").
- Comments carry references, not just opinions: `security check NN`, "the brief requires…",
  `docs/REFERENCES.md §1`, a neighbouring file path. Keep the reference when you move code.

---

## 9. Logging

Logging goes through [`worker/log.ts`](../worker/log.ts) and nothing else. The design is an
**allowlist**, and the reason is in the file: a denylist of secret-looking keys would need
updating every time a new field appeared, and the cost of missing one is a teacher's lesson
text or an API key in a log aggregator.

- `LogFields` enumerates every field that may ever be emitted; `ALLOWED_FIELDS` is the list
  `pick()` copies. **Anything a caller passes that is not on the list is dropped silently.**
  Adding a field means adding it to both, deliberately.
- Log the **route pattern**, never the concrete path: a path carries ids that are meaningful
  on their own.
- Identify an actor with `actorRef(userId)` — a SHA-256 digest truncated to ten hex
  characters, enough to correlate two lines during an incident, not enough to be treated as
  an identifier.
- `log.exception(fields, error)` records the error's **constructor name only**, because
  messages and stacks routinely carry query text, file paths and occasionally values. The
  full error is printed only when `isProduction` is false.
- `note` is a short, developer-written string and is never interpolated with user input.
- `console` is the transport, so `no-console` is off for `worker/**`. In the client it is
  `['warn', { allow: ['warn', 'error'] }]` — a stray `console.log` in a screen is a lint
  warning and `--max-warnings=0` makes it a failure.
- Never log a prompt, a lesson body, an email address, a token or a key. The AI
  observability fields are counts, statuses and latencies only.

The same allowlist discipline applies to the audit trail: `audit()` in
[`worker/audit.ts`](../worker/audit.ts) filters `metadata` through
`ALLOWED_METADATA_KEYS`, keeps only primitives, and caps strings at 200 characters, because
an audit entry is a fact rather than a blob.

---

## 10. Formatting and tooling

**Prettier** ([`.prettierrc.json`](../.prettierrc.json)) settles formatting:
`semi: true`, `singleQuote: true`, `trailingComma: "all"`, `printWidth: 100`,
`tabWidth: 2`, `arrowParens: "always"`. Run `npm run format`; do not argue about layout in
review. `dist/`, `.wrangler/`, `node_modules/` and `coverage/` are ignored. Formatting is
_not_ part of `npm run verify`, so `npm run format:check` is the command if you want it
checked.

**ESLint** ([`eslint.config.js`](../eslint.config.js)) is weighted towards the mistakes that
matter here, and its inline comments say why each non-default choice was made:

- `no-floating-promises` and `no-misused-promises` are **errors** — "a dropped promise here
  means a lesson that looks saved and is not".
- `no-explicit-any` is an **error**; the five `no-unsafe-*` rules are **warnings**, which
  `--max-warnings=0` still turns into build failures, but the split records which are
  categorical and which are judgement.
- `eqeqeq: ['error', 'always']`.
- `require-await` is **off**, with the reason stated: route handlers and provider adapters
  must return a promise to satisfy their interface whether or not a particular one awaits;
  the signature is the contract.
- `react-hooks/set-state-in-effect` is off for the client, with the long justification
  discussed in §5.
- Unused variables and parameters are allowed only with a leading underscore.

**Two TypeScript projects, and lint uses both.** [`tsconfig.json`](../tsconfig.json) covers
`src`, `shared`, `tests` and the two Vite configs with DOM and WebWorker libs;
[`tsconfig.worker.json`](../tsconfig.worker.json) covers `worker` and `shared` with
`@cloudflare/workers-types` and no DOM. They are separate because the client and the Worker
must see _different_ globals — a client file referring to a Worker global, or a Worker file
referring to `document`, has to fail.

`npm run typecheck` runs `tsc --noEmit` against both. ESLint's `parserOptions.project` lists
both files rather than a merged union config, and the comment explains the incident behind
that choice: a single union tsconfig made some Worker casts look redundant, the auto-fix
removed them, and `tsc` against the Worker's own config broke. Linting each file under the
config it is actually compiled with keeps lint and typecheck in agreement. Do not "simplify"
this into one project.

Both projects are strict and share the same strictness beyond `strict` itself:
`noUncheckedIndexedAccess` (which is why `rows[0]!` and `?.` appear so often around array
and record access), `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals`,
`noUnusedParameters`, `verbatimModuleSyntax`, `isolatedModules`.

**SQL style** ([`supabase/migrations/`](../supabase/migrations)): lowercase keywords,
`snake_case` identifiers, one topic per numbered file, a `--` header block explaining the
model, and columns aligned in vertical runs for readability. All row-level security lives in
[`0006_rls.sql`](../supabase/migrations/0006_rls.sql) in one file "so the access model can
be read and audited as a whole rather than reconstructed from six migrations", with the
invariants every policy upholds stated at the top. Keep that property: a new policy goes in
the RLS migration's successor as a complete statement of its table's access, not scattered
into the table's own migration.

---

## 11. Do

- Validate every request body and every query string with a Zod `.strict()` schema from
  [`shared/api.ts`](../shared/api.ts), on the server, before anything else happens.
- Derive `workspace_id` and `owner_id` from `ctx.principal`. Always.
- Use `userClient(ctx.principal, ctx.env)` for data access, so RLS applies even to a handler
  with a logic bug.
- Filter every query by `workspace_id` as well, even though RLS would. Two independent
  reasons to be correct.
- Throw `ApiError` with a code, and put the diagnosis in `detail`.
- Take input bounds from `LIMITS` rather than writing a number inline.
- Put a derivation both sides need in `shared/`, keep it free of runtime APIs, and pass the
  clock in as a parameter.
- Write the reason beside the code when the reason is not obvious, and name the trade-off you
  rejected.
- Annotate return types on exported functions; declare interface fields `readonly`.
- Add a new field to `LogFields` _and_ `ALLOWED_FIELDS` when you want it logged.
- Add a new durable table to `TABLES` in dependency order, or to `EPHEMERAL_TABLES` with a
  reason.
- Compose screens from [`src/components/ui.tsx`](../src/components/ui.tsx) and add to that
  file rather than styling a one-off.
- Run `npm run verify` before you call the work finished.

## 12. Don't

- Don't accept `ownerId`, `workspaceId`, `role`, `status` or any other ownership-bearing
  field from a request body. No write schema in `shared/api.ts` has one, and that is the
  mass-assignment guard.
- Don't drop `.strict()` from a schema. An unknown key must be a rejection, not a silent
  ignore.
- Don't use `serviceClient` in an ordinary route. If you must, check authorisation first,
  scope the query by `workspace_id` yourself, and say in a comment why RLS cannot serve.
- Don't put an exception message, a provider response, a database error, a file path or an
  identifier into an error `message` or into a log field.
- Don't concatenate a value into a PostgREST filter, a column name or an operator. Values go
  through `encodeFilterValue` or a JSON body.
- Don't `console.log` in `src/`. Don't log content anywhere.
- Don't add a field to the presentation projection without understanding what reaches a
  projector — see §13.
- Don't enforce a rule only in the client. Mirror it there for feedback; enforce it on the
  server.
- Don't use `any`, don't widen a type with `as` to make an error go away, and don't silence a
  `no-unsafe-*` warning without a comment explaining why the value is in fact safe.
- Don't let a promise float. `void load()` when you genuinely mean fire-and-forget.
- Don't merge the two tsconfigs, and don't lint against a union project.
- Don't import with a bare specifier (`'./constants'`) or a `.ts` extension.
- Don't convert row types to camelCase or introduce an automatic case-mapping layer.
- Don't add a dependency for something a page of code does. Five production dependencies is
  the budget, and each addition should be argued.

---

## 13. The project-specific rules that matter most

Five rules, each of which exists because breaking it causes a harm the rest of the design
cannot catch.

**1. Validate every input with Zod `.strict()` at the server boundary.** Every mutating
endpoint parses its body with a schema from [`shared/api.ts`](../shared/api.ts) through
`readJson`, and every query string through `parseQuery`, before anything else happens.
`.strict()` is what makes an unknown key an error rather than a shrug, and it is the
mass-assignment guard: a client cannot add a field to an update and have it ignored by
accident. `LessonBodySchema` is strict for the same reason, and
[`tests/unit/lesson.test.ts`](../tests/unit/lesson.test.ts) asserts that an injected
top-level key is rejected.

**2. Never accept an ownership field from a request body.** `workspace_id` and `owner_id`
come from `ctx.principal`, which comes from a verified JWT and a _freshly read_ membership
row. They are deliberately absent from every write schema. The database agrees
independently: every write policy carries a `with check` pinning `owner_id = auth.uid()`,
and [`tests/integration/rls.test.ts`](../tests/integration/rls.test.ts) proves a teacher can
neither create a row owned by someone else nor move their own row into another ownership.
The redundancy is the design.

**3. Never add a field to the presentation projection without understanding the
consequence.** `toPresentation` and `toPresentationQuiz` in
[`shared/present.ts`](../shared/present.ts) build what a class sees from an **allowlist**
derived from `SECTION_SPECS[kind].teacherOnly`. Teacher notes, assessment guidance, quiz
answers, correct choice ids and rationales are _not in the object_. They are not hidden by
CSS, not filtered in a component, not `display: none`. `assertNoTeacherContent` runs over
the payload in [`worker/routes/lessons.ts`](../worker/routes/lessons.ts) before it leaves the
Worker, and the offline store keeps answers under a separate record kind so a bug in the
Class Mode read path cannot surface them. If you widen the projection, read
[`tests/unit/present.test.ts`](../tests/unit/present.test.ts) first, and add the assertion
that says what a class can and cannot see. New teacher-only material is marked `teacherOnly`
in `SECTION_SPECS`; it is never filtered at a call site.

**4. Secrets stay server-side.** The service-role key, the Gemini key and the VAPID private
key exist only as Worker secrets, declared in [`worker/env.ts`](../worker/env.ts). The
browser receives, from `/api/config`, only the Supabase URL, the anon key — public by design,
because every table is behind RLS — and the VAPID public key. The AI provider is never
contacted from the browser, which is why the CSP's `connect-src` deliberately omits it.
Build output carries no source map. A feature whose secrets are incomplete is reported as
**off** through a capability flag rather than failing at the moment of use, so a half-
configured service degrades instead of erroring.

**5. Prefer writing a small amount of code over adding a dependency.** Stated in §1 and
repeated here because it is a standing decision, not a preference: the router, the xlsx
reader and writer, the VAPID signing, the IndexedDB wrapper and the design tokens are all
hand-written, each with a comment saying what was declined and why. Every dependency is
supply chain, bundle size and a future migration. `npm audit` currently reports **0
vulnerabilities**, and that is a property worth keeping.
