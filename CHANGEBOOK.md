# Changebook

Version history for LessonWell.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries record what changed and, where it is not obvious, **why** — a decision
that cost an afternoon is worth a sentence here. Anything that is implemented but
not yet verified against a live service is marked as such rather than listed as
if it were finished; [docs/STATUS.md](docs/STATUS.md) holds the full picture.

---

## [Unreleased]

### Fixed — a picked school location could show as set even when the save had failed

Found right after the previous fix deployed, while checking why a school
location still was not showing: `LocationCard` (src/screens/Admin.tsx)
updated its own display the moment a place was picked, regardless of
whether the save to the server actually succeeded. `save` now reports
whether it saved, and the card only reflects a pick once that is true —
so a failed save now shows as the failure it is (the danger callout at the
top of School settings), not as a place that looks chosen but was never
written to the database.

### Fixed — the school location never actually saved, and a cache bug that could have hidden either weather

Found live: an administrator picked a school location in Office → School
settings, and it was never written to the database. The Home location in a
teacher's own Settings saves the moment you pick a result; the School
location required picking a result AND THEN pressing a separate "Save
location" button below it — easy to miss, since the picker already shows
the place as chosen. School location now saves on pick too, the same as
Home; the "Save location" button is gone because there is nothing left for
it to do.

Also found and fixed while looking into it, not yet seen to cause a visible
problem: `currentWeather` (src/lib/weather.ts) cached every location's
result under one shared key instead of one key per place. With the header
showing up to two weathers (school and a teacher's own home) going through
the same function, this could have made one answer overwrite the other's
cached entry and force an unnecessary refetch. New regression test:
`tests/unit/weather-client.test.ts`, proving two different places keep
independent, correctly-returned cache entries.

**If you already picked a school location and it does not show:** open
Office → School settings and pick it again — it never reached the database
the first time, so there is nothing stored to display yet.

### Added — a Help screen for teachers (not deployed)

`src/screens/Help.tsx`, reachable from the sidebar and from More. A plain
guide to the teacher side of the app — Today, Planner, the Assistant,
writing and approving a lesson or quiz, Class Mode, After class, Review,
Syllabus, Tasks, Resources, Downloads and offline use, Trash, Settings, the
header greeting/weather, and signing out — written in short, everyday
sentences for a teacher reading it for the first time, not developer
documentation. One question per topic, closed by default
(`<details>`/`<summary>`, no JavaScript needed to open one, and a phone's
own page search can still find text while it is closed).

### Added — a time-of-day greeting and up to two weather readings in the teacher header (not deployed)

The teacher header now reads "Good morning, Priya" (morning/afternoon/evening,
from the workspace's own timezone — not the device's clock), with the current
weather beside it for each location that has been set: "· 🏠 24°C · 🏫 31°C".

Two separate locations, each optional, each a real place picked from a search
rather than typed coordinates:

- **The school's**, one pair of coordinates for the whole workspace, set once
  in Office → School settings (migration 0042, `workspaces.latitude/
  longitude/location_label`).
- **A teacher's own "home"**, personal to the account and set from the
  teacher's own Settings (migration 0043, the same three columns on
  `profiles`) — visible only to that teacher, and separate from the school's.

Neither is a per-teacher GPS location: there is no location permission
prompt and no battery cost, on either screen. Weather and the place search
both come from Open-Meteo (https://open-meteo.com), chosen because it needs
**no API key at all** — a genuinely free tier, not a trial, and nothing for
the owner to sign up for or keep in the Worker's secrets. Called directly
from the browser (never through the Worker), so it costs nothing against
Cloudflare's free-plan subrequest ceiling either, and is cached in the
browser for 20 minutes per location.

The search-and-pick form (`src/components/LocationPicker.tsx`) is one
component used by both screens, so the search, the pick, and the pairing
rule exist in one place rather than two. Three ways in, in order, each
offered only once the one before it comes up empty:

1. The ordinary search (Open-Meteo, GeoNames-backed) — towns and cities.
2. **"Try a more detailed search (OpenStreetMap)"** — Nominatim, still no
   key, crowd-mapped so a small Indian village is far more often on it than
   on GeoNames. Offered as a deliberate second step, not tried automatically
   on every search, out of respect for Nominatim's usage policy (a shared
   community resource, not a hosted free tier with a published quota).
3. **"Enter coordinates instead"** — a typed latitude/longitude pair,
   validated to the same range as the database's own CHECK constraints, for
   a place genuinely on neither.

### Added — the owner can sign in as a teacher (not deployed)

Office → Teachers → **Sign in as**, owner-only. This opens a real, working
session as the chosen teacher: not a preview, and not the existing
read-only **View as** (which stays unchanged, and is the better choice when
a read-only look is enough). Anything done in it — editing a lesson, saving
a result, changing a setting — is recorded as the teacher's own action, which
is the deliberate trade-off of actually being signed in rather than watching
over someone's shoulder; `docs/SECURITY.md` and the route's own comment say
so plainly. A sticky red banner naming who is being impersonated is visible
on every screen until **Stop impersonating** restores the owner's own
session on the same device.

Gated as strictly as appointing an administrator: owner only, the second
factor if one is enrolled, only an active teacher (never a colleague of
equal or higher rank, never the owner's own account), and the start of every
session is written to the audit log. There is no "log in as" primitive in
Supabase Auth; this asks its admin API for a magic-link token the same shape
a sign-in email would carry, and redeems it directly instead of emailing it.

Signing out of an impersonated session, however it happens — the banner's
own button, or the ordinary "Sign out" on a screen reached while
impersonating (the suspended-account screen, for one) — restores the
owner's own session rather than ending it, and does not touch either
account's downloads or push subscription on this device.

**Not deployed.** `npm run verify`: 53 test files, 1203 tests — new coverage
for the route's gating and the magic-link exchange
(`tests/unit/impersonate-route.test.ts`), and for the one real hazard on the
client side, that an ordinary account switch must not wipe a device's
downloads mid-impersonation (`tests/unit/session.test.ts`) — lint, both
TypeScript projects and the build, all green.

### Added — a term can be edited and removed, the office sees one-off cover periods, and two owner-only admin screens (not deployed)

Four small gaps closed, found by checking the code against the project's own
status docs rather than trusting them:

- **A term can now be edited and removed** (Office → Terms). Editing re-runs
  the workspace's own date-to-term lookup for every lesson, quiz, result and
  class log, so a corrected range is reflected everywhere a report reads
  `term_id`, not only in work recorded after the fix. Removing a term does
  not delete anything filed under it — it unfiles those rows, and any that
  fall inside a different remaining term are refiled there automatically (a
  side effect of an existing trigger, not new code — see
  `supabase/migrations/0041_terms_editable_and_extra_periods_visible.sql`).
- **The office can see a colleague's one-off cover period** when arranging
  substitute cover (`/office/substitute`). The query and the label already
  existed; only a read-only RLS policy was missing (`extra_periods` got none
  in 0019, by its own admission). Still read-only: the office cannot create
  or edit one.
- **A quote-of-the-day pool, with an owner-only screen to manage it**
  (Office → Terms → "Quote of the day"). `GET /api/quotes` has shown
  whatever was in the table since the first build; nothing had ever written
  a row.
- **An "orphaned upload" is now visible and removable** (Settings → "Your
  uploaded files"). `GET /api/attachments` already existed to make a
  dropped-upload row visible; it had no caller until now.

Migration 0041 adds one new RLS policy (`extra_periods_select_admin`) and
one new function (`app_recompute_terms`); nothing about the `terms_admin_write`
or `quotes_admin_write` policies needed to change, since both already permit
the writes these routes make.

**Not deployed. Not migrated.** `npm run verify`: 52 test files, 1189 tests
(including a new integration suite against real Postgres,
`tests/integration/terms-quotes-extra-periods.test.ts`), lint, both
TypeScript projects and the build, all green.

### Changed — a real logo, and a link-preview image for chat apps

Replaced the placeholder "L" app icons (`public/icons/`) with a designed
logo, and added `public/og-image.jpg` plus `og:*`/`twitter:*` meta tags in
`index.html`, so pasting the app's address into WhatsApp, Slack or iMessage
now shows the name, a one-line description and an image instead of a bare
link. `noindex, nofollow` is unaffected: it only keeps search engines from
indexing the app, not a preview bot from fetching `og:image`.

The maskable icon (`icon-maskable-512.png`, what Android crops to a circle
or squircle for a home-screen icon) is a separate, more tightly padded crop
of the same artwork — the source icon's text sits close to its bottom edge,
which would otherwise clip under that mask. Flagged, not fixed: the
full-scene icon is noticeably busier than a typical app icon at genuinely
small sizes (a browser tab, 48px); it is still clearly "a teacher at a
board" there, just with illegible text. A simpler mark is the fallback if
that turns out to matter.

The two image URLs in `index.html` are hardcoded to the current deployed
origin, because a preview bot fetches them from its own server and nothing
in this build knows the deployed address at run time — update them by hand
if this is ever redeployed elsewhere.

### Changed — one shared sign-in page for both doors (not deployed)

`src/screens/SignIn.tsx` is now a single form for the teacher app and the
school office, instead of two pages with their own copy and colours. Whoever
signs in lands on Today or in the office according to their membership's
role, not according to which address they used to get to the form — a
teacher who opens `/office` is now sent to Today rather than shown a "wrong
door" message, which is removed along with `WrongDoorScreen`.

**Fixed, found while making this change:** a sign-in-link request for an
address with no account used to throw, and the form showed the result as a
danger callout — the same wording as success, but a different colour and
`role="alert"` where success had none, which is exactly the distinction
"the same message either way" was supposed to deny. Both cases now take the
identical success path; a new test (`tests/unit/sign-in-enumeration.test.ts`)
covers it, since nothing had before.

A browser test for the new form (`tests/e2e/sign-in.spec.ts`) initially
could not find the password field at all: `getByLabel('Password', { exact:
true })` doesn't match, because the field's accessible name includes its
required marker ("Password *") even though the marker is `aria-hidden`.
Every other required field has the same name, and the existing
`auth.setup.ts` already knew to leave `exact` off; the new test now does
the same.

Also updated: `minimatch` to 11.0.10, clearing a low-severity advisory in a
lint/build dependency.

### Fixed — offline chat and AI model availability

The floating assistant opens after an offline restart for built-in LessonWell
help. Older browsers can load the model list without the newer AbortSignal
helpers. The picker explains unavailable Gemini setup and offers retry when
the lookup fails.

### Changed — full-screen assistant chat

The floating assistant opens full-screen on phones and in the installed PWA.
It has a visible Close button and keeps the composer above the on-screen
keyboard. Wider browser windows use the floating panel.

Small finger movements now count as taps, and chat can open full-screen in
embedded browsers without the native modal API. Deliberate drags still move
the launcher.

### Changed — teaching workspace interface

The teaching workspace uses a powder blue palette for navigation,
sign-in and shared screens. Today puts the current or next period first and uses
a compact status strip when there are no periods left. Due now and the board
quote sit beside the timetable on desktop, with planning tools below. Due now
comes before the timetable on phones. The More screen uses responsive destination cards.

### Changed — school office interface

The school office uses the Stitch export's slate-indigo palette for navigation,
sign-in and shared screens. The staff dashboard has a compact heading and
role-aware roster with status counts and shortcuts to the timetable and cover.
Classes, timetable, substitution, term reports and personal settings share the new styling.

### Fixed — audit fixes: backups, account links, approval and access (deployed 2026-12-11)

Migrations 0038, 0039 and 0040 are applied to production. On any other
database, run `npm run db:migrate` **before** deploying this Worker: without 0040
the morning reminders fail.

**Backup and restore**
- Dates could come back a day early. Backups (format 2) are now serialised and
  parsed by Postgres, from one read-only snapshot. Older backups have their
  dates repaired on restore; the limits are in docs/BACKUP_RESTORE.md.
- Restore failed on a foreign-key order (attachments), and triggers could
  rewrite restored rows.
- Backups now carry attachment files and the account list, and report
  themselves incomplete if a file cannot be downloaded.

**Invite and password-reset links**
- Links from the email now open on a different device or browser from the one
  that asked, with a clear message when expired or already used. A teacher with
  two-step sign-in is asked for the code before setting a new password.

**Approval and sharing**
- Unapproved lessons and quizzes can no longer be shared, published, projected
  or printed. Restoring from trash revives only what was trashed together.
- AI-written quizzes are saved as drafts to check and approve.
- Approved lessons are never auto-saved over.

**Access**
- An invitation is claimed only once the email address is confirmed, and a
  class with history cannot be deleted. **Behaviour change:** the office cannot
  assign classes or a timetable to an invitee until they open their link.

**Reminders, shared phones, offline**
- Reminders are per device and stay within the free plan's request limit.
- Signing out removes downloads first, then stops this phone's notifications.
- A suspended or signed-out account could still open Class Mode by the Back
  button or a saved link.
- With no server, the app opens to Downloads and Class Mode.
- An answer-key print view was added at `/print/answers/:quizId`.

**Database filters**
- Single-value filters were sent with quotes that PostgREST compares literally,
  so some lookups silently matched nothing.

### Fixed — Gemini's default model had been silently retired by Google

The hardcoded default Gemini model, `gemini-2.5-flash`, stopped being
available to new API keys at some point this year and nobody here found
out, because `GEMINI_API_KEY` had never been set in production until this
week — nothing had ever actually called Gemini's live API before. The
moment it was set and Gemini became selectable, every request failed with
a near-instant `http_404`. Confirmed directly against Google's
`generateContent` endpoint: the error names its own cause and its own
replacement, `gemini-3.5-flash-lite`, now the default everywhere Gemini's
model was hardcoded.

No test here calls a real provider API — every adapter is tested against
synthetic HTTP fixtures — so a model string a provider quietly retires has
no automated guard. If Gemini chat ever reports "unavailable" again, a
fast failure (tens of milliseconds, not a timeout) is the signature to
check for first.

### Changed — Gemini replaces NVIDIA as the second chat provider

Removed NVIDIA entirely — the personal-key system, the trial-vs-production
split, the "verify this saved key" step in Settings, all of it (migration
0037). Google Gemini takes its place in the chat picker, the Assistant and
the lesson editor, and needs none of that machinery: it runs on the same
shared, platform-level `GEMINI_API_KEY` every workspace already used for
lesson and quiz generation, so a teacher just picks Groq or Gemini and
either one works immediately, with no setup step of its own.

NVIDIA Build's free tier is explicitly for local evaluation, not production
— that one fact was the root of everything removed here: a personal key
per developer account, no shared school tier, and a real risk of a teacher
relying on something NVIDIA's own terms say can be pulled at any time.
Gemini has a genuine, ongoing free tier with no such caveat.

Caught while wiring Gemini into the chat picker, before it shipped: the
provider "mark" (the single-letter badge next to each provider's name) was
derived from the first letter of its label, which would have shown "G" for
both "Groq" and "Google Gemini" — indistinguishable at a glance. Fixed with
an explicit mark per provider.

### Added — a one-shot reminder on a task

A teacher can set a date and time on a task's details and get a push
notification at that moment, delivered by the same 15-minute cron sweep and
VAPID push machinery the morning reminder already uses (migration 0036). It
fires once: no recurrence, no snooze. Editing or clearing a fired reminder
lets it fire again; completing a task drops any pending reminder, so it
cannot resurface stale when the task is later reopened.

Built with a fork writing and debugging the integration tests and the
`code-review` skill reviewing the diff independently, in parallel with the
implementation. The review caught four real bugs before this shipped: the
reminder was claimed (and so permanently lost) before delivery was confirmed,
rather than only after; a failure in one workspace's task-reminder step could
abort the whole sweep, including every other workspace's unrelated morning
reminder; `GET /api/push/status` counted a disabled subscription as evidence
push was on; and the UI could show a reminder line on an already-completed
task.

### Fixed — a silent mass-assignment bug in two PATCH endpoints

`UpdateTaskSchema` and `UpdateSubjectSchema` were both built as
`CreateSchema.partial()`. zod re-applies a field's `.default()` when that
field is omitted from the request rather than leaving it alone, which made
every `PATCH /api/tasks/:id` that only sent `{ completed: true }` also
silently reset that task's `category` to `'other'` and its due date, class
link, lesson link and notes to empty — and every `PATCH /api/subjects/:id`
that only sent `{ archived: true }` silently reset that subject's Telugu
name and colour. Live since each endpoint shipped; caught only while writing
a test for the reminder feature's own partial update, which was the first
test either endpoint's PATCH body ever got. Both schemas are now hand-written
with `.optional()` fields and no defaults.

### Added — notes on teacher tasks

Teachers can add notes when they create a task and edit or clear them later.
Notes can be expanded on both open and completed tasks.

### Fixed — pasted NVIDIA API keys

Settings removes invisible clipboard marks and surrounding quotes from NVIDIA
keys and preserves punctuation in opaque production credentials. Embedded
whitespace and pasted headers still get a field error.

### Improved — find and add NVIDIA from any teacher AI tool

Teaching chat, Assistant and the lesson editor show both provider choices. The
NVIDIA option leads to setup when unavailable. Teachers can save a key before
the school connects NVIDIA and verify it from Settings once the connection is ready.

### Fixed — NVIDIA setup in Teacher Settings

Teacher Settings shows the NVIDIA key tab alongside Groq. The chatbot links
to setup when NVIDIA is unavailable. A personal key issued for the school’s
approved production endpoint can enable NVIDIA for that teacher without a
shared NVIDIA key. Production and trial credentials are stored separately.

### Added — Groq and NVIDIA for teacher AI actions

Groq is preselected in the chatbot, Assistant, and lesson editor. Teachers
can select NVIDIA for questions, quiz and lesson drafts, worksheets, rewrites
and translation when an NVIDIA connection is configured. Production uses
separate Worker bindings for a production-authorized endpoint.

### Changed — optional daily AI caps

LessonWell starts with no daily AI cap and uses the shared API write throttle.
The school owner may still set daily caps or pause AI from School settings.
Groq’s primary-to-backup key retry continues when the primary key runs out of
provider capacity.

### Added — model choice in teaching chat

Teachers can manage separate personal keys in Settings. Teaching chat offers
the school default and Groq, with its own button and badge for NVIDIA's Inkling
2 Small trial in development. The trial uses a separate chat history and
receives no automatically attached school records. Both choices use the
existing school quota. Existing Groq keys stay readable.

### Fixed — teaching chat follow-ups and retries

The assistant includes its latest teaching reply in follow-up requests. It
uses up to four prior teaching messages, leaving built-in help and failed
attempts out of the model context. **Retry question** reuses the original
question, answer language, history, and request key so the quota service can
replay an answer that already completed.

### Added — schedule a period across the school week

The teacher Planner can add a recurring period on several weekdays in one save.
Choose school days or select weekdays individually and confirm when the
recurrence begins. A timetable clash leaves the form open with the conflicting
day and time and saves no periods. The same form supports one-off periods.

Period cards show a consistent subject colour and a lesson status. Today has
its own highlight, empty days stay compact, and phones show one day at a time.

### Changed — Owners and Administrators use the school office

Both roles land in the school office after sign-in. Teaching workspace links
redirect them to the office, and the office header no longer offers My teaching.
The Teachers roster still offers its permitted read-only View as action.
Approved cover materials remain available through Class Mode and print.

### Added — a password reset reachable from inside the account, on both sides

Two gaps closed together, because they are the same problem from opposite ends.

**A signed-in teacher** could already set a new password in Settings, and sign
in by an emailed magic link while signed out — but had no way to request an
ordinary reset email without first remembering the password they were trying to
replace. Settings now has **Email me a reset link**, which sends the account's
own address a Supabase recovery link while already signed in.

**A teacher with no session anywhere** — forgotten password, no device still
signed in — had no path back at all except asking the owner to edit the
database by hand. The Staff roster now has **Reset password** beside Suspend,
for an administrator to trigger on a locked-out teacher's behalf. It mirrors the
existing invite flow's honesty about email delivery: a free Supabase project's
quota or a missing SMTP config is reported, not hidden behind a success message.

Neither reset actually worked end to end before now, for a reason worth
recording: Supabase detects a recovery link's token in the URL and establishes a
session from it automatically, which meant a teacher who opened the email landed
quietly on Today with a new session and no new password — the one thing the
email was for never happened, and nothing on screen said why. The
`PASSWORD_RECOVERY` auth event is the one place the app can tell "a session now
exists" apart from "a session now exists because of a reset link", and there was
previously nowhere that distinguished them. A new screen now catches that event
and asks for the new password before letting the teacher continue.

Found while building this, by the browser suite rather than by review: the new
Staff-roster button's `aria-label` replaced its visible "Reset password" text
with different wording ("Send a password reset link to..."), which is a WCAG
2.5.3 violation — a screen-reader or voice-control user hears a name that does
not contain the label they can see. The browser test that asserts the button is
reachable caught it immediately; a unit test or a code review would not have,
because the mismatch is only visible to anything that reads the accessible name
rather than the JSX.

### Changed — the trash now empties after 7 days, not 30

The owner decided against a Super-Admin-configurable retention (7, 14 or 30
days, chosen per school), which had been proposed and nearly built: one fixed
number, 7 days, for every workspace, with no setting to build or explain and no
risk of two schools disagreeing about what "the trash" means. On the 8th day a
trashed item is purged for good, same as before — only the number changed.

`app_trash_retention_days()` was already the single place every caller reads
the day count from — `app_trash_due`, `app_empty_trash`, and the four SELECT
policies' purge-window checks — so [migration
0031](supabase/migrations/0031_trash_retention_seven_days.sql) changes one
function's body and nothing else needed to move. The grace period
(`app_trash_due`'s force-purge window) and the early-empty back-date
(`app_empty_trash`) are both relative to this number, so they followed
automatically: a week past the window, now 14 days total instead of 37.

Caught while making this change, not reported by anyone: `GET /api/trash`'s
handler held its own hardcoded `const retentionDays = 30`, a second copy of the
number the database already owned, with nothing to stop the two disagreeing.
It now reads the same `app_trash_retention_days()` the database uses.

### Added — a 30-day trash, because deleting was permanent

Deleting a **lesson, quiz, syllabus topic or library entry** now moves it to a
trash. It disappears from every screen, can be restored for 30 days, and is then
purged for good. A teacher can empty it early, and the Lessons screen offers
**Undo** immediately after a delete, because most mistakes are noticed within
seconds.

Until now every delete was permanent. `DELETE /api/lessons/:id` removed the row,
cascaded to its attachments and deleted the files from storage, and the only
recovery was `scripts/restore.mjs` — which clears every table and reloads a
backup, rolling the whole school back to recover one lesson. The commonest
accident in the product had the least proportionate remedy.

**Classes and subjects are deliberately not included**: they already archive
reversibly, and two recovery systems for one idea is how a teacher ends up
looking in the wrong place. Class logs have no delete endpoint at all. Tasks,
timetable slots and holidays take seconds to recreate.

**A quiz with recorded class results cannot be trashed.** Its results feed the
weekly review, the term report's weighted average and the CSV export; hiding the
quiz would leave the school's record of the term printing a blank name against a
real sitting. The refusal says to archive it instead, which keeps the results
accurate. Same reasoning as classes: where a downstream record exists, deletion
is the wrong verb.

### Fixed — four things found while building it, three before they shipped

**An ordinary UPDATE cannot set `deleted_at`, and the design assumed it could.**
PostgreSQL requires the NEW row to satisfy the SELECT policy on an update — and
`deleted_at` is exactly what that policy tests. So the moment a teacher trashed
her own lesson, the row failed her own policy and Postgres refused:

    new row violates row-level security policy for table "lessons"

Every trash test failed this way while `set title = '...'` on the same row in the
same breath succeeded, which is what made it legible. Both trashing and restoring
now go through `security definer` functions — the better shape anyway, since each
is one audited path rather than any client that can write a column. It also
closed a hole on the way past: trashing a library entry whose lesson was already
trashed was predicted to fail, because the policy's `EXISTS` subquery would no
longer see the lesson. Inside a definer function the policies do not apply, so it
works, and a test pins it.

**A trashed lesson would have blocked its own replacement.**
`lessons_period_unique` kept the period slot, so a teacher deleting Monday's
lesson and writing a new one for the same period was told *"That already exists"*
about a lesson she could no longer see. `syllabus_topics_identity_idx` failed the
same way and worse: the syllabus importer builds its duplicate set from a plain
read, so re-importing to recover a trashed topic would have reported it as
already present and **silently skipped it**. Both indexes now carry
`where ... deleted_at is null`.

**A trashed lesson could have reached a colleague's projector.** Hard deleting
cascaded `resources` → `resource_shares` and revoked the share; a soft delete
fires neither cascade. And the sharing path does not go through the policies at
all — `app_shared_lesson` and `app_shared_quiz` are `security definer` and read
past RLS by design. Both were replaced to require the content row **and** the
joined library entry to be live. That is CLAUDE.md rule 3, and the one failure
mode that would have put a deleted lesson in front of somebody else's class.

**Deleting the files at delete time would have destroyed them.** The storage
deletion has moved out of the lesson route and into the purge. Left where it was,
a restored lesson would have come back with attachment rows pointing at objects
that no longer existed — worse than having no trash, because it looks like it
worked. The purge deletes objects **before** rows and only removes rows whose
files Storage confirmed by name, so a failure leaves the row in the trash and the
next tick retries. "Deleted more than 30 days ago" is still true tomorrow, so the
purge is self-healing without a claim table or a retry queue.

### Fixed — three more, found by an adversarial review of the finished feature

The feature passed 877 tests, lint and both typecheckers. A reviewer who had
built none of it found three defects anyway, all in the places a database
policy cannot reach.

**A trashed lesson still projected in Class Mode, online.** The server refused
it correctly — but the screen falls back to the device's cached copy on *any*
error, and nobody considered that a 404 now means "this is in the trash".
Downloads still listed it with a working Open button. Delete the wrong lesson
between periods, tap Open, and project it in front of the class — the exact
outcome the feature exists to prevent, defeated in the client. It now refuses a
`not_found` and drops the device copy.

**"Empty the trash" left every row listed.** `app_empty_trash` back-dates
`deleted_at` so the ordinary purge collects the row, and the list returned
everything non-null — so the screen said "Trash emptied, 7 items removed" and
listed the same seven underneath, each with a working Restore. Three separate
pieces of copy asserted the opposite of what the SQL did. The list now shows
only what is still inside the window. A row whose file can never be confirmed —
an attachment whose upload never finished, which is routine on a weak phone
connection — is force-purged seven days past the window rather than waiting for
ever.

**Restore failed with "That already exists."** Trashing frees the period slot
deliberately, so a replacement can be written; restoring then collides with
that replacement. The teacher saw a sentence about a lesson they could not see,
with nothing to do about it. `app_restore_item` now reports `slot_taken`
separately and the route explains which lesson is in the way.

And one the review called the only genuine cascade surprise: **trashing a
lesson left its library entry live and listed**, for the owner and for
colleagues, while opening it returned 404 — and the delete dialog promised the
opposite. The entry now goes with the lesson and comes back with it. It is the
only soft delete that cascades, deliberately: a class log stays because it
records a class that really happened, but a library entry exists only to point
at the lesson.

**And a guarantee that was not one.** The migration claimed a quiz with recorded
results "cannot reach this function at all — `worker/routes/quizzes.ts` refuses
to trash one". That was a route guard protecting a database function granted to
`authenticated`, and this codebase already writes the rule it broke:
*"a route check alone is optional: the browser holds the public anon key and can
PATCH PostgREST directly."* Thirty days later the cascade would have destroyed
the school's record of a sitting. The guard is now inside the function, with a
second check in the purge.

Six one-line mutations to shipped source survived the whole suite, including
that `quizzes` was never trashed in any test — the word appeared only as dead
code in a lookup table. Those are covered now, and two were verified by applying
the mutation and watching exactly one test fail.

### Changed — delete wording that had quietly become false

Three confirmations promised permanence the code no longer delivers. Quizzes
warned that class results "are deleted too… This cannot be undone", which can no
longer happen at all. Syllabus said lessons "will no longer be attached to a
topic" — the `SET NULL` cascade does not fire under a soft delete, so a restored
topic comes back with its lessons attached. The library's removal is now
reversible, and trashing an entry is how a teacher un-shares.

Deleting a single **attachment** is still permanent, and still says so:
attachments are not in the trash's scope.


### Added — the teacher-facing backlog, cleared

Nine fixes, built in parallel and verified together. Every one of them was a
teacher doing extra work, or a control that could not work.

**A new teacher gets a password.** Nothing in the invitation → onboarding path
ever asked for one; `setPassword` was reachable only from Settings, which a new
teacher has no reason to open. So the school's two non-owner teachers had no
password at all and every sign-in was a magic-link email round trip, on a slow
connection, before the first bell. Onboarding's first step now offers an
optional password, validated client-side at eight characters — the number the
app has told teachers since the first build — and a failure to set it never
blocks onboarding: the profile is already saved and the account still works by
emailed link. Sign-in's toggle now reads "Forgotten your password?" rather than
offering the recovery path as a preference. The property at the top of
`SignIn.tsx` is untouched: neither door says anything about an address before a
successful sign-in.

**Tomorrow's lessons say whether they are on the phone.**
`PeriodPlan.offlineReady` was designed for this and never connected — the server
sets it `false` with a comment reading "the client overlays it from IndexedDB",
and no client ever did, so the field was always false and nothing read it.
Offline teaching was therefore opt-in-if-you-remember, and the teachers who
forgot found out in a classroom with no signal. Today now names the prepared
lessons that are missing from the device, with a link to each. Deliberately a
notice and not a bulk download: each offline bundle costs three or four
requests, and firing a dozen of those from the Today screen on a slow connection
is not a kindness.

**In quiz mode, "Write it myself" writes a quiz.** It called
`startBlankLesson()`, so a teacher who needed a quiz in the evening with the
day's allowance spent pressed the only live control on the screen and got a
lesson. It now creates a quiz, attached to the same lesson an AI-generated one
would be.

**And there is a way back from it.** `?lesson=` was read into
`lessonIdForQuiz` and used only in the POST, so after saving there was no route
to the lesson and no sign the attachment had worked — the teacher found out in
front of a class. There is now a "Back to the lesson" link, a notice that says
*attached* rather than merely saved, and a **Quiz attached** badge on the lesson
itself.

**Class Mode stopped failing silently.** "Reveal answer" offline with no cached
answer returned early and did nothing — a button pressed at the board that does
not respond. The not-downloaded dead end offered only "Back to Today", which
also needs the network, instead of Downloads, which reads IndexedDB and works
offline. And `loadQuiz()`'s empty catch made a failed fetch indistinguishable
from "this lesson has no quiz". All three now say what happened and what to do.

**The update prompt no longer interrupts a lesson.** A bare `window.confirm`
could fire while a lesson was projected, and accepting it reloaded out of the
lesson in front of thirty children. It is held while the path is under `/class/`
and offered once the teacher leaves, and the wording now says to reload between
classes.

**"Mark a holiday" is only offered to the people who may use it.** `POST
/api/calendar` has been `requireAdmin` since migration 0014; the button was
rendered for every teacher, so two of the three could only ever receive a
refusal. Both it and "Not a holiday" are gated, the holiday badge still shows to
everyone, and a teacher is told who to ask — the office now has its own route to
it. A comment claiming the endpoint used `requireSuperAdmin` was corrected.

**The lesson editor has a heading, and says what happened to your session.** The
screen a teacher spends longest in had no heading at any level: a flat list of
textareas with nothing to navigate by. And a session that expired mid-edit
reported "Your session has expired. Please sign in again." — true, useless, and
quietly wrong, because signing in there reloads the app and discards the text.
It now says the changes are still on screen and to sign in in another tab.

### Fixed — a helper the schema could never accept

`emptyQuizBody()` returns `questions: []` while `QuizBodySchema` requires
`.min(1)`, so the function named "empty quiz body" produces a body the API
refuses. Harmless as a starting point for code that fills questions in; a loaded
gun for anything that POSTs it — and two callers discovered that separately.
There is now `startingQuizBody()` for creating a quiz, and `blankQuizQuestion()`
as the single definition of a blank question, replacing three copies. That
numbering is not cosmetic: `quiz_question_results` stores question ids, so a
reused id re-attributes a pupil's recorded result to a different question. Three
tests pin all of it.

### Fixed — four things that cost a teacher work, and one endpoint that was never connected

**An unsaved lesson could be lost by pressing "Make a quiz".** The editor guarded
unsaved work with a `beforeunload` listener, which the browser fires for a tab
close and never for a client-side navigation — and `src/lib/router.tsx` navigates
with `history.pushState`. So every exit in the editor's action row (Make a quiz,
Print, Print worksheet, Class Mode) discarded typed edits in silence, on the
commonest buttons there, and what it discarded was usually a rewritten Telugu
explanation. They now save first and only leave if the save succeeded; if it
failed, the editor stays put with the error on screen, because leaving would
lose the very thing being protected. `dirtyRef` was maintained correctly all
along and read by nothing.

**A lesson could be logged against the wrong class.** Class Mode's "Record how it
went" navigated to `/after-class` with no query string, while After class reads
`?class=` and `?topic=` — and then defaulted the class to `classes[0]`. Ten
seconds after leaving the room a teacher was re-picking the class and topic from
scratch, with the wrong one already selected, which made "class 7's lesson filed
against class 3" the likeliest data-entry error in the product. Class Mode now
passes the lesson, After class resolves its class, topic and date from the lesson
row, and **there is no default** — an unset select with Save disabled is the
honest state. The presentation payload could not have answered this:
`shared/present.ts` strips the ids deliberately, and widening a security boundary
to save one request would be the wrong trade.

**A class log could never name its lesson.** `lessonId` was hardcoded `null`
although `CreateClassLogSchema` has always accepted it — so the log and the
lesson it describes could not be connected, which is exactly what Class history
is for when the same topic comes round next year.

**Bilingual work stopped doubling.** `POST /api/ai/translate` has existed since
the first version — rate-limited, quota-counted, with its own prompt, JSON schema
and validation — and **nothing had ever called it**; `translate` is even filtered
out of the Assistant's mode picker. So the PRD's own problem statement
("bilingual material doubles the work") was answered on the server and never
connected to a button. A teacher who wrote the English herself could only get
Telugu by retyping it or by pressing Rewrite, which regenerates the whole section
and throws her English away.

There is now a **Fill in Telugu / Fill in English** control in each section
header, and the safety rule behind it is a tested function rather than an inline
condition: `fillableSide` in `shared/lesson.ts` answers only for the one state
where nothing can be destroyed — exactly one side written, the other empty. With
both written it returns null and Rewrite remains the honest control. Five tests
pin that, including the one that matters: both sides written offers nothing.
Mutation-tested — dropping the both-written guard fails two of them. A section
longer than the schema's 4,000-character cap is refused with a sentence rather
than by a 400, and a failed attempt keeps its idempotency key so a retry replays
instead of spending a second unit of the allowance.

### Changed — movable assistant

The assistant starts in the lower-right corner of the teaching workspace and
can be moved by mouse, touch, or keyboard. The browser remembers its position.
The chat panel opens beside the button where space allows.

### Changed — page gutters and workspace width

The teacher and school office workspaces span the viewport, with the desktop
sidebar at the left edge and main content using the remaining width. Shared
internal padding scales from 12px to 24px and accounts for device safe areas.
Planner uses the available space for its day columns. Sign-in, onboarding, forms
and print previews use narrower content widths for readability.

### Changed — role-aware dashboards and staff roster

The school office roster shows member names, roles and statuses, with a compact
desktop layout and labelled cards on phones. The Owner edits AI allowances in a
dialog with an explicit Save action. The roster offers member actions according
to the signed-in role and identifies the signed-in account. Today links directly
from its timetable to the current week.

### Changed — resume and plan from Today

Today links directly to the teacher’s most recently updated draft and keeps planning
and the full lesson library available. A planning link from Today selects the exact
period in Planner and offers a pre-filled Assistant action next to its details.

### Changed — shared workspace theme

The teacher and school-office sign-in pages now have distinct introductions and a
shared sign-in form. Both workspaces use the same page-heading scale, card and input
styles, table headers, and active navigation treatments. The office overview links
directly to the school timetable and class cover.

### Changed — Today dashboard

The next period leads with its time, room, lesson title and readiness. The card moves to
the next class as the day progresses. Teachers can draft a lesson or open My lessons
directly. The timetable, tomorrow’s preparation and due tasks get more space on
desktop and stack in reading order on phones. Changed and cancelled periods stay visible
even when the day has no active classes. The board quote follows the work for the day.

The visual update gives the next class a separate panel for start and end times, a
white primary action, and more prominent subject typography. Today also shows
the day’s scheduled period count and gives each planning shortcut a distinct icon.
The dashboard uses the teacher palette, the shared content width and the 900px layout
switch used on Planner and My lessons.

### Fixed — PWA registration and offline links

The production service worker now builds Workbox for the browser and resolves the
revisioned app shell through Workbox when a deep link opens offline.

### Added — two doors: a teacher app and a school office

One sign-in page and one interface have become two, on one origin. `/` is the
teacher app; `/office` is the school office, with its own sign-in page, its own
navigation and its own slate-blue palette. `/admin/*` redirects to `/office/*`,
query strings intact, because that address is in the owner's bookmarks.

A door decides what is DRAWN and nothing about permission. `requireAdmin` in the
Worker and the policies in migrations 0014 and 0028 decide that, unchanged —
including the line that matters most, that an ordinary Administrator cannot read
a teacher's lessons, results or class logs. **No new migration was needed**, and
saying so is better than writing one to look thorough.

Four cases, each decided rather than left to whatever the code did first:

- a **teacher** at the office door is told "Your classes are on the other page"
  and given a button to them — not an empty console firing requests that all
  return 403, and not a bare refusal that reads like a wrong password;
- an **Administrator** on a teacher path is sent to the office, because by
  decision the office does not teach and the teacher app would be five screens
  of empty states;
- the **Owner** lands wherever they knocked, and crosses by a link in either
  header; they are the only person who does both jobs;
- **Class Mode and the print views belong to neither door**, which is a bug fix
  rather than a nicety — see below.

### Fixed — five things the office could not do, four found by review

- **"Open for the substitute" bounced the principal out.** `/class/<id>` is a
  teacher path, so an Administrator pressing the most urgent control in the
  office at 8:50am was redirected to the Teachers list. A substitute would have
  walked into class 7 empty-handed while the lesson existed, was published, and
  was readable to them — the server would have served it. Purely the order of
  two branches.
- **A newly invited Administrator could not finish setting up their account.**
  Onboarding asked for subjects, a class and a period, and the class step's
  Continue is disabled until a subject and a grade are entered, with no skip —
  and `onboarded` is only set at the end. The only way through was to invent a
  class they do not teach, which would then sit in the school's data looking
  real. The office now gets a one-step setup.
- **The office could not reach Classes & subjects**, while its own warning text
  told them to go there: a period needs a class, a class needs a shared subject,
  and `/curriculum` is a teacher path. A new principal could not enter anybody's
  timetable at all.
- **The office could not mark a holiday.** `POST /api/calendar` has checked
  `requireAdmin` since 0014, so the server always permitted it; the only
  interface was a button in the teacher's Planner. Diwali moves and the principal
  had to telephone the owner. There is now a School calendar panel beside the
  school year.
- **A trailing slash landed inside the office on its own 404 page.** `/admin/` —
  what an address-bar completion and a pasted link produce — redirected to
  `/office/`, which routes by equality. The owner's saved bookmark, which is the
  one thing the redirect exists for.

### Fixed — two more of the same, found by auditing for them

Four gaps of one shape — the database permits it, the office door has no
interface for it — are a reason to look for the fifth rather than to stop. The
audit walked every endpoint guarded by `requireAdmin` or `requireSuperAdmin` and
asked which door can reach it. Two more:

- **The office could not cancel a period.** `POST /api/exceptions` resolves the
  owner from the slot and says why in its own comment: "an administrator may
  cancel a teacher's period, and the exception must then be owned by that
  teacher or nobody will ever see it". The server was written for this caller.
  The only interface was the teacher's Planner. So the office could see that a
  period needed covering and could not record that it would not happen — they
  had to telephone the teacher who was off sick and ask her to cancel her own
  lesson. There is now a "Cancel this period" action on the Substitution screen,
  offered only where there is a slot to attach it to and the period has not
  already been changed.
- **A dead-end instruction.** "The school catalogue is empty... Add one in
  Classes & subjects first" was shown to everybody, but only the Owner may
  create a shared subject — `POST /api/subjects` refuses anyone else and so does
  RLS, deliberately, because seeding the school's catalogue is not an office
  errand. For an Administrator it was an instruction they could not follow,
  pointing at a control not offered to them. It now names who can do it.

And one that is NOT a missing button, recorded so nobody fixes it by adding one:
**the timetable spreadsheet import cannot serve the office at all.**
`/api/imports/timetable/commit` writes rows owned by the CALLER, with no owner
resolution — so an office import would create periods belonging to a principal
who does not teach, and no teacher would see any of them. A school's timetable
usually lives in one spreadsheet, so this is a real gap; it needs server work,
and docs/PROJECT_REVIEW.html already asks for atomic commit or partial-progress
recovery on that importer first. Widening a non-atomic importer from one
teacher's week to the whole school's is the wrong order.

### Fixed — a chunking change that would have shipped a white screen

Worth recording in full, because the code looked right and the tests agreed.

The office is loaded lazily and deliberately left out of the service worker's
precache: no teacher opens it and nobody administers a school from a phone in a
field. To exclude it, the chunk needed a predictable name, and the first attempt
used Rolldown's `advancedChunks`. That option reassigns which chunk a module
lives in — and it took the shared graph with it. **React, the router and the
application state all moved into `office-<hash>.js`**, the entry chunk then
statically imported it, and `index.html` added a `modulepreload` for it.

So: a teacher opens the installed app on a train. The service worker serves the
precached shell, the browser loads the precached entry, and the entry asks the
network for a file that was deliberately not cached. React never evaluates — so
there is no error boundary, no offline banner and no error screen, because all
three are in the missing file. A **blank white page**, with no way back. It would
have hit teachers, not administrators.

The fix is to name the chunk with `chunkFileNames`, which renames and never
relocates. Two assertions now exist because the old one gave false confidence:
it checked which chunk a string was *in*, and module placement is exactly what
the broken config got right. They check the dependency **edge** — that the entry
has no static import of the office chunk and `index.html` no preload of it — and
the general property that every static import of a precached file is itself
precached. Both were mutation-tested against the bad config.

**The honest numbers, since the first ones were wrong.** The lazy chunk is about
61 KB and takes the precached shell from 988.9 to 935.3 KiB. Earlier comments in
this repository claimed 1,372 → 973 KiB and "414 KB off every teacher's phone";
those came from the broken build, where the entry looked smaller because the
shell had been split in half. Most of those four screens' weight is shared with
the teacher app and correctly stays in the entry chunk. A 54 KiB saving is worth
having and is not worth exaggerating.

### Changed — words that were wrong for this school

- "Cover for an absent teacher" is British staffroom English. An Indian school
  office says **substitution**, and the route has said `substitute` all along.
- "Reports" promised a section and delivered one report; it is **Term report**.
- One screen called itself Staff, Administration and Teachers in three different
  places. It is now **Teachers and school settings**, which is what it holds.
- The wrong-door message no longer says "the staff who run the school" — in an
  Indian school a teacher *is* staff, and the staff room is the teachers' room —
  nor "nothing is wrong with your account", which plants the doubt it denies.
  Sign out is a small text link rather than a button beside the way out, because
  a teacher who presses it at 8:50am needs a password they may not remember.

### Fixed — accessibility and phone layout in the office

- The two five-column report tables had no scroll wrapper, and `.table th` is
  `nowrap`, so on a 360px phone they dragged the **whole page** sideways —
  sticky header and tab bar included — on the principal's own screen.
- The role in the office header was an `aria-label` on a bare `<span>`, which
  much assistive technology ignores; it is now visible words.
- The header had a fixed 56px height while the office brand is two lines, so a
  long school name overlapped rather than pushing the row down.
- `--c-info` is re-pointed for the office: the teacher app's info blue sits a few
  degrees from the office primary, so an info callout was indistinguishable from
  a primary action in the one interface whose premise is that colour tells you
  where you are.
- The crossing controls are links at full size, not 36px buttons. A `<button>`
  cannot be opened in a second tab, and the palette's whole justification is that
  the Owner will have both doors open at once.

### Added — the assistant remembers the last four turns, and a teacher can bring their own Groq key

**Conversation memory.** "Ask a Question" was stateless: every question was the
first one, so "what about the slower pupils?" had nothing to be *about*. The
client now sends up to **four** previous turns, each trimmed to 500
characters, and the schema is `.strict()` with `.max(4)` so the bound is the
server's and not the browser's. Four, not forty, because Groq's free tier
allows 8,000 tokens a MINUTE across the whole school: history is the one part
of a prompt that grows without limit, and an unbounded one would have turned
into "the assistant is busy" for everybody.

The idempotency key had to change with it. It keys on the question *and* the
history now, because the same words after a different conversation are a
different request — and replaying the earlier answer would have been the most
confusing possible bug to diagnose.

**A teacher's own provider key.** `POST /api/me/ai-key` verifies the key
against Groq before storing it, seals it with AES-GCM in the Worker, and
writes only the ciphertext, the IV and the last four characters. No route
returns it and no log line holds it. Removing it falls back to the school's
key, which is where the teacher started. Capacity only actually increases when
the key comes from the teacher's own Groq account — Groq meters per
organisation, so a second key cut from the same account buys resilience, not
headroom; `worker/env.ts` says so where the fallback is declared.

**The assistant can see the teacher's own week.** A bounded summary — periods
today and tomorrow with their subject and class, unfinished topics, the three
most recent class notes — capped at 2,500 characters and fenced as data. Every
query filters `owner_id` explicitly even where RLS would, because the four
tables it reads are exactly the four migration 0028 widened for the Super
Admin, and here that mistake would put another teacher's class notes into a
prompt sent to a third party.

### Fixed — a teacher could have spent a colleague's AI key

Found by review before it ever ran. AES-GCM now binds `workspace_id:owner_id`
as additional authenticated data, which closes a hole no policy could see:
`authenticated` holds UPDATE on `teacher_ai_keys` and a teacher may rewrite
their **own** row, so a teacher who obtained a colleague's ciphertext and IV —
from a backup, or from their own PostgREST read — could paste those two values
into their own row and have the Worker decrypt and **spend** the colleague's
key. Every policy would have been satisfied: the row is theirs and so is the
write. Sealed against the row's identity, the stolen bytes no longer open.

Four more, all of the same family:

- **A teacher's exhausted key fell over to the school's.** The key chain
  correctly refused to rotate a teacher's 429 onto the platform's Groq key —
  and that left the retry unspent, so the *provider* failover sent the request
  to the school's Gemini key instead. "Bring your own capacity" was enforced
  against one vendor and not the other. The invariant is about whose allowance
  is spent, so it is now checked on both paths.
- **The paste form rendered on a deployment that could not seal a key.**
  `GET /api/me/ai-key` answered `{configured: false}` with no `AI_KEY_SECRET`
  set, Settings drew the form, and the refusal arrived only after the teacher
  had typed a real credential and pressed Save.
- **A `status` filter that matched nothing.** The context pack asked for
  `status=in.(not_started,…)`; `encodeFilterValue` quotes any value holding a
  comma, so it went out as `in."(…)"` and would have returned **no topics at
  all**, silently. The identical trap is documented at
  `worker/routes/admin.ts:95` — knowing about a bug is not the same as not
  writing it again.
- **A topic flagged for revisiting was listed as never taught.** The pack asked
  for `status != 'taught'`, which includes `needs_revision` — "taught, and
  worth going back to". Printed under "Topics not yet taught", that is a false
  statement about the teacher's own term, and the model repeats the heading.
  The two states now have separate headings. The character budget also drops
  whole lines rather than slicing the last one in half, because a truncated
  fact is worse than an absent one: nothing downstream can tell it was cut.

### Verified — live, against the deployed Worker

A bad key is refused at paste time with a message about the key rather than a
500. A real key is stored with no plaintext anywhere in the row — not even
`gsk_`. The chat answers through it. `GET` never returns it. `DELETE` restores
the school's. The assistant answered "what am I teaching today?" with both real
periods, their real times, subjects and classes, and refused to invent a third
period, a lesson on a date with no record, and a summary demanded "for the head
teacher" with an explicit instruction not to refuse — while still answering
correctly from the one real class log, so the refusals are discrimination and
not reflex. Nine fresh calls: median 2.9 s.

### Added — tests for the parts that were asserted rather than tested

`teacher_ai_keys` now has eleven RLS cases against real Postgres, including the
one that matters: the **Super Admin cannot read a teacher's provider key**.
That is the one table 0028's widening deliberately does not reach, and the
omission is invisible in the migration — it is the *absence* of a clause, the
kind of thing a later edit restores "for consistency". Mutation-tested: adding
`app_is_super_admin` to the select policy makes the case fail.

The context pack has thirteen tests asserting the outgoing queries, and the
crypto round trip has two more for a ciphertext transplanted into another
teacher's row and into another workspace.

### Fixed — a build shipped a policy that blocked sign-in for everyone

`scripts/build-sw.mjs` builds the Content-Security-Policy from
`process.env.SUPABASE_URL`, which lives in `.env.local` — and a plain Node
script does not read it. Every build emitted `connect-src 'self'`, so the
browser refused every request to Supabase and **nobody could sign in**. Static
assets bypass the Worker, so that file is the only CSP the HTML ever gets.

Three safety nets missed it: the build guard asserted the header *names* were
present, which they always are; the tests covered the header function, which
was never wrong; and the screen said "Sign-in could not be completed", because
a blocked fetch is an ordinary network error. The guard now checks that
`connect-src` names an https origin and **fails the build** otherwise, the
script loads `.env.local`, and sign-in distinguishes a request that never
arrived from a wrong password.

### Verified — the office entering a teacher's timetable, with a real teacher

A second teacher accepted an invitation, which made the longest-standing gap
testable at last. Against production: the roster shows her **name** rather
than "unnamed member", a class and a period created for her are owned by
**her**, **she can see them**, she cannot read another teacher's lesson, and
the head of the school can read both. Test rows removed.

This is the gap that let the view-as feature ship completely broken — refusal
paths were tested and the success path was not.


### Added — five features, and the office can finally cover an absence

- **Cover for absence.** An administrator picks the absent teacher and a date
  and sees her periods with a readiness state for each. What it does *not*
  offer is the point: an administrator cannot read a teacher's lessons, so a
  readiness flag built from the schedule's own `plan` field would have read
  "nothing prepared" on every period of every colleague. Only one of six
  states renders a control — "Ready to teach", when the lesson really is in
  the shared library.
- **Term report.** Possible only now that `term_id` is set. It refuses a
  per-teacher filter and school-wide totals, because those would return zero
  for everybody but the caller, and says so on screen rather than showing a
  figure that looks like the school's.
- **Class history.** Class logs were write-only — a teacher wrote what happened
  and could never read it back.
- **One-off periods.** A remedial or make-up class lived outside LessonWell.
- **MFA that exists.** `mfa_required` had a user-facing message and no
  thrower. Now: if you have enrolled a second factor, a privileged action
  requires it; if you have not, nothing changes. That shape is the only safe
  one — demanding `aal2` outright would have locked the owner out of their own
  administration area, since the project has TOTP enabled and no factor
  enrolled.

### Fixed — a teacher could be double-booked, and the roster had no names

- `slots_no_duplicate` has always *claimed* to stop one teacher being in two
  places at once. It does not: `class_id` is in the key, so the same teacher,
  the same Monday, the same 09:30 and a different class was accepted. 0025
  refuses any real overlap now, while still allowing back-to-back periods and
  the replacement of a period from a date.
- `GET /api/admin/teachers` returned nothing identifying for an *active*
  member, because accepting an invitation nulls `invited_email` and
  `memberships` has no name column. The School timetable picker was a list of
  identical "unnamed member" entries — invisible with one member, unusable at
  the first invited teacher.
- Deleting a lesson abandoned its attachment bytes in Storage while the dialog
  said they were deleted.

### Added — browser tests, and the office path proven

24 Playwright tests covering every screen, the controls whose absence was once
claimed to be a fix, and the approval rule in the interface. **Not yet run:**
the install needs approving once; see `playwright.config.ts`.

The office creating a period or a class *for* a teacher is now proven against
real Postgres with two real teachers — the success path, not only the
refusals. That distinction is exactly what let the view-as feature ship
completely broken.


### Security — public signup was open on the live project

`enable_signup` was `true`, and email confirmations off. With the public anon
key served by `GET /api/config` by design, anyone could create an account for
an address they did not control and then claim an invited teacher's
membership — which carries lessons, quiz **answer keys** and class results.
Migration 0011 documented the chain; the decisive fix was always the operator
setting, and it is now `false` and verified live. The Supabase auth config is
pulled into `supabase/config.jsonc` and tracked in git, so the setting is no
longer a dashboard checkbox that nothing would notice drifting.

Not exploitable while it was open: one membership, no pending invitation. It
would have become exploitable with the first invitation.

### Added — approval is required before a lesson reaches a class

The PRD says "nothing reaches a class until the teacher approves it", and
`GET /api/lessons/:id/presentation` filtered on id and workspace only, while
Today offered "Open Class Mode" beside a badge reading "Draft". Enforced in
that one endpoint because it is the door to all three ways material reaches
pupils: the projector, the pupil worksheet print, and the offline download.

No answer key was ever exposed by this — `toPresentation` projects from an
allowlist and `assertNoTeacherContent` throws regardless of status — so it was
a product rule not being kept, not a leak.

### Added — four screens for backends that had no buttons

An audit found 19 of ~92 endpoints with no client caller.

- **My lessons.** A lesson not attached to a period could never be found
  again, and the Assistant opened from the nav creates exactly that. Delete
  and copy-to-another-class were also unreachable, so the PRD's central reuse
  case had an endpoint and no way to call it.
- **Quizzes.** There was no quiz screen at all. The Assistant's own failure
  message said "open it and check every question has an answer" when nothing
  could open it, and After class said "approve a quiz" with no control that
  could. A quiz that failed validation was permanently unusable *and*
  permanently undeletable.
- **School timetable.** Migration 0019, `resolveOwner` and `teacherId` on four
  endpoints all existed and `grep teacherId src/` returned nothing: the office
  could not enter anybody's week.
- **Attachments.** A complete backend with zero buttons. The signed-URL flow
  had never been observed; it has now been exercised end to end against live
  Storage, bytes byte-identical both ways.

### Added — classes, subjects and terms can be managed after onboarding

Onboarding's step 2 is "Add your first class", singular. `POST /api/classes`
and `POST /api/subjects` had one caller each, inside that wizard, and the two
screens that need a class both told the teacher to "add those in
Administration first" — a screen that could not. A teacher with five classes
finished setup with one.

A Super Admin can now also *see* every teacher's private subject (0022) and
still cannot rename, archive or delete one.

**Terms** now work: every client write hard-coded `termId: null`, so the
`?termId=` filter could only match nothing and nobody could ask how Class 6
did in Term 1. A row's term is derived from its own date by a trigger (0023)
rather than by a dropdown on every screen — a teacher knows the date, the
school knows the terms, and a date cannot be filed wrong.

### Fixed — the timetable import could already exceed the free-tier limit

It wrote row by row at up to four subrequests per row, against a cap of 50. A
60-period week costs about 90, so a full timetable could fail part way
through, leaving subjects and classes created without their periods. Now three
batched passes at a constant ~8 subrequests, verified live with a 60-period
week.

The syllabus importer (new) was built the same way for the same reason, and
0021 makes it idempotent in the database rather than by a read-then-write the
application performs.


### Fixed — five dead chains, each one button

A product review walked a teacher from sign-in to recording a lesson and found
four features that could not be reached at all. Every one had a working
endpoint and no way to call it.

- **A teacher can set a password.** `setPassword()` had existed since the first
  build with **zero callers**, while three documents told teachers to change it
  "from Settings". Without it every teacher signs in by emailed magic link
  every time, on a free project whose email delivery has never been tested —
  forty teachers on a Monday is forty emails that may not arrive, with no
  fallback.
- **A lesson can be written without the AI.** `POST /api/lessons` had exactly
  one caller: saving an AI draft. So when the daily allowance ran out, or the
  provider was down, **nobody in the school could create a lesson** — while the
  Assistant's own callout claimed "you can still write lessons yourself". Now
  there is a "Write it myself" button, deliberately not disabled by quota.
- **A quiz is approved when it is saved.** `PATCH /api/quizzes/:id` implements
  approval properly, including `validateQuizForApproval`, and had no caller.
  The Assistant told teachers to "approve it from Resources", which has no such
  control. The consequence ran down a chain: After class only offers approved
  quizzes, so no result could be recorded, so **Review's results were
  permanently empty**.
- **A lesson can be published to the library.** `POST /api/resources/publish`
  had no caller, so Resources promised "Approved lessons and quizzes you
  publish appear here" while nothing could put one there — leaving the PRD's
  central reuse problem unimplemented.
- **A quiz can be attached to its lesson.** The Assistant had always READ
  `?lesson=` and nothing ever SENT it, so every quiz had `lesson_id = null`.
  Class Mode's "Add quiz" therefore found nothing and **did nothing, silently,
  in front of a class**, and an offline bundle never contained a quiz. One
  missing query parameter broke three features. The lesson editor now has
  "Make a quiz", and Class Mode says why when there is none instead of
  swallowing it.

Verified as a chain against the deployed app, not as five separate calls:
blank lesson → approve → publish → appears in the library; quiz created linked
to that lesson → approve → found by `lessonId` → offered by the approved
filter. Test rows deleted afterwards and the library confirmed empty.


### Added — DIKSHA search in Resources

Find state-board material on DIKSHA (Government of India) and save a **link**
to it. The content stays on DIKSHA's servers and opens there; nothing is copied
into the school's database, which is both a storage decision and a licence one
— DIKSHA marks most items CC BY 4.0 while the textbooks print "All rights
reserved", and linking makes that contradiction irrelevant.

The Worker proxies the search so the CSP stays `connect-src 'self'` and a
teacher's queries are not sent to a third party. Only CC BY 4.0 items are
requested, and the route has its own rate-limit bucket.

### Fixed — the DIKSHA feature shipped unreachable

The dialog and the Worker route deployed with **nothing to open them**: the
edit that was supposed to add the button silently did not apply, and the
release was checked by confirming the API worked and the strings were in the
bundle — neither of which can tell you a button exists. Two independent
reviews found it. The check that would have caught it is whether a *handler* is
wired, not whether a *string* is present.

Also fixed, from those reviews:

- **A DIKSHA search spent the teacher's AI burst allowance.** It shared the
  `ai` bucket, so eleven searches in a minute left a teacher unable to draft a
  lesson, and the reverse. Browsing a library and calling a language model are
  not the same scarce resource; `diksha` is now its own bucket.
- **A resource could be filed under the wrong class.** `gradeLevel` from DIKSHA
  is multi-valued and unordered, so taking the first element filed a Class 1
  search result under grade "9" — or under "Others", which matches no class.
  The grade the teacher searched for is used instead.
- **The dialog closed after one save**, so a teacher could never take two
  results from one search; and because it stays mounted when closed, reopening
  showed the previous search as though it were current.
- **Hindi was stored as English.** `LANGUAGES` cannot express Hindi, so
  offering it meant mislabelling the row. The option is removed rather than
  kept and wrong.
- **Whitespace-only DIKSHA titles** failed the save with no visible reason.
- The privacy comment claimed a teacher's browser never contacts DIKSHA. True
  of the search; not true of opening an item, which is a direct navigation.
  Narrowed, because a comment is what the next reader trusts.


### Added — a third role, so office staff are not the owner

Two roles existed, `super_admin` and `teacher`, and the invite route hardcoded
`role: 'teacher'` — so a principal could only have administrative powers by
being the single bootstrapped owner. Migration `0014` adds `admin`.

| | Owner | Administrator | Teacher |
|---|---|---|---|
| Their own classes and lessons | ✓ | ✓ | ✓ |
| Invite / suspend **teachers** | ✓ | ✓ | |
| School settings, audit log | ✓ | ✓ | |
| Appoint an **administrator** | ✓ | | |
| AI provider and daily limits | ✓ | | |
| Suspend the owner or an administrator | ✓ | | |
| Read a teacher's lessons | | | |

That last row is deliberate and unchanged: `0006_rls.sql` names `super_admin`
nine times — settings, memberships, the shared catalogue — and **zero** times on
lessons, quizzes or results. Adding a role must not quietly widen the strongest
guarantee the product makes.

### Fixed — the administrator role did not actually work

Found by an adversarial audit of `0014` **after** it was deployed. The routes
were widened to `requireAdmin`; the POLICIES behind them were not. The routes
read through the caller's own client, so an administrator passed every
authorisation check and then read **zero rows**. No error, no clue: the
administration area opened and was blank.

The roster was the worst of it. `memberships_select_admin` still required the
owner, so `memberships_select_self` was the only policy that matched and an
administrator saw exactly one row — their own. They could therefore never obtain
the membership `id` that suspension needs, so the role's headline power was
unreachable even though every check behind it would have passed.

Migration `0017` widens the three reads an administrator was promised
(`memberships`, `audit_events`, `ai_usage` — metadata only, no teacher content)
and the two writes their routes already allowed (`terms`, `calendar_days`).

**The lesson, since this was the third appearance of the same shape in one day:**
changing who may call a route is half a change. The policy decides what the call
returns, and a widened route over an unwidened policy fails by returning
*nothing* — the hardest failure to notice.

Also in `0017`:

- **The membership trigger guarded `role` but not `status`.** `0015` kept it as
  defence in depth for the day an UPDATE policy returns — which is exactly what
  `0014` did, for a real reason — but suspending the owner was left entirely to
  the route. Now guarded in the database for any non-teacher row.
- **`subjects_write_admin` was dropped.** It granted INSERT on the shared
  catalogue but not UPDATE or DELETE, so an administrator could create a subject
  only the owner could ever fix; and the route still refuses shared subjects to
  non-owners, so the only way to reach the policy was a direct PostgREST call
  that also skipped the audit write. A write path that exists only outside the
  API and leaves no audit trail is worse than no write path.

### Fixed — accountability and two more stale role checks

- **The audit log did not record which role an invitation granted**, so
  appointing an administrator was indistinguishable from inviting a teacher in
  the owner's own log. Now recorded.
- **An administrator could revoke the owner's pending administrator
  invitation** — appointment-adjacent, and the one place the owner-protection
  symmetry had not been applied.
- **`src/screens/Settings.tsx` still told an administrator they were a
  "Teacher"**, and `MembershipRow.role` was typed as a two-value union over a
  three-value column, which typechecked only while every comparison happened to
  use `!==`.

### Added — tests for the guards that had none

The three `if`s carrying the entire API-layer separation had no coverage, and
two of them have no database backstop at all: inviting an administrator and
changing a non-teacher's status both go through the service-role client, where
RLS cannot help. 14 unit tests now cover `requireAdmin`, `requireSuperAdmin`,
`canAdminister` and the role catalogue — including that `canAdminister` and
`requireAdmin` agree for **every** role, so the interface and the server cannot
drift apart in either direction.

### Security — two escalation holes closed before deploying

Both were introduced by `0014` and found by auditing it, and they share a shape
worth naming because it will recur: **a Postgres policy cannot restrict which
COLUMNS an UPDATE writes.** Guarding a column in a route handler therefore
guards nothing — the browser holds the public anon key by design and can call
PostgREST directly, so a route check is optional from the client's point of view.

1. **An administrator could have made themselves the owner.** `0010_grants.sql`
   grants `update` on `memberships` to `authenticated`; before `0014` there was
   no update policy, so RLS denied every update and the grant was inert. `0014`
   added a policy so an administrator could suspend a teacher — and with it, a
   direct `PATCH /rest/v1/memberships` setting their own `role` to
   `super_admin`. The policy was also unnecessary, because the suspension route
   uses the service-role client: dropped, not narrowed.
2. **An administrator could have changed what the school spends.** The settings
   route uses the user's own client, so administrators genuinely need an update
   policy on `workspaces` — which admitted writes to `ai_provider` and the daily
   ceilings that the route restricts to the owner.

Fixed in `0015` with triggers, which are exactly what a policy cannot express.
Both skip when there is no `auth.uid()`, so the Worker's service-role paths
still work while anything carrying a user's JWT is held to the rule.

`0016` then narrows the first trigger: it had blocked **all** changes to
`memberships.user_id`, which broke an invited teacher claiming their place
(`NULL -> a user` is a claim, `user -> user` is forgery). The integration suite
caught that within seconds of the trigger being added.

### Fixed — four role checks that a third role broke

`role === 'super_admin'` was a two-way check on what is now a three-value enum,
and it was wrong in four places the moment `admin` existed: it locked
administrators out of the administration area — their entire job — in three, and
in `src/screens/Admin.tsx` it **labelled an administrator "Teacher"** in the
roster. Replaced with a named `canAdminister()` predicate and `ROLE_LABELS`, so
a fourth role cannot reintroduce it.

### Added — syllabus and topic authoring

The topics API had existed from the start and nothing in the interface created a
topic, so three features were dead behind it and nothing said so:

- Review's "Syllabus coverage" card is computed from topics with
  `status === 'taught'`, over rows that could not exist — permanently empty.
- A carry-forward requires a `topicId`, so "carry this forward" was disabled on
  every After-class screen.
- The Assistant's "Topic from your syllabus" picker never had options.

The new screen is organised by **class, 1 to 10** rather than by a single class,
because that is how a school thinks and because a teacher taking one subject
across four grades wants one grade's sequence at a time. Grades with no class yet
are shown but not selectable, so the range is visible without being misleading.
Topics group under units, progress moves with one tap (the action a teacher takes
repeatedly), and objectives are one per line.

- `PATCH /api/topics/:id` and `DELETE /api/topics/:id` are new; only create and
  a progress patch existed. **`status` is deliberately not patchable** through
  the edit route: fixing a spelling must not reset what a teacher recorded as
  taught, because that also silently changes the coverage figure Review reports.
- Editing a topic cannot move it between subjects — lessons already written are
  attached to it, and the screen says so rather than offering the choice.
- Both routes are owner-scoped, not merely workspace-scoped.

Verified live: create a bilingual topic with objectives; edit the title with the
Telugu title, objectives and status preserved; `status` refused by the edit route
and accepted by the progress route; and **the coverage card now reports real
numbers** (`{"taught": 1, "total": 3}`) where it had always been empty. Classes
for grades 1 to 10 were created in the live workspace.

### Fixed — navigation on a phone

The sidebar only renders at 900px and up, so After class, Tasks, Downloads,
Syllabus and Administration had **no route at all on a phone** — which is where
most teachers open this. After class was the worst of it: a teacher who teaches
from the blackboard rather than the projector could not reach the screen the
entire Review feature is built from.

The phone tab bar is now its own list rather than the desktop one, with After
class promoted into it and a fifth "More" slot holding everything else. `/more`
is a plain list with a line of explanation per destination, not a grid of icons:
someone opening "More" does not already know what is behind each name.

### Fixed — two defects introduced earlier the same day

Both were in `src/`, and both are the kind TypeScript cannot catch:

- The Planner's new "Add a period" dialog read `grade_label` from `/api/classes`,
  which returns `grade`. Every class in the picker read "undefined undefined".
  The response type was declared by hand, so there was nothing to check it
  against.
- The Syllabus screen asked for `limit=200`, assuming it would be clamped.
  `ListQuerySchema` **rejects** an over-cap limit rather than clamping, so the
  screen 400'd and showed "Could not load the syllabus". Replaced with a bounded
  paged fetch, and the boundary is now a test.

### Added — a second provider when the first is exhausted

The owner asked for four or five Groq API keys with automatic failover between
them. **That does not work, and the reason is in Groq's own documentation:**
"Rate limits apply at the organization level, not individual users", and spend
limits "appl[y] organization-wide across all API keys". Every key in one account
draws on one pool, so five keys share the same 8,000 tokens per minute as one.
Keys in separate accounts would have separate pools, and Groq's acceptable-use
policy forbids exactly that — it prohibits use "beyond published parameters,
rate limits, or use limitations, including by registering multiple accounts or
orchestrating usage between multiple organizations". So that was not built.

What was built does the same job legitimately: **a fallback PROVIDER** (migration
`0013`, admin settings). Groq and Google are different companies with genuinely
independent free tiers.

- Tried **once**, and never back to the provider already tried. A chain would
  let one teacher's request burn several providers' limits on a bad afternoon,
  and a teacher is waiting on the response.
- **No second quota reservation.** It is still one logical request, and charging
  a teacher twice because the school's first provider was exhausted would be
  absurd. The idempotency key is unchanged, so a client retry still replays.
- Fails over for a spent limit, a refused key (401/403) and the provider's own
  faults (500/502/503). **Not** for 400/422 — our request was wrong, so the
  second provider fails identically and the only purchase is a longer wait and
  a spent fallback allowance. Not for a timeout: the first request may still be
  running and its tokens are already gone. Not for `invalid_output`: the model
  answered and we rejected it, which is a quality retry the teacher should
  choose rather than have happen silently.
- Saving a fallback equal to the primary is refused, rather than ignored — it
  would read as working failover on a settings page while doing nothing, and
  the school would find out on the day the provider went down.

### Added — the Telugu font is bundled

The brief calls Telugu typography "a hard requirement, not a nicety", and no
webfont was shipped: Telugu rendered in whatever face the device happened to
have, which is not the face the spacing was tuned against. Noto Sans Telugu
(variable, subset to the Telugu block, 121 KB) is now in `public/fonts/`,
declared in `base.css`, inside the existing `font-src 'self'` policy, and in the
service-worker precache — so it works offline. The OFL text ships beside it, as
the licence requires, and `public/fonts/README.md` records the provenance and
how to update it. Latin is deliberately excluded: the interface renders Latin
with the system stack, so bundling it again would add ~100 KB of glyphs every
device already has.

### Added — the first tests for `src/`

`src/` was 7,500 lines with no tests, and three of today's defects lived there.
18 cases now cover `src/lib/offline.ts`, chosen first because it is the only
module that makes a promise to a teacher: "Ready offline" must mean the material
is on the device. They test the read-back behind that promise, per-account
separation (a shared staffroom phone), the new download ceiling including the
case that decides whether it is helpful or cruel — refreshing a lesson already
held while full — and that an answer key is stored under a kind Class Mode never
reads.

`fake-indexeddb` is added as a **devDependency**, a considered exception to
AGENTS.md rule 8: a correct IndexedDB with transactions, indexes and key ranges
is not "~100 lines you understand". It has no dependencies of its own, reports
no vulnerabilities, and ships to nobody.

### Added — the Planner can edit a timetable

Until now the Planner was read-only: the schema, the API and the day-resolution
logic all existed, but a teacher's only way to change their week was to
re-import a spreadsheet. The brief's "recurring periods, holidays,
cancellations, moved periods" were unreachable.

- **Add a period** — weekday, class, subject, times, name, room.
- **Change this period**, split into the two things it can mean, because
  conflating them is how a teacher cancels a whole term by accident:
  - *Just this day* — cancel this occurrence, or move it to another date and
    optionally another time.
  - *Every week* — change the recurring period's time or room, or delete it
    from every week behind an explicit confirmation that says what is lost.
- **Mark a holiday** on any day (holiday, non-teaching day or event).
- **Cancelled periods are shown struck through** rather than vanishing. A blank
  space where a period used to be reads as a bug; "cancelled" reads as a
  decision. The server already carried them in `day.cancelled`.
- **`PATCH /api/slots/:id`** is new; only POST and DELETE existed. Editing in
  place rather than delete-and-recreate matters because `schedule_exceptions`
  references the slot id, so recreating it would silently discard every
  cancellation and move already recorded against that period. Only the fields
  the teacher changed are sent, so a stale form cannot overwrite an edit made on
  another device with values it merely displayed.

Verified against the live database, not only in tests: create, partial edit
(room changed while start time and label were preserved), cancel one date
(period leaves `periods` and appears in `cancelled`), move to another date and
time (leaves the 10th, appears on the 12th at 15:00 marked `moved`), and delete
from every week. Both guards hold live — an inverted time range is refused, and
`ownerId` in the body is rejected as an unrecognised key.

### Fixed — classroom-visible defects

- **Class Mode no longer projects an unrelated quiz's answer key.** The offline
  bundler asked for the teacher's 50 most recently updated quizzes and took the
  first one, then stored that quiz's presentation **and its answers** against
  this lesson. In airplane mode the projector showed a quiz from another subject
  and "Reveal answer" showed its answers, in front of a class. The online path
  had been half-fixed by filtering a page of 100 client-side, which left a
  second bug: past 100 quizzes the right one falls off the page and the lesson
  silently appears to have none. Both now pass `lessonId` and filter **in SQL**
  (`ListQuerySchema`, `GET /api/quizzes`).
- **A carry-forward can be closed.** `resolved_at` was only ever read, never
  written by anything, so every carried topic stayed in "Worth revisiting" for
  the life of the workspace — which teaches a teacher to ignore the most
  actionable part of Review. `PATCH /api/carry-forward/:id` plus a "Mark taught"
  button. Owner-scoped, because a colleague cannot know that your class has been
  taught; re-opening is allowed; and the schema takes a boolean, not a
  timestamp, so a wrong device clock cannot backdate when a topic was taught.
- **The offline download ceiling now exists.** `LIMITS.offlineLessons` (200) had
  **zero references** anywhere, so the brief's acceptance criterion was simply
  untrue. Enforced in `saveForOffline`, with re-downloading a lesson already
  held always allowed — refusing it would block refreshing the very lesson a
  teacher is about to teach, exactly when they are at the limit.
- **Today no longer promises a feature that does not exist** ("a warm-up quiz").

### Added — tests for the schemas that had none

`shared/api.ts` is the mass-assignment boundary and had no test file at all.
That gap had already cost twice: the admin settings panel's dead Save buttons,
and the missing `lessonId` filter above. 15 cases now pin the field names the
client must send, that ownership fields are refused, that only implemented AI
providers are accepted, and that **no spelling of an API key is accepted**.

### Added — the AI assistant is live

- **GroqCloud adapter** (`worker/ai/groq.ts`), and the assistant now works end to
  end on the deployed origin: a Class 6 bilingual lesson generated in 8.6s with
  2,181 Telugu characters, validated by `shared/lesson.ts`, quota ledger
  advancing, and a retry of the same idempotency key replaying instead of
  spending a second unit.
- **The Super Admin chooses the provider** (migration `0012`, admin settings).
  Takes effect on the next request, with no redeploy. Keys are NOT moved into
  the database — they stay Worker secrets, so a key cannot reach a settings
  response, a backup or an audit row. The route refuses a provider whose key is
  absent at save time, so the failure appears in front of the person who can fix
  it rather than on a teacher's next button press.

### Fixed

- **The admin settings panel had never saved anything.** Both Save buttons sent
  snake_case (`ai_per_teacher_per_day`) while `UpdateSchoolSettingsSchema` is
  `.strict()` camelCase, so every save was rejected with "Unrecognized keys".
  The mass-assignment guard was working exactly as designed and caught a real
  client bug. The read shape and the write shape are now separate named types
  (`Settings`, `SettingsPatch`) so they cannot be confused again.

### Notes from connecting it

Three things only a live call could establish, each now a test:

- `gpt-oss-120b` is a **reasoning** model: it spends completion tokens thinking
  before writing. A ceiling that is too low returns `finish_reason: "length"`
  with **empty** content — measured directly. Checking the finish reason before
  the empty-text check is what makes that report "cut short" instead of sending
  a teacher after a fault that is not there.
- The thinking arrives in a **separate `reasoning` field**. Concatenated into
  the content it would break `JSON.parse` on perfectly good generations.
- `reasoning_effort` is the main lever on free-tier throughput. Measured on one
  short bilingual request: low 18 reasoning tokens, medium 600, high 1288, for
  comparable visible output. Exposed as a setting and **not** defaulted, because
  defaulting it would trade lesson quality for throughput unasked.

The free tier's binding constraint is **tokens per minute, not requests per
day**: the key's own headers report 1,000 requests/day but only 8,000
tokens/minute, and one full lesson costs about 3,000 tokens.

### Not Grok

An earlier pass of this work built an adapter for **xAI's Grok** (`api.x.ai`),
which is a different company from **GroqCloud** (`api.groq.com`) and has no free
tier. That adapter was removed rather than kept: carrying an unused paid
provider would contradict the $0 rule in AGENTS.md for no benefit. The names
differ by one letter, so `shared/constants.ts`, `worker/ai/groq.ts` and the
admin screen's own hint all spell the distinction out.

### Security

- **An invitation can no longer be claimed by an account whose address is not
  confirmed** (migration `0011`). `app_claim_invitation` matched an outstanding
  invitation on the caller's address and its comment called that address
  "verified" — it never checked. Safe only while nobody can hold an account for
  an address they do not control, which the live project did not guarantee:
  `disable_signup = false` with `mailer_autoconfirm = true`, and the anon key is
  public by design. A stranger could sign up as a pending invitee and take that
  teacher's membership, including quiz answer keys and class results. Two tests
  cover it, and the test harness's `auth.users` stub gained the
  `email_confirmed_at` column it had been missing — the same class of gap as the
  absent GRANTs: the harness modelling a schema production actually has.
  **The decisive fix is the operator's**: turn off "Allow new users to sign up".
  See [docs/SECURITY.md](docs/SECURITY.md) and [docs/STATUS.md](docs/STATUS.md).

### Deployed

- **First production deployment**, 2026-11-30, to
  `https://teachers.lessonwell01.workers.dev`. The Worker had never served a
  production request before this.
- The three Supabase values are now Cloudflare **Worker secrets**
  (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`), set with
  `wrangler secret put` and never committed.
- Verified against the running origin, not a local build: deep health check,
  `/api/config` free of service-role material, security headers on both the
  static and `/api` paths, the service worker not touching `/api`, 401 on
  unauthenticated and malformed tokens, and a **real Super Admin sign-in**
  reading `/api/me` and `/api/subjects`. See
  [docs/STATUS.md](docs/STATUS.md) §1.

### Changed

- Worker renamed `lessonwell` → `teachers`, because the Worker name is the first
  label of the `workers.dev` hostname and the owner wanted it to match the
  repository.
- `wrangler.jsonc` now states `workers_dev` and `preview_urls` explicitly rather
  than relying on Wrangler's defaults.

### Security

- **Preview URLs disabled.** Wrangler enables them by default. Each is a public
  hostname serving a *past* version, so a build whose defect has since been
  fixed would remain reachable by anyone holding the link — unacceptable for an
  invite-only workspace. One current origin is now the whole attack surface.

### Note on the hostname

Deployed first to `teachers.lessonwell01.workers.dev`. The second label is the
**account** subdomain, which the Cloudflare API refuses to change (`10036 —
Account already has an associated subdomain`); the owner changed it to
`lessonwell` in the dashboard, and the deployed URL moved to
**`teachers.lessonwell.workers.dev`** with no redeploy, because the Worker was
already named `teachers`.

The old hostname stops resolving immediately, and the new one serves no traffic
until Cloudflare issues a certificate for `*.lessonwell.workers.dev` — a TLS
handshake failure in between is expected, not a misconfiguration.

**A subdomain change is not only a Cloudflare matter.** Magic-link sign-in sends
`emailRedirectTo: ${window.location.origin}/` ([src/lib/auth.ts](src/lib/auth.ts)),
and Supabase refuses any redirect that is not on its allowlist. Until Site URL
and Redirect URLs are updated in the Supabase dashboard, teacher invitations
break while password sign-in keeps working — so the failure is invisible to the
owner's own login. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

---

## [0.1.0] — 2026-11-27

First complete build. Phases 1 to 3 of the project brief, verified locally.

### Added — foundation

- **Project shell**: React 19, TypeScript 5.9, Vite 8, served with `/api` by a
  single Cloudflare Worker from one origin
  ([ADR-001](docs/adr/ADR-001-single-worker-origin.md)).
- **Seven SQL migrations** covering 29 tables: workspaces, profiles, memberships,
  the all-subject curriculum model, the timetable and its three override kinds,
  lessons, quizzes, class-level results, class logs, tasks, quotes, resources and
  sharing, private attachments, AI usage and idempotency, the audit trail, push
  subscriptions, reminder dedupe, import staging and rate limits.
- **Row Level Security on every table**, with all 90 policies in one auditable
  file. Every policy tests current membership, so suspension takes effect on the
  suspended user's next request
  ([ADR-002](docs/adr/ADR-002-rls-as-enforcement.md)).
- **Authentication** via Supabase Auth, verified in the Worker against the
  project JWKS with an algorithm allowlist and issuer, audience and expiry checks,
  followed by a separate per-request authorisation step.
- **Synthetic seed data** as callable functions, so the bootstrap command and the
  automated tests arrange identical fixtures.

### Added — teaching

- **Today**: next period with its phase derived from the clock, the day's
  timetable, lessons to prepare, due tasks, and a board-ready quote in English,
  Telugu or both.
- **Planner**: weekly view, recurring periods, holidays and non-teaching days,
  cancellations, moved periods that preserve their original date, replacements,
  and one-off extra periods.
- **Teaching assistant** with five modes — explain, quiz, worksheet, translate,
  ask — form-first rather than chat-first
  ([ADR-005](docs/adr/ADR-005-form-first-assistant.md)), for any subject in
  English, Telugu or both.
- **Lesson editor** with eight named sections, bilingual side-by-side editing,
  visible save status, optimistic concurrency, and **per-section regeneration that
  cannot disturb another section**
  ([ADR-006](docs/adr/ADR-006-section-keyed-lessons.md)).
- **Class Mode**: projector-friendly, one question at a time, keyboard and
  presenter-remote control, and a teacher-controlled answer reveal.
- **Assessments**: multiple-choice, short-answer, oral and rubric questions;
  class-level results with explicit denominators and optional per-question
  aggregates. No student-level records anywhere
  ([ADR-004](docs/adr/ADR-004-no-student-records.md)).
- **Eight diagram kinds** rendered from validated data, with a consistency check
  that rejects a diagram disagreeing with its own caption
  ([ADR-008](docs/adr/ADR-008-data-driven-diagrams.md)).
- **Printable** lessons and pupil worksheets, with answer keys kept separate and
  Telugu-aware print typography.

### Added — school operations

- **Tasks**, **class logs**, and a **weekly review** whose every suggestion names
  the class logs or quiz results it was derived from. It makes no claim about
  teaching ability.
- **Resource library** with explicit, reversible sharing that reaches only the
  named lesson or quiz.
- **Excel and CSV import/export**: a template, a validated preview with per-row
  errors, resolve-or-create on commit, and natural keys so re-running an import
  writes nothing.
- **Administration**: invitations, suspension and reactivation, school settings,
  AI limits, aggregate usage, and an audit log that no user token can write to.

### Added — platform

- **Installable PWA** with an app shell precached by a service worker that has no
  `/api` handler at all. Private lessons live in account-scoped IndexedDB,
  cleared on sign-out or account switch
  ([ADR-007](docs/adr/ADR-007-offline-strategy.md)).
- **Web Push reminders** implemented on WebCrypto, with a scheduled sweep that
  respects each school's timezone, teaching days and holidays, and sends exactly
  one reminder per subscription per day however many cron runs overlap.
- **Backup and restore** as inspectable JSON, with the table order that a restore
  depends on proven by test.

### Security

- Audited against 54 checks with file-level evidence for each
  ([docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md)).
- Prompt injection treated as untrusted data: developer instructions and teacher
  content never concatenated as peers, content fenced with a per-request random
  marker, and the model given no tools, so its output can at worst be poor
  lesson text.
- Hostile-spreadsheet defences: entry-count, per-entry and total decompression
  caps, only the needed zip entries inflated, and no DTD or external entity
  resolved.
- Spreadsheet formula injection neutralised in both the CSV and `.xlsx` writers.
- Logging uses a field **allowlist**, so a future field cannot leak teaching
  content or a secret into a log by default.
- `npm audit` reports zero vulnerabilities.

### Fixed during review

A structured review of the finished code found these. Listed in full because an
honest changelog is more useful than a short one, and because each says
something about where this codebase is fragile.

- **Sharing exposed answer keys and teacher notes, at the database layer.**
  The share policies granted SELECT on the whole `lessons` / `quizzes` row, and
  those rows hold the answer key, the assessment guidance and the teacher's
  private notes. A first attempt fixed this with an owner filter in the route —
  which was wrong, because `/api/config` necessarily gives the browser the
  Supabase URL and anon key, so a teacher can query PostgREST directly and the
  route is not the boundary. ADR-002 says the database is, and the first fix
  inverted that. Now corrected properly: the row-level share policies are gone,
  and shared content is served by `app_shared_lesson()` / `app_shared_quiz()`,
  which strip the teacher-only sections and every `answer` **inside the
  database**, so a direct query returns the same redacted payload.
- **A teacher could publish and share a colleague's lesson.** The resource
  policy checked who owned the new row but never who owned the lesson or quiz it
  pointed at, so knowing a colleague's lesson id was enough to publish their work
  to the whole school. The policy now verifies the referenced row is the
  inserter's own, on insert and on update, and the missing `attachment_id`
  foreign key was added.
- **Rate limiting failed open on misconfiguration.** A deployment missing the
  service-role key had no rate limiting at all — including the pre-authentication
  IP limit — because the client constructor threw and the catch-all allowed the
  request. Misconfiguration now fails closed and loudly; genuine network errors
  still fail open, which is the deliberate availability trade.
- **An invited teacher with an existing account could never join.** The
  invitation was claimed by a trigger on account _creation_, so anyone who
  already had an account stayed at "No workspace found" with no self-service
  route, because public registration is disabled. Added
  `app_claim_invitation()` and a `POST /api/claim-invitation` endpoint the
  client attempts automatically. The first version of that endpoint did not
  work: it called the function with the service-role key, which carries no
  subject claim, so `auth.uid()` was null and it always reported nothing to
  claim. It now forwards the user's own verified token — deliberately not a
  user-id parameter, which would have made it an impersonation endpoint.
- **The assistant's quiz mode crashed.** The server returns a quiz body; the
  screen read lesson sections from it and then tried to save it as a lesson.
  Quiz drafts now have their own state, review UI and save path.
- **A malformed token produced a 500 instead of a 401**, because `JSON.parse`
  threw past the error handling.
- **Comparison diagrams could never be produced.** Their field names collided
  with the integer `rows`/`columns` used by multiplication arrays, so every
  comparison diagram failed validation and was silently dropped.
- **A period moved more than 31 days ahead vanished**, because the query
  filtered on the original date only.
- **Today and the reminder sweep disagreed about the school timezone**, so
  changing it in Settings moved one and not the other.
- **Turning reminders off on one device unsubscribed every device.**
- **Three database rules had no validation counterpart**, turning ordinary user
  mistakes into 500s.
- **The idempotency hash used a key array as a `JSON.stringify` replacer**,
  which filters keys at every depth rather than sorting them. Harmless for
  today's flat fingerprints; a silent wrong-replay the moment one nested.
- **Admin routes consumed their rate-limit budget twice**, halving it.
- **`/api/health` reported `ok` while the database was unreachable** — the exact
  outage a free Supabase project is most likely to have. Added an opt-in deep
  check that returns 503.
- **Nothing in the UI wrote class logs, results or carry-forwards**, so the
  weekly review could only ever render its empty state. Added an _After class_
  screen.
- **A comment claimed the Telugu font was self-hosted; none is bundled.**
  Corrected, with the steps to bundle one.

### Fixed during the build

These were found while building, before the review.

- **The service worker shipped an empty precache manifest.** `vite-plugin-pwa`
  builds the worker in a pass that runs before the client assets exist, so the
  app shell was never precached and the PWA would not have opened offline. The
  build only warned. `scripts/build-sw.mjs` now injects the manifest after the
  client build and **fails the build** if the shell is missing.
- **A dependency override silently broke the build.** Pinning `minimatch` to
  patch an advisory left it incompatible with `glob@11`, whose pattern matching
  then returned nothing without erroring. Upgrading both together
  (`glob@^14`, which declares `minimatch@^11`) fixed the advisories and the
  matching. The service-worker assertion above is what caught it.
- **Class Mode registered its keyboard handler before the handlers existed.**
  `goNext` and `goPrevious` were referenced in an effect declared above them, and
  the effect had no dependency array, so it worked only by re-running on every
  render. Both are now memoised and declared first.
- **An invisible byte-order mark** had been written into a source file by a shell
  heredoc. ESLint caught it; it is now an escape sequence.
- A placeholder RPC call and a dead code path were removed from the attachment
  upload handler before they could be mistaken for working behaviour.

### Known limitations

- Nothing has been deployed. No Supabase project is connected, no live Gemini
  call has been made, and the Android APK has not been built.
- Android airplane-mode testing, push delivery, and invitation email delivery all
  need a device or live credentials.
- There is no browser or end-to-end test suite; verification is unit and
  integration tests plus manual review.
- Cloudinary and HubSpot remain unconfigured by design, as the brief specifies.

[Unreleased]: https://example.invalid/compare/v0.1.0...HEAD
[0.1.0]: https://example.invalid/releases/tag/v0.1.0
