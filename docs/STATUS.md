# Implementation status

**Last updated:** 2026-12-12. The workspace redesign and chatbot fixes, the
shared sign-in page, the owner's new ability to sign in as a teacher, the
header greeting and weather, and the four small fixes below (editable terms,
the office seeing one-off cover periods, the quote pool, and visible orphaned
uploads) are all deployed. The signed-in chatbot and installed app on a
physical phone still need live verification. The manual-coordinate and
OpenStreetMap fallbacks in the location picker, and the new Help screen, are
all deployed too. A real bug found live right after that — the school
location never actually saved — is fixed and deployed too.

This document separates four different things, because conflating them is how a
project comes to look finished and is not:

| Label                | Means                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Planned**          | Designed, not built                                                                                            |
| **Implemented**      | Code exists and compiles                                                                                       |
| **Verified locally** | Proven by an automated test or a check that was actually run on this machine                                   |
| **Needs the owner**  | Correct as far as it can be, but requires live credentials, a deployed origin, or a physical device to confirm |

Nothing below is described as working unless it was run. Where a claim rests on a
test, the test is named.

---

## 1. Verification actually performed

### A picked school location could look saved when it was not · 2026-12-12

- **Found live, again, right after the previous fix.** The owner picked a
  school location and it still did not show. Checked directly against
  production: `workspaces.latitude/longitude` were still null, and the
  audit log had no `school.*` entry anywhere near the attempt — the
  request never reached the Worker at all (almost certainly the browser
  still running the previous build; a PWA holds the old one until it is
  reloaded). While checking, found a real bug that would have made this
  exact situation harder to notice next time: `LocationCard` updated its
  own display the instant a place was picked, whether or not the save to
  the server actually succeeded.
- **Fixed, implemented, not deployed.** `save` (`src/screens/Admin.tsx`,
  `SettingsPanel`) now returns whether it actually saved; `LocationCard`
  no longer updates its own view optimistically — it only ever shows what
  `save`'s own successful response set, so a failed save now surfaces as
  the error banner at the top of the screen, not as a place that looks
  chosen but is not actually stored.
- **Verified locally.** `npm run verify`: 56 test files, 1236 tests, lint,
  both TypeScript projects and the build.
- **Needs the owner:** after this deploys, make sure the browser is fully
  reloaded (close and reopen the app, or wait for the update prompt)
  before picking the school location again.

### The school location never actually saved; a weather cache collision · 2026-12-12

- **Found live, not from a test.** Checked directly against production
  (read-only): `workspaces.latitude/longitude` were still null after the
  owner reported setting them in Office → School settings, while a
  teacher's own home location (set the same day, from Settings) had saved
  correctly. The two screens behaved differently: Home saves on pick;
  School required picking AND THEN a separate "Save location" button.
- **Fixed, implemented and deployed 2026-12-12.** School location now saves on pick,
  the same as Home (`src/screens/Admin.tsx`, `LocationCard`); the separate
  button is removed. Also fixed: `currentWeather`'s cache
  (`src/lib/weather.ts`) used one shared `sessionStorage` key for every
  location instead of one per place, which could have made the header's
  two weathers (school and home) overwrite each other's cached entry.
- **Verified locally.** `npm run verify`: 56 test files, 1236 tests
  (one new: two places keep independent cache entries rather than
  colliding), lint, both TypeScript projects and the build.
- **Needs the owner:** reselect the school's location once this is
  deployed — it was never in the database to begin with, so there is
  nothing to migrate or backfill.

### A Help screen for teachers · 2026-12-12

- **Implemented and deployed 2026-12-12.** `src/screens/Help.tsx`, linked from the
  sidebar and from More (`src/App.tsx`, `src/screens/More.tsx`). Plain
  language throughout, one `<details>` per topic, closed by default. No new
  endpoint and no migration — purely a static guide reading nothing from the
  server.
- **Verified locally.** `npm run verify`: 56 test files, 1235 tests, lint,
  both TypeScript projects and the build.
- **Not tested:** a real phone or a real teacher reading it. The wording was
  not checked with a teacher for whether it is genuinely easy to follow.

### A time-of-day greeting and the school's/a teacher's weather in the header · 2026-12-12

- **Implemented and deployed 2026-12-12.** `src/App.tsx` (`AppHeader`,
  `useWeatherAt`), `src/lib/weather.ts`, `shared/weather.ts`,
  `shared/time.ts` (`partOfDay`), `src/components/LocationPicker.tsx`
  (shared by Admin's "School location" and Settings' "Home location").
  Migrations 0042 (`workspaces`) and 0043 (`profiles`) applied to
  production, both additive and nullable: no backfill, nothing required of
  an existing row. The CSP (`shared/security-headers.mjs`) now allows the
  browser to reach `api.open-meteo.com` and `geocoding-api.open-meteo.com`
  directly — no Worker secret, no account, no key.
- **Added and deployed 2026-12-12:** two more ways in to `LocationPicker`, each
  offered only once the step before it finds nothing. "Try a more detailed
  search (OpenStreetMap)" calls Nominatim (`searchPlaceDetailed`,
  src/lib/weather.ts) — still no key, and crowd-mapped, so a small Indian
  village that GeoNames has never heard of is often on it. "Enter
  coordinates instead" takes a typed latitude/longitude pair directly,
  validated to the same range as the database's own CHECK constraints, for a
  place on neither. Both are off by default. New tests:
  `tests/unit/weather-client.test.ts` (Nominatim's address-field priority,
  its own failure modes) and an extended CSP/regression check in
  `tests/unit/security-headers.test.ts`.
- **Not tested:** a real browser, or a real search against Nominatim's live
  endpoint — only the mapping of its response shape, against a fake `fetch`.
- **Verified locally.** `npm run verify`: 56 test files, 1230 tests, lint,
  both TypeScript projects and the build. New: `tests/unit/time.test.ts`
  (the four parts of a day and their boundaries), `tests/unit/weather.test.ts`
  (the WMO code table), `tests/unit/weather-client.test.ts` (the fetch and
  the 20-minute cache, against a fake `fetch`, including every failure path
  resolving to `null` rather than throwing), `tests/unit/api-schemas.test.ts`
  (the paired-coordinates rule), and `tests/integration/location.test.ts`
  (the same pairing and range rules as real Postgres CHECK constraints, on
  both new tables). `tests/unit/security-headers.test.ts` gained a
  regression guard: Open-Meteo's own always-present origins must not make
  the build's "did this ship with a Supabase origin" safety check pass when
  `SUPABASE_URL` was never read — the exact outage that check exists for.
- **Not tested:** a real browser, a real city search against Open-Meteo's
  live API, or what the header actually looks like with both locations set
  and wrapping on a narrow phone screen.

### The owner can sign in as a teacher · 2026-12-12

- **Implemented and deployed 2026-12-12.** `POST /api/admin/teachers/:id/impersonate`
  (worker/routes/admin.ts), `beginImpersonation`/`stopImpersonation`
  (src/lib/auth.ts), and the account-switch guard change in
  src/lib/app-state.tsx. No migration: no new RLS or grant was needed. See
  [docs/SECURITY.md](SECURITY.md) ("Reading or signing in as a teacher") for
  what this does and does not change about the audit trail, and the
  CHANGEBOOK entry for the full picture.
- **Verified locally.** `npm run verify`: 53 test files, 1203 tests, lint,
  both TypeScript projects and the build. New coverage:
  `tests/unit/impersonate-route.test.ts` (12 tests) — Super Admin only, MFA
  demanded on the same terms as appointing an administrator, only an active
  teacher may be the target, the email is resolved from `auth.users` not the
  membership row, the audit event's shape, and that a failure partway
  through (no email, GoTrue refusing to issue a link) fails the whole
  request rather than impersonating nobody. `tests/unit/session.test.ts`
  gained two tests for the one real hazard on the client side: that an
  ordinary account switch — which otherwise wipes a device's downloads and
  push subscription for whoever was previously signed in — recognises an
  impersonation in progress and does not run for it, in either direction.
- **Not tested:** the actual magic-link exchange against a live Supabase
  project (`supabase.auth.verifyOtp`), a real browser, or MFA enrolled on a
  real account. The route-level test above verifies the request GoTrue is
  asked to answer, not GoTrue's own answer.

### Four small gaps closed: editable terms, cover visibility, quotes, orphaned uploads · 2026-12-12

- **Implemented and deployed 2026-12-12.** `PATCH`/`DELETE /api/terms/:id`, the
  `app_recompute_terms` function and `extra_periods_select_admin`
  (migration 0041, applied to production); `GET`/`POST`/`PATCH`/`DELETE
  /api/admin/quotes` (no migration needed — `quotes_admin_write` already
  permitted the writes). See the CHANGEBOOK entry and §9 items 5–7 below for
  what each one actually does.
- **Verified locally.** `npm run verify`: 52 test files, 1189 tests, lint,
  both TypeScript projects and the build. New integration test
  (`tests/integration/terms-quotes-extra-periods.test.ts`, 6 tests) against
  real Postgres (PGlite) covers: an administrator can read but not write a
  colleague's `extra_periods` row; editing a term's dates refiles every
  affected row workspace-wide; deleting a term refiles a row into whichever
  other term now covers it (discovered as an existing trigger's side effect,
  not new code — documented in the migration); and `quotes_admin_write`
  still refuses an ordinary administrator after the new routes exist.
- **Not tested at the HTTP layer or in a browser.** The four Worker routes
  were traced by hand against the schemas and the RLS tests above, not
  exercised as HTTP requests; the three new UI panels (Office → Terms edit/
  remove dialogs and the Quote pool, Settings → "Your uploaded files") pass
  `tsc` and `eslint` but have not been clicked through in a browser or
  against the deployed origin.

### One shared sign-in page for both doors · 2026-12-12

- **Implemented and deployed 2026-12-12.** `src/screens/SignIn.tsx` is now a single form
  for the teacher app and the school office; which workspace opens after
  signing in is decided by `destinationFor` (`src/lib/door.ts`) from the
  membership's role, not by which address the form was requested at. The
  per-door `WrongDoorScreen` and its "wrong door" message are removed: a
  teacher who signs in through `/office` is sent straight to Today, and an
  Administrator or Owner at `/` is sent to the office, the same as they
  already were.
- **Fixed, found while making this change:** a sign-in-link request for an
  address with no account used to throw, and the screen rendered the result
  as a danger callout with `role="alert"` — identical wording to the success
  case, but a different colour and a different ARIA role, which is exactly
  the distinction security check 24 exists to deny. Both cases now take the
  same success path. See `tests/unit/sign-in-enumeration.test.ts`.
- **Verified locally.** `npm run verify` passed: 51 test files, 1183 tests
  (including a new regression test for the enumeration fix above), lint,
  both TypeScript projects and the production build.
- **Needs the owner.** Not exercised in a real browser — `tests/e2e/sign-in.spec.ts`
  exists but Playwright end-to-end tests are not part of `npm run verify`
  (see `tests/e2e/smoke.spec.ts`) and have not been run this session. Not
  checked against the deployed origin or a live Supabase project.
- **Superseded, in the entry below headed "The school office has not been
  opened in a browser":** its description of "the office's own sign-in
  screen — distinct heading, distinct copy, a link back to the teacher door"
  describes the page as it was built that day, not as it is now. There is one
  sign-in screen for both doors today.

### Cloudflare deployment · 2026-12-12

- **Deployed.** Version `024018ff-66ce-4576-8dce-1173cc787d9f` serves 100%
  of traffic for `teachers.lessonwell.workers.dev`. It includes the workspace
  refresh, full-screen and offline chat fixes, and the AI model picker retry.
  The deployment retained the Gemini and Groq secret bindings, and AI is
  enabled. No migrations ran and existing routes and cron triggers stayed in place.
- **Verified live, signed out.** The teaching and office entry pages, health,
  public configuration, new chatbot bundle and matching service worker served
  successfully. `/api/me` and `/api/ai/chat/options` still returned 401 while
  signed out.
- **Pending signed-in verification.** A production Gemini reply and the
  installation update on a physical phone were outside the verification run.
  The previous entries record what had been verified when each change was made.

### Offline chat and Gemini availability · 2026-12-12

- **Reproduced and fixed.** The signed-in offline shell omitted the chatbot.
  It now opens built-in help after a cold offline start. On browsers without
  `AbortSignal.any`, loading the model list failed and disabled every model.
  Requests now use an abort controller and the picker distinguishes a failed
  lookup from missing setup. A browser that refuses native dialog opening can
  use the existing full-screen fallback.
- **Verified locally.** `npm run verify` passed all 1176 tests and the build.
  Mocked Chromium covered the teacher and office workspaces, the options
  retry, selecting Gemini when configured, and touch and drag controls.
  With the built service worker controlling the page, chat opened after a
  cold offline reload and answered a help question.
- **Follow-up.** Worker routing tests confirmed the model list excludes Gemini
  with a blank key, includes it with a configured key, and respects the AI
  switch. The full suite passed 1179 tests. The local preview and its service
  worker manifest served the current picker build.
- **Pending live verification.** The local Gemini credential is blank, so the
  Gemini selection and response were checked with mocks. The work is undeployed
  and was not tested on a physical device.

### Floating assistant touch and browser compatibility · 2026-12-11

- **Reproduced and fixed.** A 7px touch movement could be read as a drag.
  Full-screen chat also failed when the browser lacked `showModal()`.
  Small movements now open the chat, deliberate drags still move the launcher,
  and the full-screen fallback works without the native modal methods.
- **Verified locally.** `npm run verify` passed all 1174 tests, lint, both
  TypeScript projects and the production build. Mocked Chromium checked taps,
  deliberate drag, fallback mode, Close, Escape and conversation retention.
  A separate Chromium check opened and closed chat by touch after a reload
  controlled by the actual local service worker.
- **Pending live verification.** The fix is undeployed. The installed app on
  a physical phone was outside the verification run.

### Full-screen floating assistant · 2026-12-11

- **Implemented.** The floating assistant opens in a full-screen dialog in
  the installed PWA and on narrow screens. Close and Escape return focus to
  the launcher. Reopening retains the conversation for the current session.
- **Verified locally.** `npm run verify` passed all 1174 tests and the production
  build. The mocked Chromium chat regression passed against the local
  preview. Additional Chromium checks exercised a 320px-wide viewport,
  simulated standalone mode and a simulated keyboard resize.
- **Pending live verification.** The update is undeployed. A physical device
  running the installed PWA and its on-screen keyboard was outside the check.

### Compact Teaching Today layout · 2026-12-11

- **Implemented.** Today uses a compact status strip when there is no current
  or next period. Due now and the board quote sit beside the desktop timetable.
  Planning tools sit below, and on phones Due now comes before the timetable.
- **Verified locally.** `npm run verify` passed lint, both TypeScript projects,
  all 1174 tests, and the production build. Mocked Chromium checks covered five
  widths. With three periods and two due tasks, both Due now and the quote fit
  in the initial 1440 × 960 desktop viewport. An eight-period fixture confirmed
  that a long timetable leaves the quote directly below the tasks. The local
  preview serves the new layout.
- **Pending live verification.** The layout is undeployed. Production data and
  physical devices were outside the verification run.

### Teaching powder blue theme · 2026-12-11

- **Implemented.** Powder blue replaces light orange in the Teaching screen
  palette, with deeper blue for actions and focus indicators.
- **Verified locally.** `npm run verify` passed all 1174 tests and the production
  build. Mocked Chromium checks passed at five widths and confirmed the theme
  and status colours. The local preview serves the new Teaching stylesheet.
- **Pending live verification.** The theme is undeployed. Live sign-in and
  physical-device appearance were outside the verification run.

### Teaching light orange theme · 2026-12-11

- **Implemented.** Teaching uses light peach surfaces and burnt-orange actions
  across the workspace, sign-in and onboarding. Status badges use the shared
  status colours.
- **Verified locally.** `npm run verify` passed all 1174 tests, lint, both
  TypeScript projects and the production build. Mocked Chromium checks
  confirmed the Teaching palette and green Ready badge, and exercised both
  workspaces at five widths. The local preview serves the updated stylesheet.
- **Pending live verification.** The theme is undeployed. Live sign-in and
  physical-device appearance were outside the verification run.

### Stitch colour and layout pass · 2026-12-11

- **Implemented.** Applied the recoloured Stitch designs to LessonWell's native
  components. Teaching uses muted teal and a full-width next-period card.
  School Office uses slate-indigo and a compact roster heading. Existing
  routes, role checks, API calls, and action handlers were preserved.
- **Verified locally.** `npm run verify` passed all 1174 tests, lint, both TypeScript
  projects and the production build. Mocked Chromium checks passed at 320, 390,
  900, 1100 and 1440px in both workspaces. Checks included opening Class Mode
  from Today, advancing a slide, selecting a period in Planner, switching office
  sections, and opening and dismissing staff dialogs. The browser checks made
  no write requests. The running local preview serves the new styles at both routes.
- **Pending live verification.** The updates are undeployed. Production sign-in,
  real writes, print output, and physical-device behaviour were outside the run.

### Teaching workspace redesign · 2026-12-11

- **Implemented in the first pass.** Updated the teaching palette, desktop rail, phone navigation,
  sign-in and shared screen styling. Today pairs the next period with the
  timetable and groups planning shortcuts, preparation, due tasks and the
  board quote. More uses a responsive grid of destination cards.
- **Verified locally.** `npm run verify` exited 0 with lint, both TypeScript
  projects, 1174 tests across 49 files, and the production build. Chromium
  checked Today for page overflow at 320, 390, 900, 1100 and 1440px. Mock
  responses supported checks of navigation, Planner selection from Today,
  the empty and error states, and sign-in method switching. Office browser
  checks passed on the same build. Both browser runs made no write requests.
  The local preview served the current build at `/` and `/office`.
- **Pending live verification.** The redesign is undeployed. Live accounts,
  real writes, physical devices, projector display and print output were
  outside the verification run.

### School office redesign · 2026-12-11

- **Implemented.** Updated the office sign-in, navigation and shared office
  styling. The staff overview shows status counts and uses a column layout at
  wider widths and staff cards on smaller screens.
- **Verified locally.** `npm run verify` exited 0 with lint, both TypeScript
  projects, 1174 tests across 49 files, and the production build. Chromium
  checked for page overflow at 320, 390, 900, 1100 and 1440px. Mock responses
  supported checks of the office sign-in, navigation, administration sections,
  roster counts, role-specific controls, and keyboard interaction with the staff
  dialogs. The browser checks made no write requests.
- **Pending live verification.** The redesign is undeployed. Signed-in
  production behaviour, real data changes and physical devices were outside the
  verification run.

### Audit fixes · 2026-12-11

- **Implemented and deployed 2026-12-11.** Commit `2ea3f06`, Worker version
  `ba8cf403-51cc-41cf-acc3-c74df55bc3e7`. Migrations 0038–0040 were applied to
  production first; none are pending. See the CHANGEBOOK entry.
- **Verified locally.** `npm run verify` exited 0: 49 test files, 1174 tests,
  lint, both TypeScript projects and the production build. Policy and migration
  tests run against PGlite (Postgres), not the live Supabase project.
- **Verified against production, read-only.** The quoted-filter defect was
  reproduced. A backup taken 2026-12-10 (169 rows, 26 tables, no storage
  objects) restored identically into a local database. It predates the change
  that adds attachment files and the account list; take a new one.
- **Checked on production.** Before the migration: public sign-up was off,
  auto-confirm was **on**, and both memberships had confirmed emails. After the
  deploy, signed out: `/` and `/api/config` returned 200, `/api/me` and
  `/api/quizzes` returned 401, and the security headers were present.
- **Needs the owner.** Turn **Confirm email** on in Supabase (Authentication);
  the new invitation rule relies on it if sign-up is ever enabled. Real invite
  and reset emails, signed-in screens, a physical phone (offline, sign-out,
  notifications), the 15-minute reminder run and Class Mode on a projector have
  not been checked.
- **Known limits.** Suspension cannot be learnt while offline. Offline sign-out
  cannot revoke the refresh token or remove the push subscription on the server.
  Teachers need one online sign-in after the release before offline start works.
  Offline mode reconnects on the browser's `online` event or the button only.
  If the reply to a reminder claim is lost after it commits, that reminder is
  not sent. A quiz edited while already on the projector can reveal the new key
  under the old question. The two-step-code prompt on password reset and Class
  Mode's keep-what-is-on-screen wiring have no test.

### NVIDIA removed; Gemini replaces it in the chat picker · 2026-12-09

- **Implemented.** Migration 0037 drops NVIDIA support from
  `teacher_ai_keys` entirely. `CHAT_AI_PROVIDERS` is now the same two
  providers `AI_PROVIDERS` already used for generation — `groq` and
  `gemini` — so a teacher switching providers in chat, the Assistant, or the
  lesson editor now picks between two options that both run on a shared
  school key, with no personal key, no trial-vs-production split, and no
  "verify this saved key" step. The six entries below this one, all dated
  2026-12-07, describe NVIDIA as it was built and verified **then** — they
  are not wrong, they are superseded. Nothing in them is still true of the
  live product.
- **Verified locally.** `npm run verify` passed 914 tests (lint, both
  TypeScript projects, the full unit/integration suite including a new
  migration-0037 regression test, and the production build).
- **Found while making this change, not a new feature:** the chat picker's
  provider "mark" (the single-letter badge) was taking the first letter of
  each provider's label — which would have shown "G" for both "Groq" and
  "Google Gemini", making the two indistinguishable at a glance. Fixed with
  an explicit `CHAT_AI_PROVIDER_MARKS` map before it ever shipped.
- ~~**Pending.** Not yet deployed...~~ **CLOSED 2026-12-10.** Migration 0037
  applied to production, `GEMINI_API_KEY` set, deployed. See the entry
  immediately below for what was actually found when Gemini was exercised
  live for the first time.

### Gemini's default model had been retired by Google; generation was silently broken · 2026-12-10

- **Found on first real use, not caught by any test here.** The moment
  `GEMINI_API_KEY` was set and Gemini became genuinely selectable in
  production, every Gemini chat request failed with a near-instant
  `http_404` (tens of milliseconds, not a real round trip). Confirmed
  directly against the live `generateContent` endpoint with a plain `curl`:
  Google's own error names the cause — `gemini-2.5-flash` ("This model ...
  is no longer available to new users") — and names its own replacement,
  `gemini-3.5-flash-lite`.
- **This was not a new bug.** `gemini-2.5-flash` was the hardcoded default
  model for Gemini (`worker/env.ts`, `worker/ai/service.ts`) since before
  this session's work began, used by lesson/quiz generation
  (`AI_PROVIDERS`) as well as the new chat picker. It was silently broken
  for however long Google's retirement has been in effect, invisible
  because `GEMINI_API_KEY` had never been set in production until this
  session set it to test the new chat picker — nothing had ever actually
  called Gemini's API live before today.
- **Fixed.** Both hardcoded defaults changed to `gemini-3.5-flash-lite`;
  docs and test fixtures referencing the retired name updated to match.
- **Verified locally.** `npm run verify` passed; the model string itself is
  not exercised by any test here in a way that calls the real API (all
  provider adapters are tested against synthetic HTTP fixtures), so this
  class of failure — a provider silently retiring a model string this app
  hardcodes — has no automated guard and will not be caught again without
  a live call. Worth remembering if Gemini chat ever reports "unavailable"
  again: check this file first, a fast failure is the signature.
- ~~**A real secret was exposed during diagnosis and needs rotation.** While
  tracking this down, the operator's actual `GEMINI_API_KEY` value was
  pasted into the chat transcript twice (once as a curl command, once via
  an IDE text selection). The key must be treated as compromised: revoke it
  in Google AI Studio, generate a new one, and set it as the Worker secret
  again.~~ **CLOSED 2026-12-10.** Owner confirmed the key was rotated in
  Google AI Studio and the new value set as the Worker secret
  (`wrangler secret list` still shows `GEMINI_API_KEY` present; the value
  itself is never retrievable, by design).
- ~~**Pending.** The model-name fix has not been deployed yet.~~ **CLOSED
  2026-12-10.** Deployed.
- **Verified against the live service.** The owner tried Gemini in the
  teaching chat after the key rotation and confirmed it answers correctly
  — the first real, successful Gemini response this project has ever
  produced in production.

### Per-task reminders, and a mass-assignment bug found while building them · 2026-12-08

- **Verified locally.** `npm run verify` passed 921 tests (lint, both
  TypeScript projects, the full unit/integration suite, and the production
  build) with this change in place — 913 of those cover the reminder feature
  and the fix below; the remaining count is the pre-existing suite, unaffected.
- **Implemented.** A teacher can set a one-shot `remindAt` date/time on a task
  (migration 0036, `tasks.remind_at`/`reminder_sent_at`), delivered as a push
  notification by the same `runReminderSweep` cron the morning reminder uses.
  Claimed via `app_claim_task_reminder`, which the sweep un-claims itself if
  delivery does not actually succeed (no enabled subscription, or every send
  failed) — a one-shot reminder has no other retry path, so losing the claim
  on a transient failure would lose the reminder forever.
- **Found and fixed, not a new feature.** `UpdateTaskSchema` and
  `UpdateSubjectSchema` were both built as `CreateSchema.partial()`, and zod
  re-applies a field's `.default()` when it is omitted rather than leaving it
  alone. Every `PATCH /api/tasks/:id` that only toggled `completed` was
  silently resetting `category`, `dueDate`, `classId`, `lessonId` and `notes`;
  every `PATCH /api/subjects/:id` that only toggled `archived` was silently
  resetting `nameTe` and `colour`. Pre-existing, live since each endpoint
  shipped, caught only because building the reminder feature's own PATCH
  logic finally exercised a partial update in a test. Both schemas are now
  hand-written with `.optional()` fields and no defaults; regression tests are
  in `tests/unit/api-schemas.test.ts` and `tests/unit/routes-scoping.test.ts`.
- **Verified locally, by an independent review.** A second pass (the
  `code-review` skill, run separately from the implementation) found and this
  fix addresses: the claim-before-delivery ordering above, a missing
  try/catch around the new per-workspace sweep step (one workspace's failure
  no longer aborts every other workspace's reminders that tick),
  `GET /api/push/status` counting a disabled subscription as evidence push is
  on, and the UI showing a reminder line on a completed task.
- ~~**Needs the owner.** No push notification has ever been delivered in this
  project...~~ **CLOSED 2026-12-09.** Verified on the owner's own phone against
  the live deployment: VAPID secrets set (`wrangler secret put` × 3), the cron
  temporarily set to `* * * * *` for the test (reverted to `*/15 * * * *`
  immediately after), a task reminder set a few minutes out, and the push
  arrived on the locked phone. Confirmed from `wrangler tail`:
  `{"count":1,"skipped":0,"failed":0,"note":"task reminder sweep"}` at the
  exact cron tick the reminder was due. This is the first push notification
  ever delivered by this project, morning reminder included. Tapping it opened
  the Tasks list (`/tasks`) — not the specific task, by design: the payload
  deliberately carries no task-specific detail, the same lock-screen privacy
  rule the morning reminder follows, so there is nothing to deep-link to.
  **Not yet confirmed:** the airplane-mode expiry path (`result.expired`
  disabling the subscription).
- ~~**Pending.** Not deployed. Migration 0036 has not been applied to the
  production database.~~ **CLOSED 2026-12-09.** Applied and deployed.

### Teacher task notes · 2026-12-08

- **Verified locally.** `npm run verify` passed 908 tests (lint, both
  TypeScript projects, the full unit/integration suite, and the production
  build) with this change in place.
- **Implemented, not verified by any test.** Add, expand, edit and clear
  notes on a task, built on the existing `PATCH /api/tasks/:id` endpoint and
  its pre-existing `.strict()` schema (`notes` already accepted, now
  reachable from the UI). No automated test — unit, integration or
  browser — exercises this screen; none existed before this change and
  none was added with it. A prior note here claimed a Chromium check at 390
  CSS pixels; no such test is in the repository and none was run, so that
  claim is removed as unsubstantiated rather than left standing.
- **Needs the owner.** A real sign-in and a look at Tasks on a phone-width
  screen — the one check this entry cannot make for itself without browser
  credentials (`E2E_EMAIL`/`E2E_PASSWORD`), which are not set in this
  environment.
- **Pending.** The update is local. Timed task push reminders are a separate
  milestone after checking installed-PWA push delivery during the classroom pilot.

### NVIDIA setup and provider choices · 2026-12-07

- **Implemented.** Every online teacher AI tool shows Groq and NVIDIA.
  If NVIDIA is unavailable, its control opens Settings. Teachers can save
  an encrypted key before the school configures the approved connection.
  A pending key cannot authorize AI requests. The teacher explicitly verifies
  it after the connection is configured.
- **Verified locally.** `npm run verify` passed 904 tests. Chromium verified
  that the provider choice opens Settings, that an encrypted key can be saved
  pending setup, and that the teacher can verify it once the simulated
  connection is ready. Worker route tests checked that a pending save makes
  no provider call and that verification uses the confirmed destination.
- **Pending.** Production NVIDIA generation still requires an approved endpoint
  and a key issued for it.

### Production NVIDIA personal keys · 2026-12-07

- **Implemented.** Settings always lists NVIDIA. The chatbot links to setup
  when NVIDIA is unavailable. Teachers can save keys for a school-approved
  endpoint after the school configures its URL and model. Trial keys remain
  isolated.
- **Verified locally.** `npm run verify` passed 901 tests and the build.
  Chromium covered saving a personal NVIDIA key with a simulated connection
  and reaching the unavailable setup state from the chatbot.
- **Pending.** Live teacher generation requires a school-approved endpoint
  and a credential issued for it.

### Provider choice across teacher AI actions · 2026-12-07

- **Implemented.** The teacher AI picker supports chat, lesson, quiz and
  worksheet drafts, answers, sectional rewrites and translation. Groq is the
  default when configured. Production NVIDIA requires dedicated Worker bindings.
- **Verified locally.** `npm run verify` passed all 900 tests and the build.
  Chromium verified the two chat choices, Groq preselection, and that selecting
  NVIDIA sends the provider for a quiz, a section rewrite and a translation.
  Browser and production-configuration tests use synthetic responses.
- **Deployed.** Git commit `803a24a` is live on the `teachers` Worker
  (Cloudflare version `3ff6d7fe-6703-4681-ae79-5c3981df440c`). Both pages
  served the new build, the PWA manifest and service worker passed, and
  `/api/health?deep=1` reached Supabase.
- **Pending.** The production Worker has the primary and backup Groq keys.
  It needs a production NVIDIA credential and endpoint before a teacher can
  select NVIDIA on the live site. Authenticated generation was verified
  locally with fixtures and still needs a live teacher session.

### Optional daily AI caps · 2026-12-07

- **Implemented.** Migration 0033 switches fresh workspaces and those with the
  old default pair to no app-specific daily cap. Custom limits and individual
  teacher overrides remain in place. AI requests use the general API throttle.
- **Verified locally.** `npm run verify` passed all 899 tests and the build.
  The Postgres test allowed a request after 61 completed attempts under the
  default settings and rejected a new request after an explicit pause. Chromium
  verified that the Assistant correctly enables or disables drafting based on
  the configured cap.
- **Deployed.** Migration 0033 applied to production. The post-deployment
  migration check found no pending migrations.

### Personal AI provider keys · 2026-12-07

- **Implemented.** Teacher Settings stores independent Groq and NVIDIA keys.
  Encryption binds the key to its owner, workspace and provider slot. NVIDIA's
  hosted trial is available in development for evaluation.
- **Verified locally.** `npm run verify` passed all 898 tests and the build.
  The RLS suite checked that replacing and deleting NVIDIA preserves Groq and
  that other teachers and the school owner cannot read either personal key.
  Chromium at 390 CSS pixels checked switching chat providers by keyboard and
  saving and removing NVIDIA while retaining Groq, using synthetic API fixtures.
- **Deployed.** Migration 0032 applied to production.
- **Pending.** The personal NVIDIA key workflow still needs a fresh trial
  credential and an authenticated test teacher session in development.

### Teaching chat model selector · 2026-12-07

- **Verified locally.** Playwright covered selection of Groq and NVIDIA, and
  confirmed that NVIDIA trial messages and school-provider messages use
  separate histories. Unit tests covered the production and kill-switch
  gates, structured replies, and provider error handling.
- **Verified against the provider APIs.** Groq GPT-OSS 120B and NVIDIA Inkling
  2 Small both answered a synthetic arithmetic prompt correctly and picked
  7/12 for 3/4 minus 1/6 in a synthetic Grade 6 quiz prompt. This was a
  two-prompt smoke check.
- **Pending.** The selector has yet to be deployed or used with a real teacher
  session. The NVIDIA Build trial is restricted to development evaluation.

### Teaching chat follow-ups and retries · 2026-12-07

- **Verified locally.** The Playwright chat test used synthetic replies to
  check that follow-ups include the latest reply and send up to four prior
  teaching messages. Both sides of built-in help and failed attempts stay out
  of that history. The retry sends the exact original payload and key after
  the teacher changes the answer language. Built-in help made no AI calls.
- **Verified locally.** `npm run verify` passed all 892 tests and the build.
- **Pending.** The change has yet to be deployed. English and Telugu
  follow-up quality with a live AI provider still needs a test teacher account.

### Multi-day teacher Planner · 2026-12-05

- **Verified locally.** Chromium at 320, 390 and 1440 CSS pixels checked
  school-day selection, one save for six periods, conflict feedback with the
  form preserved, subject colours, the phone day selector, one-off creation,
  and access to individual period changes using synthetic data.
- **Verified locally.** A PostgreSQL integration test confirmed a clash on
  one weekday rolls back the entire insert. Route tests checked caller
  ownership, invalid days and the conflict response. `npm run verify`
  passed all 892 tests and the production build.
- **Pending.** The Planner changes have yet to be deployed or tested with a
  live teacher account.

### School office routing · 2026-12-05

- **Verified locally.** Chromium used synthetic sessions to confirm that
  Owners and Administrators go to the school office from Teaching URLs and
  complete office onboarding there. The Teachers roster, Owner's read-only
  View as control, approved cover in Class Mode, and bookmarked admin paths
  remained reachable. A teacher session still opened Today and saw the
  wrong-workspace message at the office URL.
- **Verified locally.** `npm run verify` passed all 886 tests and the build.
  Playwright discovered the updated role-specific browser suite.
- **Verified in production.** Wrangler deployed commit `754defa` as version
  `deceac39-0ac0-4a57-80a1-0e7b2cd38b8b`. Public requests to Teaching,
  School office, and Planner served the matching build. The deep health
  check reported the database reachable and zero configuration problems.
  Signed-in routing with live accounts remains unverified.

### Movable teaching assistant · 2026-12-04

- **Verified locally.** Chromium checked mouse and keyboard movement, simulated
  touch drag and cancellation, tap to open, and focus return on close. The
  button saved its position across reloads, stayed within bounds after resizing
  or rotating, and cleared the phone tab bar. The panel opened within the
  available space and kept the conversation across teacher routes.
- **Verified locally.** The assistant stayed out of the school office, Class
  Mode, sign-in and print. The built-in help still answered in the panel.
  `npm run verify` passed all 854 tests and the production build.
- **Pending.** This update has yet to be deployed or checked in a physically
  installed mobile PWA.

### Workspace margins and gutters · 2026-12-04

- **Verified locally.** Chromium measured alignment and horizontal overflow on
  15 teacher routes and six office routes at 320, 900 and 1672 CSS pixels. Both
  workspace frames were also checked at 390, 768, 1920, 2560 and 3342 CSS pixels.
  The workspace reached both viewport edges at each width, with 12–24px of
  internal padding. The desktop sidebar sat flush against the main area.
- **Verified locally.** Chromium checked Today during and after the teaching day
  at 320, 1672 and 3342 CSS pixels. The Today and office keyboard checks covered
  the skip link, visible focus and action order. Sampled text on the two
  dashboards measured at least 5.30:1.
- **Verified locally.** Both sign-in layouts, onboarding, the inline assistant
  panel, Planner's seven-day layout, Class Mode, the lesson print preview and
  the pupil worksheet were checked with synthetic data. Chromium print emulation
  hid the controls and used the print-specific page spacing.
- **Verified locally.** `npm run verify` passed all 854 tests and the production
  build. The spacing changes were reviewed in the local build.
- **Pending.** This spacing update has yet to be deployed or checked on an
  installed PWA on a physical device.

### Role dashboards and populated roster · 2026-12-04

- **Verified locally.** Chromium rendered the Teacher, Administrator and Owner
  dashboards at 320, 390, 900 and 1672 CSS pixels with synthetic staff and lesson
  data. The legacy `/admin` address led the Owner to the school office. The office
  showed names and statuses, and hid actions the signed-in role could not use.
- **Verified locally.** In the Owner's AI allowance dialog, typing made no write.
  An invalid value showed an error, saving used a single request, and clearing
  the value restored the school default. Keyboard checks verified focus enters
  the assistant panel and returns to the inline launcher on Today. The
  timetable's week link remained reachable.
- **Verified locally.** `npm run verify` passed all 854 tests and built the app.
- **Deployment evidence.** The live site served a different client build during
  this check. The refreshed dashboards were verified in the local build.

### Resume and plan from Today · 2026-12-04

- **Verified locally.** Chromium checks at 320, 390 and 1440 CSS pixels verified the
  recent draft shortcut, selected a period from Today, followed keyboard focus into
  Planner, and opened the Assistant with its subject, class, period and date filled in.
  The desktop check also opened the draft editor. Synthetic data covered a missing
  period, an existing attached lesson, an invalid date and a failed draft lookup.
- **Verified locally.** `npm run verify` passed all 854 tests and the production
  build. Both sign-in pages and the development API health endpoint responded.
- **Needs device verification.** These checks used browser emulation and sample
  accounts. A classroom walkthrough on a physical device remains outstanding.

### Shared workspace theme · 2026-12-04

- **Verified locally.** The teacher and office sign-in pages use role-specific
  introductions and the same form. Chromium checked their layouts and password
  and link modes at 320 and 1440 CSS pixels. Simulated sign-in link requests
  produced the generic confirmation for both pages.
- **Verified locally.** Chromium rendered 15 teacher routes and six office routes with
  synthetic data at 320, 390 and 1440 CSS pixels. Both workspaces kept the shared content
  width. The checks also covered keyboard focus on Today, the office skip link,
  and the 320px office header for an Administrator.
- **Verified locally.** `npm run verify` passed all 854 tests and the production build.
  The service worker build precached 10 files.
- **Needs further verification.** These route checks used sample data and focused on layout.
  Live sign-in, a physical PWA install and a screen-reader walkthrough were outside this check.

### Today dashboard · 2026-12-04

- **Verified locally.** `npm run verify` exited 0. ESLint, both TypeScript projects,
  854 tests across 31 files and the production build passed. The service worker
  precached 10 files. Vite reported its existing large-chunk and deprecated-option warnings.
- **Verified with synthetic browser data.** Headless Chromium loaded the built client at
  1440, 900, 667 (landscape), 390 and 320 CSS pixels. The checks covered layout overflow, the
  active navigation item, the skip link, visible focus, forward and reverse tabbing, action
  destinations, lesson status changes during the day, bilingual quote text, a holiday with
  cancelled periods, refresh failure, and teacher, owner and suspended views. The lowest
  computed text contrast in the populated dashboard was 5.30:1.
- **Verified after the visual update.** `npm run verify` again passed all 854 tests and
  built the app. Chromium repeated the five viewport checks, opened Class Mode with
  the keyboard, and checked that long lesson and room names fit at 320 and 1200 CSS
  pixels. The new forest card’s mint text measured at least 5.20:1 against the
  brightest gradient and curve combination.
- **Needs device or live verification.** A deployed session, a physical Android device,
  screen-reader use and the offline Downloads handoff were outside this local check.

### Two-door dashboard and PWA cross-check · 2026-12-04

- **Verified locally.** Today and Planner have the same content width. Chromium verified the
  shared teacher green, the slate-blue office and their browser theme colours. The dashboard
  checks covered five viewport sizes, with the earliest desktop layout at 900px. The lowest
  computed text contrast was 5.30:1 in the populated screen and 5.15:1 for the soft primary
  text against the brightest point of the lead card’s decorative pattern.
- **Verified locally.** In a fresh Chromium session on the HTTPS preview, the built
  standalone manifest loaded and the service worker activated. With the network disabled,
  both `/` and `/downloads` loaded the cached app shell and showed the connection error
  for a signed-out session. The API health request failed offline as expected. The office
  bundle was absent from Cache Storage.
- **Verified locally.** `npm run verify` passed all 854 tests. The 30 door and bundle tests
  also passed when rerun against the final build.
- **Known limitation, reproduced locally.** A signed-in teacher with a saved
  lesson in IndexedDB could see it in Downloads while connected. Reopening
  `/downloads` offline loaded the cached shell, then stopped at the startup
  error because `/api/config` was unreachable. The lesson remained on the device.
- **Needs device verification.** A physical-device install and reopening a saved lesson in
  airplane mode remain unverified.

### Earlier verification · 2026-12-02

Run on this machine on 2026-12-02, against the current working tree:

```
npm run verify     → exit 0
  ├─ lint          → ESLint, --max-warnings=0, clean
  ├─ typecheck     → tsc on BOTH projects (client + worker), clean
  ├─ test          → 24 files, 641 tests, all passing
  └─ build         → production build; service worker precached 10 files (889.0 KiB)

npm audit          → 0 vulnerabilities
```

Two build warnings, both known and neither blocking: the main chunk exceeds
Vite's 500 kB advisory limit, and `inlineDynamicImports` is deprecated in
favour of `codeSplitting: false`.

### The approval gate, verified against the deployed Worker

Checked on 2026-12-02 against `teachers.lessonwell.workers.dev` (version
`8abf86b7`) with a real lesson, created and deleted for the purpose:

| Step | Result |
| ---- | ------ |
| `GET /api/lessons/:id/presentation` on a **draft** | `409 lesson_not_approved` |
| the same lesson once **approved** | `200`, six sections |
| `teacher_notes` and `assessment` in that payload | absent |
| the teacher-only string planted in `teacher_notes` | absent |
| the same lesson **returned to draft** | `409 lesson_not_approved` again |

The projector, the pupil worksheet and the offline download all read that one
endpoint, so this covers all three.

The integration tests run against **real PostgreSQL** (PGlite, Postgres compiled
to WebAssembly) with the actual migrations, the actual RLS policies and the
actual quota functions applied. They are not mocks. See
[TESTING.md](TESTING.md) for what the harness is faithful about and what it
stubs.

### Verified against a LIVE Supabase project

Applied to a real hosted project on 2026-11-27 (`ap-south-1`, Postgres 17):

- All 22 migrations applied cleanly, re-checked against the live project on
  2026-12-02: 30 tables, 91 policies, 23 functions, 9 enums, RLS enabled on
  29 tables, private `attachments` bucket.
- Bootstrap created the workspace, the Super Admin membership and the synthetic
  demo content.
- **Row-level security re-verified against the real database**, not only PGlite:
  the Super Admin reads their own content; a signed-in user who belongs to no
  workspace reads zero rows from every table; an anonymous visitor is refused
  outright; a self-promotion to `super_admin` is rejected by policy; and an
  attempt to forge an audit event is rejected.

This found a defect that would have broken the application completely — see
migration 0010 in §8.

### Verified against the live deployment

Deployed to Cloudflare on 2026-11-30 at
**https://teachers.lessonwell.workers.dev** (version `afc4aefb`), and checked
against the running origin rather than a local build:

- `/api/health?deep=1` reports `database: reachable`, `configurationProblems: 0`.
- `/api/config` carries the Supabase URL and the **anon** key only; grepped for
  service-role material and found none.
- Security headers present on **both** paths, which are generated by different
  code: the HTML from the `_headers` file (static assets bypass the Worker) and
  `/api` from `securityHeaders()`. CSP `connect-src` includes the Supabase
  origin, without which sign-in cannot work.
- The deployed service worker short-circuits `/api/` before `respondWith`, so
  API requests are never cached.
- Unauthenticated and malformed-token requests to `/api/me` both return 401,
  not 500.
- **A real sign-in end to end**: the Super Admin authenticated against live
  Supabase, and that token read `/api/me` and `/api/subjects` (200, rows
  returned) through the deployed Worker. This exercises the migration 0010
  GRANTs on the real database.

Preview URLs are disabled in `wrangler.jsonc` on purpose: each is a public
hostname serving a past version, so a build whose defect has since been fixed
would stay reachable by link.

### Outstanding owner action, security-relevant

**Supabase "Allow new users to sign up" is still ON.** Read from the live
project's `/auth/v1/settings` on 2026-11-30: `disable_signup: false`,
`mailer_autoconfirm: true`. Because the anon key is public by design, a stranger
can create an account for an address they do not control. Migration 0011 stops
such an account claiming an invitation, but the setting itself is the real fix,
and unbounded account creation also consumes the free tier this project is
budgeted to. Authentication → Sign In / Providers → turn it off. Invitations
keep working: they go through the service-role `/auth/v1/invite` endpoint.

### What has NOT been run

- No live Gemini call. The provider adapter has never spoken to Google.
- No invitation email sent.
- ~~No push notification delivered.~~ Delivered 2026-12-09 — see §1.
- An installed PWA has received one push notification (2026-12-09). Still no
  airplane-mode test, and no APK.
- No browser-based end-to-end test suite exists.

---

## 2. Scale

### Who the school actually is

Recorded because the code supports more than is in use, and designing from the
code rather than from the school has gone wrong twice.

- **Three teachers and a principal.** The owner is one of the teachers: they
  teach *and* run the school, which is why they are the only person with a route
  into both interfaces. The other two only teach.
- **The principal holds the `admin` role** (migration 0014) and does not teach.
  The office interface at `/office` is built for them as much as for the owner,
  which is why an Administrator landing on a teacher path is sent there and why
  their first-run setup is one step rather than four.
- **Nobody allocates teaching work.** The principal does not decide who teaches
  which chapter, and does not assign who covers an absence — the teachers settle
  that between themselves. This is a product boundary, not a missing feature, so
  it rules out a class of plausible-sounding additions: a "who is free this
  period" view, a chapter-assignment screen, a workload balancer. What the
  office does is staff and invitations, the school timetable, the school
  calendar, and reports.
- A consequence worth stating: "Cancel this period" in the office and the
  Substitution screen exist so that the office can *record* and *see* what is
  happening to the week, not so that it can direct who teaches. That line is
  what keeps the feature honest.

| Area                                                 | Files | Lines |
| ---------------------------------------------------- | ----: | ----: |
| `shared/` — domain model shared by client and Worker |     9 | 2,034 |
| `worker/` — API, auth, AI, spreadsheets, push        |    28 | 6,695 |
| `src/` — React PWA and design system                 |    29 | 7,524 |
| `supabase/` — migrations and seed                    |     9 | 1,834 |
| `tests/`                                             |    11 | 2,158 |
| `scripts/` — operational commands                    |     9 |   852 |

29 tables · 90 row-level security policies · 78 API endpoints · 14 screens.
Counts for tables and policies are read back from a live database after applying
the migrations, not counted by hand.

---

## 3. Phase 1 — Foundation and first real lesson

| Item                                              | Status                        | Evidence                                                                                                                                                           |
| ------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Project shell, single-origin Worker               | Verified locally              | Production build succeeds                                                                                                                                          |
| Versioned SQL migrations                          | Verified locally              | All 7 apply cleanly; 29 tables created                                                                                                                             |
| Authentication (JWKS, alg allowlist, iss/aud/exp) | Implemented                   | [worker/auth.ts](../worker/auth.ts). Token verification is unit-tested only through type-level use; **no live token has been verified**                            |
| Super Admin bootstrap                             | Implemented · Needs the owner | [scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs) runs and is idempotent by design, but has never been run against a live Supabase project |
| Teacher onboarding wizard                         | Implemented                   | [src/screens/Onboarding.tsx](../src/screens/Onboarding.tsx)                                                                                                        |
| Subject catalog and custom subjects               | Verified locally              | `rls.test.ts` proves a teacher can create a private subject, cannot create a shared one, and cannot see a colleague's private subject                              |
| Today                                             | Implemented                   | [src/screens/Today.tsx](../src/screens/Today.tsx); the day builder beneath it is verified by `day.test.ts` (17 cases)                                              |
| Timetable and planner                             | Verified locally              | `day.test.ts` covers recurring slots, cancellation, moves preserving the original date, replacement, holidays and extra periods                                    |
| Editable AI lesson drafts                         | Implemented · Needs the owner | The full path exists and its validation is tested with synthetic responses; **no real Gemini response has been processed**                                         |
| Cross-teacher isolation                           | **Verified locally**          | `rls.test.ts` — teacher B sees 0 of teacher A's lessons, cannot update or delete them, and cannot reach them by id                                                 |

**Phase 1 acceptance — custom subject through shared components without a code or
configuration change:** verified by construction and by test. There is no
subject-specific column, table or branch anywhere in the schema or the code; a
subject is a row. `rls.test.ts` creates a "Robotics Club" subject at runtime and
it behaves identically to a seeded one.

---

## 4. Phase 2 — Classroom pilot

| Item                                                                     | Status                        | Evidence                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PWA manifest, icons, installability                                      | Implemented · Needs the owner | Manifest and three PNG icons are produced by the build; **install has not been tested on a device**                                                                                                                    |
| Service worker and app shell precache                                    | Verified locally              | [scripts/build-sw.mjs](../scripts/build-sw.mjs) asserts the shell is in the precache manifest and **fails the build otherwise**. It currently precaches index.html, the JS bundle, the CSS, the manifest and the icons |
| Offline downloads, account-scoped                                        | Implemented                   | [src/lib/offline.ts](../src/lib/offline.ts). Logic is sound and read-back verified in code; **not yet exercised in a browser or in airplane mode**                                                                     |
| Class Mode                                                               | Implemented                   | [src/screens/ClassMode.tsx](../src/screens/ClassMode.tsx)                                                                                                                                                              |
| Answers hidden until revealed                                            | **Verified locally**          | `present.test.ts` — the projector payload contains no `answer` field, no correct-choice marker and no rationale; a runtime guard throws if one is ever reintroduced                                                    |
| Diagrams                                                                 | **Verified locally**          | `diagram.test.ts` — "3 groups of 4" must equal 12; a caption of `2 x 6 = 12` is rejected as describing a different picture even though the arithmetic is true                                                          |
| Quizzes and worksheet printing                                           | Implemented                   | Print stylesheet and a separate worksheet route that renders the answer-free payload                                                                                                                                   |
| Daily quotes                                                             | Verified locally              | Seeded, deterministic per day, bilingual                                                                                                                                                                               |
| Class logs                                                               | Implemented                   | [src/screens/Review.tsx](../src/screens/Review.tsx), `work.ts`                                                                                                                                                         |
| Live AI: Maths visual, Telugu reading, Science in Telugu, custom subject | **Needs the owner**           | Requires a Gemini API key. The prompts, schemas and validation are in place                                                                                                                                            |
| Airplane-mode test on Android                                            | **Needs the owner**           | Requires a device                                                                                                                                                                                                      |

---

## 5. Phase 3 — School operations and review

| Item                                             | Status                        | Evidence                                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks                                            | Implemented                   | [src/screens/Tasks.tsx](../src/screens/Tasks.tsx)                                                                                                                                                                                  |
| Recording class logs, results and carry-forwards | Implemented                   | [src/screens/AfterClass.tsx](../src/screens/AfterClass.tsx). Added during review: the endpoints existed but **no screen wrote to them**, so the weekly review could only ever show its empty state                                 |
| Weekly review with linked evidence               | Implemented                   | Every suggestion carries the ids of the logs or results it came from; denominators are shown rather than implied                                                                                                                   |
| Resource library and sharing                     | **Verified locally**          | `rls.test.ts` — sharing a lesson exposes the lesson and nothing else; class logs, results and attachments stay at zero                                                                                                             |
| Excel import with preview and idempotent commit  | Verified locally              | `sheets.test.ts` covers the reader, the writer, formula-injection escaping, and hostile input (zip bomb, entry flood, XXE). The resolve-or-create commit path is implemented but **not yet covered by an automated test**          |
| Excel and CSV export                             | Verified locally              | Round-trip tested; exports are safe to open                                                                                                                                                                                        |
| Google Forms links                               | Implemented (links only)      | Links can be saved as resources. **Response-sheet import is not implemented** — it needs an approved Sheet and credentials, per the brief                                                                                          |
| Reminders                                        | Implemented · Needs the owner | [worker/scheduled.ts](../worker/scheduled.ts). Dedupe is **verified locally** (`quota.test.ts`: exactly one of five overlapping claims wins). Actual delivery needs VAPID keys and a device                                        |
| Backup and restore                               | **Verified locally**          | `backup.test.ts` proves table ordering is foreign-key safe, a jsonb lesson body survives a round trip unchanged, and RLS still isolates teachers afterwards. **Restoring into a separate live Supabase project has not been done** |
| Cloudinary                                       | Not implemented, by design    | Optional; stays off until credentials and a requirement exist                                                                                                                                                                      |
| HubSpot                                          | Not implemented, by design    | The brief defers it until the owner defines a workflow                                                                                                                                                                             |

---

## 6. Phase 4 — Staff onboarding and private APK

| Item                                             | Status                                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Two-teacher isolation                            | **Verified locally** (`rls.test.ts`)                                                                                                |
| Controlled sharing                               | **Verified locally** (`rls.test.ts`)                                                                                                |
| Account suspension revoking an existing session  | **Verified locally** — a suspended teacher reads nothing and writes nothing, and reactivation restores access without a new sign-in |
| Admin audit log                                  | **Verified locally** — Super Admin only; no user token can write to it                                                              |
| Account-specific offline cache cleanup           | Implemented; not browser-tested                                                                                                     |
| Invite recovery / owner-assisted onboarding      | Implemented · Needs the owner                                                                                                       |
| A real school week pilot                         | **Not done**                                                                                                                        |
| Bubblewrap APK, Digital Asset Links, signing key | **Not started** — requires a deployed origin first. `/.well-known/assetlinks.json` does not exist yet                               |

---

## 7. AI quota and free-tier handling

| Item                                        | Status               | Evidence                                                                              |
| ------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| Quota counting invariant                    | **Verified locally** | `quota.test.ts` — with a limit of 3 and 8 reservations, exactly 3 are allowed         |
| Quota correct under _true_ concurrency      | **Needs the owner**  | See the caveat below — this is weaker than it first appears                           |
| Retries do not double-charge                | **Verified locally** | A replayed idempotency key returns the stored response and writes no second usage row |
| In-flight duplicate detection               | **Verified locally** | A second submission of the same key while the first is running is refused             |
| Per-teacher and per-workspace limits        | **Verified locally** | Both enforced independently                                                           |
| Quota resets on the school's local date     | **Verified locally** | Not UTC midnight, which would roll over mid-afternoon in Asia/Kolkata                 |
| Graceful degradation when AI is unavailable | Implemented          | Planning, editing, Class Mode and saved lessons do not depend on it                   |
| Provider timeout, invalid output, 429       | Implemented          | Each maps to a distinct, actionable message                                           |

**A caveat on the concurrency claim.** PGlite is a single in-process database
connection, so statements in these tests cannot genuinely interleave. They prove
the _counting invariant_ — repeated reserve/complete cycles never exceed the
limit — not parallel execution. The actual protection against two simultaneous
requests is the `SELECT ... FOR UPDATE` row lock inside `app_ai_reserve`, which
serialises every quota decision for a workspace. That lock is correct by
construction but **cannot be exercised without two connections**, so confirming
it needs a hosted Postgres. An earlier draft of this document claimed
"verified under concurrency"; that was too strong and has been corrected.

**An important caveat on limits.** Gemini free-tier allowances were reduced
substantially during 2026, and recent third-party reports put Flash models at
roughly 20 requests per project per day. Google does not guarantee free limits
and sources disagree. The application therefore **hardcodes no number**: the
Super Admin sets the workspace quota, and the operator must read the real figure
from their own Google AI Studio rate-limit page. See [AI_PROVIDER.md](AI_PROVIDER.md).

---

## 8. Defects found and fixed during review

A structured review of the finished code found these. All are fixed and, where
the fix was testable, pinned by a test.

| Defect                                                                                                                                                                                                            | Severity     | Fix                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------- |
| `GET /api/quizzes/:id` returned the full body, **including the answer key**, for a quiz shared into the library — defeating the separate owner-only `/answers` endpoint                                           | **Security** | Explicit `owner_id` filter; regression test in `rls.test.ts`                                       |
| An invited teacher whose account **already existed** could never be claimed, because the claim was attached to a trigger that only fires on account creation. They were permanently stuck at "No workspace found" | **Blocking** | New `app_claim_invitation()` and `POST /api/claim-invitation`, attempted automatically; four tests |
| The Assistant's **Generate a Quiz** mode threw a `TypeError`: the server returns a `QuizBody` and the screen read `body.sections` from it, then tried to save it as a lesson                                      | **Blocking** | Separate quiz draft state, review UI, and save to `/api/quizzes`                                   |
| A malformed token raised a raw `SyntaxError`, answering **500 instead of 401**                                                                                                                                    | Correctness  | Caught and mapped; covered by `auth.test.ts`                                                       |
| `comparison` diagrams were **impossible to generate** — the AI schema's field names collided with the integer `rows`/`columns` used by `array`, so every one was silently discarded                               | Correctness  | Renamed and mapped on the way in                                                                   |
| A period moved **more than 31 days** forward never appeared on its new date                                                                                                                                       | Correctness  | Query now matches either end of the move                                                           |
| Today used the Worker-wide `SCHOOL_TIMEZONE` while reminders used `workspaces.timezone`, so changing the school timezone moved one and not the other                                                              | Correctness  | Both read the workspace row                                                                        |
| Turning reminders off on one device **unsubscribed every device**                                                                                                                                                 | Correctness  | Scoped by endpoint                                                                                 |
| Three validation rules existed in the database but not in Zod, turning a user mistake into a **500**                                                                                                              | Correctness  | Mirrored as `.refine()` rules                                                                      |
| The idempotency hash passed a key array as `JSON.stringify`'s **replacer**, which filters keys at every depth instead of sorting them — a nested fingerprint would have collided                                  | Latent       | Proper recursive canonicalisation                                                                  |
| Admin routes consumed the rate-limit bucket **twice**, halving the real allowance                                                                                                                                 | Correctness  | Dispatcher is the single place                                                                     |
| `/api/health` reported `ok` while Supabase was paused or unreachable — the outage most likely to occur on a free project                                                                                          | Operability  | Opt-in `?deep=1` check returning 503                                                               |
| An admin could move an active teacher back to `invited`                                                                                                                                                           | Correctness  | Removed from the accepted values                                                                   |
| `tokens.css` claimed the Telugu font was self-hosted; **no font is bundled**                                                                                                                                      | Honesty      | Comment corrected with the exact steps to bundle one                                               |

## 9. Known defects and rough edges

Honest list of what I would fix next, in priority order.

0. **~~The trash has never run against the real database.~~ CLOSED 5
   December 2026.** Migration 0030 was applied to the hosted project (after a
   fresh backup), deployed, and driven end to end against the live Worker: a
   lesson created, deleted, confirmed hidden from `/api/lessons`, confirmed
   listed in `/api/trash` with a real countdown, a replacement written on the
   same freed period (the showstopper the design exists to prevent), restore
   refused with the real collision message, restore succeeded once the
   replacement was removed, the presentation endpoint refusing the trashed
   lesson, and "Empty the trash" removing it from the list at once. Checking
   the database afterwards found the drill's rows **gone entirely** — the
   15-minute cron had already run `app_purge_trash` for real, against
   production, with the school's two actual lessons untouched throughout. The
   browser side is covered too: the Trash screen renders and routes without a
   console error, is reachable from More, and the delete dialog's wording was
   confirmed against the live build. Still reasoning rather than observation:
   the exact shape of Supabase's bulk-delete response under a genuinely
   unconfirmable object (an attachment whose upload never finished) has not
   been produced on purpose and watched force-purge after its grace period.

0. **~~The school office has not been opened in a browser.~~ CLOSED 5
   December 2026.** The full office browser suite now runs and passes,
   including the office's own sign-in screen — distinct heading, distinct copy,
   a link back to the teacher door — checked SIGNED OUT with no session at all,
   which nothing had exercised before. The Staff roster's actions (View as,
   Reset password, Suspend) are confirmed present and correctly labelled for an
   active teacher. Not yet done: nobody holding the `admin` role exists in the
   live workspace (today it is one `super_admin` and one `teacher`), so no
   browser test has signed in AS the office rather than visited it as the
   owner — the "wrong door" refusal for an ordinary teacher, and the office's
   own view of itself under that role, are therefore still reasoning from the
   server-side RLS tests rather than something a browser has shown. Creating a
   principal account to close that gap sends a real invitation and is the
   owner's call, not a thing to do to get a test to pass.

0. **Not built, and deliberately so — voice input.** Dictating a question
   instead of typing it is the single most requested thing for a teacher
   holding chalk, and the browser's `SpeechRecognition` is free. It is **not
   being built now**, by decision, not oversight: on Chrome for Android the API
   sends audio to Google's servers, Telugu recognition of classroom vocabulary
   is the part that would decide whether it is usable at all, and neither can be
   judged from a desk. It belongs after a classroom pilot has shown whether
   typing is actually the obstacle.

0. **The password-reset email has never actually been sent or opened.** Both
   new paths — a signed-in teacher emailing themselves a link from Settings,
   and the office sending one to a locked-out teacher — are confirmed to call
   the right Supabase function with the right address, and the browser
   confirms the office control is present, correctly labelled and refused to
   anyone it should not reach. What is **not** verified, deliberately: no test
   actually triggers an email. The e2e suite's own rule is that it never acts
   on the one real teacher account's data in a way the account holder did not
   ask for, and a real reset email with a real link is exactly that. So the
   `PASSWORD_RECOVERY` screen that catches the link and asks for a new
   password — the whole reason this took more than wiring up two function
   calls — has been read closely but never actually opened by clicking a real
   email on a real device.

1. **No privileged action has ever been performed with MFA actually on.**
   Enforcement now exists (0027 plus `requirePrivileged`), and the rule is that
   an account which has enrolled a second factor must use it. The hosted
   project has **zero factors enrolled**, so the only path exercised live is
   the one that lets the action through. The enforced path is covered by unit
   tests and has never run against a real `aal2` session. Enrol TOTP on the
   owner account and it becomes testable — and real.

2. **~~The browser test suite exists and has never been run.~~ CLOSED 4
   December 2026.** `@playwright/test` is installed, chromium is downloaded,
   and the suite runs in about a minute against `wrangler dev --local` with the
   real Supabase project: **31 passed, 0 skipped**. Every teacher screen, every
   office screen, the `/admin` redirect, the trailing-slash bookmark, and the
   approval rule in the interface.

   Running it for the first time found **four tests that could not fail**,
   which is the real return on the exercise:

   - the sign-in helper used `isVisible()`, an immediate check, against an app
     that renders "Starting LessonWell" while it loads — so it skipped signing
     in and then asserted only that *an* `h1` existed, which the sign-in screen
     satisfies. It reported success while signed out, and 28 tests failed on
     the wrong screen;
   - the approval-rule test — the PRD's "nothing reaches a class until the
     teacher approves it" — looked for `getByRole('row')` and a link named
     open/edit, while Lessons renders `<li>` and a `<Button>Open</Button>`. The
     locator could never match, so the test had skipped itself every run since
     it was written, and the skip looked like a data problem;
   - two office tests asserted on text and a URL that are equally true when
     signed out.

   A skip reads like a pass in the summary line. That is what made the most
   important test in the file invisible.

   The old item, for the record: `npm install -D @playwright/test` 24 Playwright
   tests cover every screen, the controls whose absence was once claimed to be
   a fix, and the approval rule in the interface. `npm install -D
   @playwright/test` and the chromium download were both refused by a
   permission check, so nothing in `tests/e2e` has executed. Two commands make
   it real; see `playwright.config.ts`. Nine screens added on 2026-12-02 have
   therefore still not been driven in a browser.

3. **~~The HTTP seam for a second teacher is unproven.~~ CLOSED 2026-12-02.**
   A second teacher was invited and accepted, so the path could finally be run
   against the deployed Worker with two real accounts. Verified in production:

   - `GET /api/admin/teachers` returns her **display name**, not "unnamed
     member" — the HIGH finding from the 2026-12-02 review, which was
     invisible while the workspace had one member;
   - `POST /api/classes` and `POST /api/slots` with her `teacherId` create rows
     owned by **her**, not by the office;
   - she can read the period the office made for her, which is the whole point
     — a row owned by the office would be invisible to her;
   - she cannot read another teacher's lesson;
   - the Super Admin can read the period (0019) and her class logs (0028).

   The last three were checked by evaluating RLS under her identity against
   the production database, read-only in a rolled-back transaction, because
   her password is hers and not something this project holds. Test rows were
   removed; her own onboarding class and period were left alone.

   **Still unproven:** `?scope=all` being refused to a non-super-admin through
   a real teacher session. The decision is unit-tested (`scopeToOwner`) and the
   database half is covered, but no request has been made with her token.

4. **The timetable import commit has no automated test.** It is no longer
   row-by-row, but each of its three batched passes is atomic only in itself,
   so a failure between passes can still leave subjects and classes created
   without their periods. The response reports `requested` against what was
   written, so a shortfall is visible rather than silent.

5. **~~An attachment row is created before its bytes.~~ CLOSED 2026-12-12.**
   `upload-url` still inserts the row before signing, so a dropped PUT on a
   weak connection still orphans one — that part is unchanged and is not
   being fixed, since the honest answer is "make it visible and let it be
   removed," not "stop it happening." `GET /api/attachments` had existed with
   no caller; Settings → "Your uploaded files" is now that caller, listing
   every file against the 500-file quota and flagging one not attached to any
   lesson.

6. **~~A term cannot be edited or removed.~~ CLOSED 2026-12-12.** `PATCH` and
   `DELETE /api/terms/:id` exist now (migration 0041). Overlap is still not
   forbidden by the database and the Terms panel still only warns about it —
   that has not changed. Editing a term's dates re-runs 0023's lookup for
   every row in the workspace that names a term, via a new
   `app_recompute_terms` function, so a correction is reflected in existing
   work, not only in rows written after it. See the CHANGEBOOK entry for what
   deleting one actually does (nothing is lost; rows are unfiled or refiled).

7. **~~Several tables still have no UI.~~ CLOSED 2026-12-12 for quotes; still
   true for `extra_periods`.** A new owner-only screen (Office → Terms →
   "Quote of the day") manages the quote pool. `extra_periods` still has no
   dedicated admin screen — but it was never only reachable by SQL to begin
   with: a teacher has created and deleted her own one-off periods from the
   Planner since the feature was built. What was genuinely missing, and is
   now fixed, is narrower: the office could not **see** a colleague's one-off
   period when arranging substitute cover (`/office/substitute`), which this
   list previously described as the table having no admin policy in 0019.
   `extra_periods_select_admin` (0041) closes exactly that, read-only.

8. **A suspended teacher keeps readable offline downloads until next sign-in.**
   Deliberate — the alternative is a lesson vanishing mid-class — and
   documented in [OPERATIONS.md](OPERATIONS.md).

9. **No alerting.** Logs are structured and redacted, but nothing watches them.
   See check 43 in [SECURITY_AUDIT.md](SECURITY_AUDIT.md).

10. **Security-critical modules with no automated test.** Nothing exercises
    `worker/auth.ts` (JWT verification and the algorithm allowlist),
    `worker/http.ts`, `worker/log.ts`, `worker/supabase.ts`,
    `worker/push/vapid.ts`, or any route handler. The access model is well
    tested *at the database*, which is where it is enforced, but the
    token-verification path in front of it is reviewed rather than tested.

11. **Remaining dead endpoints.** `GET /api/class-logs` still has no caller, so
    a teacher cannot re-read what she wrote about a class; `GET
    /api/quiz-results` likewise, so recorded results are visible only inside
    the current week's Review. `POST /api/ai/translate` has no caller and the
    Assistant hides the mode.

### Fixed since 2026-11-27

- **Public signup was open on the live project** (`enable_signup: true` with
  email confirmations off) — the invitation-takeover chain migration 0011
  documents. Now `false`, verified against `/auth/v1/settings`, and the auth
  config is tracked in `supabase/config.jsonc` rather than being a dashboard
  checkbox nothing would notice drifting.
- **A draft lesson could be projected.** The presentation endpoint now refuses
  anything not approved, covering the projector, the pupil worksheet and the
  offline download. Verified against the deployed Worker.
- **The timetable import could exceed the free-tier subrequest limit.** A
  60-period week cost ~90 subrequests against a cap of 50. Now ~8, constant.
  Verified live with 60 periods.
- **Attachment upload had never been exercised end to end.** Signed upload, PUT
  to Storage, signed download, bytes byte-identical, DELETE, then 404 —
  verified against live Supabase Storage.
- **No quiz screen, no lesson list, no school-timetable UI, no attachment UI.**
- **No class or subject management after onboarding**, and **no syllabus
  import**.
- **Terms were never set.** Every client write hard-coded `termId: null`; a
  row's term is now derived from its own date (0023), and the `?termId=` filter
  separates Term 1 from Term 2 where it previously matched nothing.
- **A Telugu webfont is bundled**, **Class Mode loads the linked quiz**, and
  **carry-forwards can be closed**.

---

## 10. What the owner needs to do next

**Current priority — online classroom pilot.** Start with one teacher and one
scheduled lesson, then repeat during the school week if the first lesson runs
successfully. The pilot is awaiting a teacher and a scheduled lesson.
[Classroom pilot runbook](CLASSROOM_PILOT.html)

**Preflight, 2026-12-05.** Public requests to Teaching, School office and
`/api/health` returned HTTP 200. Signed-in lesson access and classroom
projector use remain to be checked with the pilot teacher.

Steps 1 to 4 of the original list are **done**, and public signup has since
been closed: the Supabase project exists in `ap-south-1` with all 28
migrations applied, the workspace and Super Admin
membership are bootstrapped, the Worker is deployed at
`teachers.lessonwell.workers.dev`, and Groq is connected and generating. What
remains, in order:

1. **Change the Super Admin password.** It is currently a weak one that was
   typed into a chat transcript. Settings → Password. Then enable MFA on the
   account — noting §9 item 1, that the application does not yet enforce MFA on
   privileged actions, so this protects sign-in only.
2. Invite one teacher and confirm whether invitation email actually sends; if
   not, use the documented owner-assisted path
   ([TEACHER_ONBOARDING.md](TEACHER_ONBOARDING.md)).
3. Take a backup and **restore it into a second, throwaway Supabase project**
   before relying on it ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).

### Future tasks

- Fix fresh offline startup so a signed-in teacher can reopen Downloads.
  Verify the fix in airplane mode on a physical phone with the installed PWA.
- Package the Android APK after the classroom pilot.
  [Android packaging guide](APK_PACKAGING.md)
