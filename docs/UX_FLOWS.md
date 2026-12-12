# LessonWell — User journeys

Each journey below is written from the implementation, step by step, with the loading, empty,
error, offline and success states that actually exist. Where a step has no implementation, it
says so rather than describing an intention.

The screens are the product. The route table is in [src/App.tsx](../src/App.tsx); the shared state
vocabulary (`Loading`, `SkeletonLines`, `EmptyState`, `ErrorState`, `Callout`, `SaveStatus`,
`Dialog`) is in [src/components/ui.tsx](../src/components/ui.tsx).

---

## 0. The shell every journey sits inside

[src/App.tsx](../src/App.tsx) resolves one of eight session phases from
[src/lib/app-state.tsx](../src/lib/app-state.tsx) before any screen renders.

| Phase | What the teacher sees |
|---|---|
| `loading` | A centred `Loading` with the label "Starting LessonWell" |
| `unconfigured` | "LessonWell is not connected yet" and a warning callout naming the two Worker secrets an administrator must set |
| `error` | "LessonWell could not start", the error message in a danger callout, and a `Try again` button that re-runs the load |
| `signed_out` | [src/screens/SignIn.tsx](../src/screens/SignIn.tsx) |
| `not_a_member` | "No workspace found", with advice to ask the administrator, plus `Sign out` |
| `suspended` | "Your account is suspended" (see journey 10) |
| `needs_onboarding` | [src/screens/Onboarding.tsx](../src/screens/Onboarding.tsx) |
| `ready` | The full shell |

**Two doors, one sign-in.** LessonWell has two interfaces on one origin: the teacher
app at `/` and the school office at `/office`. Everyone signs in on the same screen,
whichever address they arrive at; the authenticated membership, not the path, decides
where they land ([src/lib/door.ts](../src/lib/door.ts)). This decides what is DRAWN,
never what is permitted — that stays with `requireAdmin` in the Worker and with
row-level security. Owners and Administrators who open a teaching route are sent to
the office; a teacher who opens `/office` is sent to Today. `/admin/*` still redirects
to `/office/*`.

The ready teacher shell starts with `Skip to content`, which targets `#main`.
The header shows the brand and `Settings`.
Both workspaces fill the viewport. A desktop sidebar sits at the left edge, and
the primary links move to the bottom tab bar on phones.

**Assistant chat.** The launcher starts in the lower-right corner of Teaching,
above the phone tab bar. Drag it with a mouse or by touch, move it with the
arrow keys while it has focus, or press Home to restore the corner. The browser
keeps the position across routes and reloads. On phones and in the installed
PWA, chat opens full-screen with a visible Close button. On wider browser
windows it opens beside the launcher. Escape or Close returns focus to the
launcher. Reopening the chat keeps the conversation for the current session.

**Offline banner.** `role="status"`, amber, reading: "You are offline. Downloaded lessons and
quizzes still open; anything that needs the internet is marked." It appears and disappears from
the browser's `online` / `offline` events.

**Starting with no connection.** When the server cannot be reached and this device still
holds the signed-in account's offline record, the app opens in an `offline` phase: the
brand, `Sign out`, the banner "No connection to LessonWell. Only what is saved on this
device is shown.", `Try to connect`, and Downloads whatever the address. The floating
assistant opens in Using LessonWell mode with built-in help. Class Mode also opens.
The app reloads by itself when the browser reports a connection. If the connection drops
while the app is already in use, the current screens stay under the banner.

**Navigation.** Five primary destinations — Today, Planner, Assistant, Resources, Review — in
both the tab bar (phones, five equal columns) and the sidebar (≥900px). The sidebar adds a
`Your work` group (Tasks, Downloads). The `School` group that used to sit there has become the
school office: it was four links at the bottom of a sidebar that only renders at 900px and up,
which left the administration area unreachable on a phone for the person whose whole job it is.
The office's own five destinations — Teachers, Classes & subjects, School timetable,
Substitution, Term report — appear in both its sidebar and its phone tab bar. The active item
carries `aria-current="page"`. Class Mode and the printable worksheet render
full screen with no shell and no navigation at all.

**Unknown route.** "Page not found", the line "That address does not match anything in
LessonWell", and a primary `Go to Today` link.

---

## 1. First-run: Super Admin bootstrap → invite a teacher → teacher sign-in

### 1a. Bootstrap (outside the app)

There is no screen for this and no endpoint that can create a Super Admin. The owner runs
[scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs) on their own machine:

```
node scripts/bootstrap-super-admin.mjs --email you@school.example --school "Your School"
```

- **Inputs.** `--email`, `--school`, optional `--timezone` (default `Asia/Kolkata`), optional
  `--demo`. Missing values are prompted for. `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and
  `DATABASE_URL` must be present; migrations must already have run.
- **Validation errors.** A malformed email, a missing school name, or an unrecognised IANA
  timezone each exit with a message and a non-zero status.
- **Re-run.** Safe: an existing workspace is reused and an existing admin is reported rather
  than duplicated.

**If the app is opened before this is done:** the Worker reports no database capability and the
app renders the `unconfigured` screen naming `SUPABASE_URL` and `SUPABASE_ANON_KEY`.

### 1b. The Super Admin invites the teacher

[src/screens/Admin.tsx](../src/screens/Admin.tsx), `TeachersPanel`.

1. Sign in at `/office` → the `Teachers` panel is selected by default.
   `/admin` still redirects here.
2. **Loading.** `SkeletonLines count={3}` inside the `Teachers` card while
   `GET /api/admin/teachers` runs.
3. **Error.** A danger callout: "Could not load the roster." The panel keeps the invite button.
4. **Loaded.** A scrollable table: teacher (invited email, or "Active account", plus the invited
   date), role (`Super Admin` / `Teacher`), status as a badge (`active` green, `suspended` red,
   `invited` amber), and an action.
5. `Invite staff` opens a dialog with an email field, a name field, and an informational
   callout: "A membership is created either way. If email delivery is not available on this
   project, LessonWell will tell you so and you can send the sign-in link yourself." The
   `Send invitation` button is disabled until both fields are non-empty.
6. **Submitting.** The button shows its spinner and is disabled against a double tap.
7. **Success.** `POST /api/admin/invites` creates the membership first, then attempts the
   Supabase Auth invite. The dialog closes, the fields clear, the roster reloads, and the
   server's own `nextStep` string is shown in an info callout — either "An invitation email has
   been sent." or "Email delivery is not available. Share the sign-in link with the teacher
   yourself; see docs/TEACHER_ONBOARDING.md."
8. **Error.** "Could not create the invitation." in a danger callout; the dialog stays open.
9. **Revoking.** An `invited` row's action is `Revoke invite`; a failure shows "Could not revoke
   that invitation."

**Offline.** The API client throws before fetching when `navigator.onLine` is false, so the
panel shows its load error and the offline banner explains why. Administration is an online-only
area; nothing here is cached.

### 1c. The teacher signs in

[src/screens/SignIn.tsx](../src/screens/SignIn.tsx). One shared form for both doors —
nothing in it says "teacher" or "office". The authenticated membership decides the
destination afterwards, in `App.tsx`, from the role the Worker returns.

1. The app name, a one-line description, and the form. The invitation notice appears
   below it.
2. **Password mode (default).** Email and password fields use `username` and
   `current-password` autocomplete inside a real form. Enter submits it.
3. **Forgotten your password?** Replaces the password field with the sign-in-link flow,
   clears any error, and changes the submit button to `Email me a sign-in link`.
   `Back to sign in` returns to the password form.
4. **Submitting.** The button shows `loading`, which also disables it; a second click
   while busy does nothing.
5. **Success, password.** `refresh()` re-reads the session and profile; the shell moves to
   `needs_onboarding` or `ready`, then to the office or Today once the role is known.
6. **Success, link.** The card is replaced by a success callout, in a `role="status"`
   region: "If that address has an account, a sign-in link is on its way. Open it in the
   same browser where you requested it." This is now the ONLY path for a sign-in-link
   request, whether or not the address has an account — the earlier version threw for an
   unknown address and showed the identical wording as a danger callout instead, which
   gave the two cases different styling and ARIA roles even though the text matched.
   Covered by `tests/unit/sign-in-enumeration.test.ts` and `tests/e2e/sign-in.spec.ts`.
7. **Error.** A danger callout above the button with the message from the auth layer —
   reached only for a failure that is not about whether the address has an account.
8. **Offline.** Sign-in needs a connection. The failure surfaces as the same danger callout;
   there is no cached-credential path for signing in.

### 1d. Arriving from an invitation or reset link

[src/screens/AuthLink.tsx](../src/screens/AuthLink.tsx),
[src/screens/NewPassword.tsx](../src/screens/NewPassword.tsx). Not exercised with real
email from a live project.

1. "This invitation (or password reset) link is for **address**", with `Continue as
   address` and `This is not me`. If somebody else is signed in, a warning says continuing
   signs them out and removes their downloads, and the second button is `Stay signed in as
   …`. Nothing is signed in until `Continue`.
2. If the account has an authenticator app, its six-digit code is asked for.
3. The new-password screen: `Save password and continue`, or `Cancel and sign out`. A new
   teacher then goes to onboarding.
4. A link that has expired, was used, was requested in another browser or is of another
   kind shows why, and what to do.

---

## 2. Teacher onboarding — the four-step wizard

[src/screens/Onboarding.tsx](../src/screens/Onboarding.tsx). Steps: `You`, `Subjects`,
`A class`, `Timetable`. Progress is four bars (`.step-dot`, amber-free: grey, primary for the
current step, green for completed) plus the text "Step N of 4: <label>" — the bars are
`aria-hidden` because the text carries the same information.

On mount, `GET /api/subjects` loads the list and selects the first subject. If it fails: a
danger callout, "Could not load the subject list." The wizard still renders.

**Step 1 — You.** "Welcome to LessonWell". A required name field and a language select
(`English`, `తెలుగు (Telugu)`, `Both / రెండూ`) with the hint "You can choose a different language
for any individual lesson." `Continue` is disabled until the name is non-empty, shows a spinner
while `PATCH /api/me` runs, and on failure shows "Could not save your details."

**Step 2 — Subjects.** "Which subjects do you teach?" The school's subjects are listed, with
"(yours)" against private ones. An `Add your own subject` field with the placeholder "For
example, Robotics Club" and an `Add` button: the slug is derived from the name, the subject is
created as `private` with the primary colour, appended to the list and selected. Failure:
"Could not add that subject." `Continue` moves on with no validation — a teacher who only uses
the school's subjects adds nothing.

**Step 3 — A class.** A subject select, a required `Grade` field and an optional `Section`
field. `Back` returns to step 2. `Continue` is disabled until a subject and a grade are set,
then `POST /api/classes` creates a class named "<Subject> <grade> <section>" (trimmed, 80
chars). Failure: "Could not create the class."

**Step 4 — Timetable.** "When do you teach it?" with the explanation that one period now is
enough and the rest can be built or imported from the Planner. A weekday select plus `Starts`
and `Ends` native time inputs, defaulting to 09:30–10:10.

- `Finish setup` creates the slot (`POST /api/slots`, period label "Period 1"), then
  `PATCH /api/me { onboarded: true }`, then `refresh()`.
- `Skip for now` sets `onboarded` without creating a slot.
- **Success.** The phase becomes `ready` and the teacher lands on Today.
- **Error.** "Could not finish setup." and the buttons become usable again.

**Empty/offline notes.** The wizard has no empty state of its own; its purpose is to prevent
one. It requires a connection — every step is a write. A teacher who skips step 4 lands on
Today's empty state (journey 3).

---

## 3. The core daily loop — Today → next period → Class Mode

[src/screens/Today.tsx](../src/screens/Today.tsx) → [src/screens/ClassMode.tsx](../src/screens/ClassMode.tsx).

### Loading

`<h1>Today</h1>` and a card of `SkeletonLines count={3}` while `GET /api/today` and
`GET /api/subjects` run in parallel. Subsequent refreshes keep the existing data on screen.

### Success

1. The heading, the date in the school timezone, the number of scheduled periods and a
   `Refresh` button.
2. **The next period.** The forest card shows the phase and countdown, subject, period label,
   room and any schedule change. A separate panel shows the start and end times. An attached lesson shows its title and status.
   - `Ready` offers `Open Class Mode` and the secondary `Edit lesson` link.
   - `Draft` offers `Review draft`. An archived lesson links to its editor.
   - `No lesson` offers `Plan this lesson`, which opens Planner with the exact date and period
     selected. `Draft this lesson` opens the Assistant with the context filled in.
3. **Plan & resume.** `Resume draft` uses the teacher’s most recently updated draft that
   is different from any lesson already featured in the lead card. `Draft a lesson` opens
   the Assistant, and `My lessons` opens the full library.
4. **Today’s timetable.** Times align in a narrow column and readiness is labelled on every
   row. The active row has an `In progress` label and a green marker. A row with a lesson
   opens its editor. A row without a lesson opens the corresponding period in Planner.
   If a timetable change removed it, Planner shows a notice alongside the week. Changed or cancelled periods appear below
   the active schedule with their notes when available.
5. **To prepare for tomorrow.** Each unprepared period links to the Assistant with its
   subject, class, period key and date.
6. **Due now.** Up to five incomplete tasks due on or before tomorrow, with an `All tasks` link.
7. **Quote for the board.** The daily quote appears at the end in English, Telugu or both,
   according to the teacher's preference.

On desktop the lead card and timetable sit beside the planning shortcuts and upcoming
work. On mobile the sections stack in the same order as the keyboard tab sequence.
Every 60 seconds, Today recalculates which period to feature and updates its relative time.

### Empty states

- *No periods scheduled today*: the schedule card offers the Planner and shows tomorrow’s
  first start time when available. A holiday or non-teaching day includes its calendar label.
- *Every period finished*: the card marks the teaching day complete and shows what starts
  tomorrow, if anything is scheduled.
- *No active quotes or no due tasks*: the corresponding card is absent.

### Error and offline

- **Error with no data.** The heading plus `ErrorState` with the message and `Try again`.
- **Refresh fails.** The dashboard retains the last loaded timetable and shows the failure.
- **Offline while in use.** The request fails before it is sent with code `offline`, so the message becomes
  "You are offline. Open Downloads to see lessons saved on this device." and a primary
  `Open downloaded lessons` link is added below the error. The shell's offline banner is also
  showing.

### Into Class Mode

`Open Class Mode` navigates to `/class/:lessonId`, which bypasses the shell entirely — the
`.class-mode` layer is fixed, full-screen, white with black text and a much larger type scale
(see [docs/DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) §16).

1. **Loading.** The class-mode stage with `Loading` labelled "Opening lesson".
2. **Online.** `GET /api/lessons/:id/presentation` returns the allowlisted payload — no teacher
   notes, no assessment guidance, no answers. An unapproved lesson is refused.
3. **Offline, known.** When the device is offline the IndexedDB copy is read immediately, with
   no network attempt, so there is no timeout in front of a class. An `Offline copy` badge
   appears in the bar.
4. **Online but the request fails.** A flaky classroom connection falls back silently to the
   device copy, with the same badge. A refusal (gone or not approved) does not: the device
   copy is removed. For a suspended or non-member account the copy is not shown but is
   kept. Once a lesson is on screen, losing the connection leaves it there.
5. **Stage.** One section at a time: the section label as the heading, then the English body, the
   Telugu body, bullet items (each language on its own line when both are shown), and any
   diagrams rendered as inline SVG that scales from a phone to a projector.
6. **The bar.** `Exit`, the `Offline copy` badge when applicable, `Add quiz` when no quiz is
   loaded, a language cycle button (`Both → English → తెలుగు → Both`), the progress counter
   `n / total`, then `‹ Back` and primary `Next ›`. `Back` is disabled on the first stage,
   `Next` on the last. The whole bar is `no-print`.
7. **Keyboard.** `→`, `PageDown` and `Space` advance; `←` and `PageUp` go back; `Escape` returns
   to `/lessons/:id`. Arrow and page keys mean a presenter remote works. The handler calls
   `preventDefault()` on the navigation keys so `Space` does not also scroll.

**Error states in Class Mode.** Both failure cases render inside the class-mode layer: a danger
callout plus a primary `Back to Today`.

- Not on the device and no connection: "This lesson is not saved on this phone, and there is
  no signal. See what is downloaded on this device — anything listed there opens without a
  connection."
- Online fetch failed and nothing cached: "Could not open this lesson, and no offline copy is
  saved on this device."
- Refused by the server: the approval message, or that the lesson is in your trash or no
  longer available.
- A lesson with no presentable content: the title plus "This lesson has no content to present
  yet."

---

## 4. Plan tomorrow's lesson with the assistant (including an exhausted quota)

[src/screens/Assistant.tsx](../src/screens/Assistant.tsx).

### Arriving

From Today's `To prepare for tomorrow` or from a Planner period, the URL carries `subject`,
`class`, `period` and `date`, and the form opens with the subject and class already chosen and
the period remembered for the eventual save. Opening the assistant from the tab bar instead
leaves the form empty and selects the first subject once `GET /api/subjects` and
`GET /api/classes` return.

### Before typing

1. The heading, then: "Draft a lesson, a quiz or a worksheet. Everything it produces is a draft
   you edit and approve before it reaches a class."
2. **Quota first.** `GET /api/ai/quota` is read on mount (skipped when offline) and the meter is
   shown above the form, because discovering a small free allowance at the end of a form is a
   bad moment. The bar reads "N of M AI requests left today", a meter whose fill turns amber
   above 75% used and red at zero, and "School: used/limit". The meter carries
   `role="img"` with an `aria-label` of the remaining count.
3. **Offline.** An amber callout: "The assistant needs an internet connection. Your saved
   lessons and the editor still work offline."
4. **No provider configured** (`reason: 'not_configured'`): an info callout — "No AI provider is
   configured for this school. You can still write lessons yourself — every editor on this
   screen works without it."

### The form

A mode group of `aria-pressed` buttons — `Explain a Topic`, `Generate a Quiz`,
`Create a Worksheet`, `Ask a Question` (`Translate` is filtered out of the picker). Then:
subject, class ("Choosing a class fills in the grade."), the syllabus topic selector when the
subject has topics ("Using a syllabus topic brings its learning objectives with it."), a free
`Topic` field when no syllabus topic is chosen, a required question textarea in `ask` mode,
language, minutes (clamped to 5–240), and `Your own material (optional)` with the hint:
"Anything you paste here is treated as the source. Leave it empty and the assistant will say
what it had to assume rather than inventing a reference."

The primary `Create a draft` (or `Ask`) is disabled when offline, when no subject is chosen,
when the allowance is exhausted, or when no provider is configured.

### Generating

- **Loading.** The button shows its spinner and is disabled, so a second tap cannot double
  submit. The request timeout is 60 seconds.
- **Empty state while nothing has been asked.** `EmptyState` — "Nothing drafted yet" / "Choose a
  subject and topic above. The assistant returns a draft you can edit section by section, and
  nothing is saved until you choose to save it."
- **Idempotency.** A key is created when the form is first shown and reused for every retry of
  the same submission, so `Try again` after a flaky connection replays the stored answer rather
  than spending a second unit of quota. A fresh key is issued only after a success.

### Success

A card titled with the draft's title and badged `AI draft — not yet saved`.

1. **Assumptions first.** When the model had to assume anything, an info callout: "The assistant
   assumed:" with the list and "Check these before using the lesson. Paste your own material
   above and generate again if any of them is wrong."
2. **Provenance.** Either "Based on material you supplied." or "Written from general knowledge —
   no textbook or source was supplied." The source entry is created by the server only when the
   teacher actually pasted material.
3. Each non-empty section in canonical order: heading, body text in the chosen language, bullet
   items, diagrams.
4. A primary `Save and edit` (which calls `POST /api/lessons`, carrying the period key and date
   from the URL, then navigates to the editor) and a ghost `Try again`. A brief success callout
   reads "Saved. Opening the editor…".
5. **`Ask` mode** instead renders an `Answer` card with the English and Telugu answers and an
   `Assumptions made:` callout.

### Errors, each with its own advice

A danger callout beneath the form, from `describeAiError`:

| Code | Message |
|---|---|
| `ai_quota_exhausted` | "The free daily AI allowance has been used up. You can still write and edit lessons yourself; the allowance resets tomorrow." |
| `ai_timeout` | "The assistant took too long. Try a shorter topic or less pasted material." |
| `ai_invalid_output` | "The assistant returned something unusable. Try again, or write the lesson yourself." |
| `ai_unavailable` | "The assistant is unavailable right now. Everything else in LessonWell still works." |
| `feature_not_configured` | "No AI provider is configured for this school." |
| `conflict` | "That request is already running. Wait a moment before trying again." |
| `rate_limited` | "Too many requests in a short time. Wait a minute and try again." |
| anything else | The server's own safe message |

### When the quota is exhausted

This is the designed-for case, not an edge case.

1. The meter shows `0 of M` with a red fill as soon as the quota is read.
2. An amber callout appears above the form: "Today's free AI allowance has been used. Planning,
   editing, Class Mode and every saved lesson still work; the allowance resets tomorrow."
3. The generate button is disabled, so the teacher cannot submit into a refusal.
4. If the allowance runs out between reading the quota and submitting, the server refuses with
   `ai_quota_exhausted` and the danger callout above appears.
5. Nothing else degrades. The lesson editor, the planner, Class Mode, printing, downloads,
   tasks and the review all work with no provider at all.

The quota is reserved inside a per-workspace Postgres lock, and usage is recorded only when the
provider actually answered, so two simultaneous requests cannot both pass the limit and a
timeout does not consume the teacher's allowance
([worker/ai/service.ts](../worker/ai/service.ts)).

---

## 5. Edit and approve a lesson, including regenerating one section

[src/screens/LessonEditor.tsx](../src/screens/LessonEditor.tsx), route `/lessons/:id`.

### Loading

`SkeletonLines count={2}` for the header and a card of `SkeletonLines count={5}` for the body
while `GET /api/lessons/:id` runs. The downloaded state is read from IndexedDB in the same pass.

### Success

1. The title as an editable field (changing it marks the lesson dirty).
2. A row of: a status badge (`Approved` green / `Draft` amber), a `Ready offline` info badge
   when the device holds it, and the `SaveStatus` indicator.
3. The action row (all `no-print`): `Save`, then `Approve` while the lesson is a draft or
   `Return to draft` once it is approved, then `Class Mode`, then `Print`.
4. Assumptions recorded at draft time, if any, in an info callout.
5. A card with the `Show` selector (`English` / `తెలుగు (Telugu)` / `Both / రెండూ`, defaulting to
   the lesson's own language) and the `Save for offline` button.
6. Eight section editors in canonical order — objectives, materials, explanation, board
   examples, activity, practice, assessment, teacher notes.

### A section editor

- Header: the section label, a neutral `Teacher only` badge on `assessment` and `teacher_notes`,
  and a provenance badge — `AI written` or `AI, you edited`.
- A ghost `Rewrite` button, disabled offline with the title "Rewriting needs an internet
  connection".
- Teacher-only sections additionally state: "This section never appears in Class Mode or on a
  pupil worksheet."
- The body as one or two textareas depending on `Show`; in `Both` the two sit side by side above
  760px with `English` and `తెలుగు` column labels, each textarea carrying the right `lang`.
- Bullet points as single-line inputs with per-row `Remove point N` buttons (each
  `aria-label`led) and an `Add a point` button.
- Diagrams rendered read-only with a `Remove this diagram` button. There is no diagram editor.

### Save states

`SaveStatus` is always visible once anything has happened, announced with `role="status"` and
`aria-live="polite"` so a screen reader reports a save without losing the caret:

| State | Rendering |
|---|---|
| `idle` | Nothing |
| `unsaved` | Amber "Unsaved changes" |
| `saving` | A spinner and grey "Saving…" |
| `saved` | A green tick and "Saved" |
| `error` | A red `!` and the specific message |

Closing the tab or reloading while dirty triggers the browser's own unload warning. Leaving
inside the app (links, buttons, Back) saves a draft first; an approved lesson is not saved
this way, and the teacher is asked whether to leave without saving.

**Save errors.**

- *Version conflict* (`conflict`): "This lesson changed elsewhere. Reload to see the newer
  version." The save is refused rather than overwriting what was stored first.
- *Offline* (`offline`): "You are offline. Your changes are still here; save again when you
  reconnect." Nothing is lost.
- *Anything else*: the server's safe message.

**Load problem that is not fatal.** If the stored body fails `LessonBodySchema`, the editor
keeps the title, loads an empty body and shows an amber callout: "This lesson could not be read
fully. Its sections may need rewriting." A fatal load failure instead shows a danger callout and
a `Try again` button.

### Approving

`Approve` sends `status: 'approved'` with the current title and body in one `PATCH`. The badge
turns green and the button becomes `Return to draft`. Approval matters beyond the badge: only
approved material can reach a class or be published into the resource library. A save also
refreshes the copy downloaded on this device, or removes it if the lesson is no longer
approved.

### Approving and publishing a quiz

A quiz saved from the assistant stays a **draft**; the primary button is `Check and
approve`. In the quiz editor, approving runs the structural checks, and later changes to an
approved quiz must pass them to be saved. An approved quiz has `Publish to library` and
`Print answer key` (`/print/answers/:quizId`, the owner's sheet, marked "Do not hand
out"). Leaving with unsaved changes asks first.

### Regenerating a single section

1. `Rewrite` on a section opens a dialog titled "Rewrite <section label>".
2. The dialog states the guarantee plainly: "Only this section will change. Everything you have
   written in the other sections stays exactly as it is."
3. An optional instruction textarea (≤500 chars): "For example: make the practice easier, or add
   a second worked example."
4. `Cancel` closes; `Rewrite this section` submits. The dialog traps Tab, closes on Escape, and
   returns focus to the `Rewrite` button that opened it.
5. **Loading.** The dialog button and the section's own `Rewrite` button both show spinners.
6. **Success.** `POST /api/ai/regenerate` returns one section object. Only
   `sections[kind]` is replaced in local state; every other section object is reused by
   reference. The lesson is marked unsaved and an info callout appears: "<Section> was rewritten.
   Your other sections are unchanged." The teacher still has to `Save`.
7. **Quota exhausted.** "Today's AI allowance is used up. You can still edit this section
   yourself." The section is untouched.
8. **Any other failure.** The server's message in the same notice slot; the section is untouched.
9. The request fingerprint includes the section's current revision, so "rewrite again after an
   edit" is a genuinely new request rather than a replay of the previous answer. Teacher-only
   sections are excluded from the context sent to the provider.

### Printing

`Print` calls `window.print()` on the editor. `print.css` hides the header, sidebar, tab bar and
every button, and avoids breaking inside a card or a section. The pupil worksheet is a separate
route (journey 7).

---

## 6. Save a lesson for offline, then open it in airplane mode

[src/lib/offline.ts](../src/lib/offline.ts), [src/screens/Downloads.tsx](../src/screens/Downloads.tsx).

### Saving

1. In the editor, `Save for offline`. The button is disabled when the device is offline and
   nothing is downloaded yet.
2. **Loading.** The button spins while the presentation payload and the approved quiz linked
   to this lesson are fetched, then that quiz's presentation and its answers. An unapproved
   quiz is left out, and the notice says so.
3. The bundle is written to IndexedDB under per-account keys `${userId}:${kind}:${id}`: the
   presentation, the quiz presentation, and the answers under a *separate* record kind, so the
   Class Mode read path (which reads `quiz`, never `quiz_answers`) cannot surface an answer by
   accident.
4. **Verification.** Every part is read back before the manifest entry is marked `ready`. A
   quota error or an eviction mid-write would otherwise leave a lesson that claims to be ready
   and opens blank in front of a class.
5. **Success.** The badge `Ready offline` appears and an info callout says: "Ready offline. This
   lesson opens in Class Mode without a connection."
6. **Partial.** "The download did not complete. Try again when you have a steadier connection."
   Downloads lists the entry with an amber `Out of date or incomplete` badge.
7. **Failure.** The error message in the same notice slot.
8. The button becomes `Remove download`; pressing it deletes the presentation, quiz, answers and
   manifest entry and reports "Removed from this device."

### Downloads

- **Unsupported.** When IndexedDB cannot be opened at all: the heading and an amber callout —
  "This browser will not let LessonWell store lessons on the device. Private browsing usually
  blocks it. The app still works normally while you have a connection." Nothing else renders.
- **Loading.** A card of `SkeletonLines count={3}`.
- **Offline.** An info callout: "You are offline. Everything listed below opens; anything not
  listed needs a connection."
- **Storage line.** "This device has used X of about Y available to LessonWell", omitted when
  the browser gives no estimate.
- **Empty.** `EmptyState` — "Nothing saved offline yet" / "Open a lesson and choose Save for
  offline. It will then open in Class Mode with no connection — useful when the classroom has no
  signal." with a primary `Go to the planner`.
- **Populated.** One row per lesson: title, the period date, the size, "· includes a quiz", a
  `Ready offline` or `Out of date or incomplete` badge, and `Open` (straight into Class Mode) and `Remove`.
  A `Remove all` button appears in the header when anything is held and reports "All downloads
  removed from this device."
- A standing info callout explains that downloads belong to the account that saved them and go
  on sign-out, and that a suspended teacher's already-downloaded lessons stay readable offline
  until the next sign-in.
- **With a connection**, held copies are checked against the server; any no longer available
  or approved are removed, and a notice names them.

### Airplane mode

1. The device goes offline; the shell's offline banner appears.
2. If the app is started like this, it opens on Downloads (section 0). A `/class/:id` deep
   link also works: the service worker serves the cached shell and the client router takes
   over.
3. `Open` → Class Mode reads the IndexedDB copy immediately, with no network attempt, and badges
   it `Offline copy`.
4. Paging, the language toggle and the keyboard controls all behave identically to the online
   case, because they operate on the same payload shape.
5. `Reveal answer` reads the separately stored answers record (journey 8).
6. A lesson that was *not* downloaded shows the "not saved on this phone" message with `Back
   to Today`.
7. Anything that needs the network — the assistant, saving, Resources, Review, Administration —
   fails fast with code `offline` and its screen's own offline message. Nothing hangs waiting
   for a timeout.

**Account hygiene.** Signing out releases this device's reminder subscription and clears that
account's records *before* the session is dropped, and a change of signed-in user clears the
previous account's records before any screen renders. Sign-out always ends the session on
this device, even with no connection. A session that merely expires or is refused does not
delete downloads.

---

## 7. Print a pupil worksheet

[src/screens/WorksheetPrint.tsx](../src/screens/WorksheetPrint.tsx), route
`/print/worksheet/:lessonId`, rendered full screen with no shell.

1. **Loading.** `Loading` labelled "Preparing the worksheet".
2. The screen fetches the presentation payload — the same answer-free object Class Mode uses. On
   failure it falls back to the device copy; if that is absent too, a danger callout: "Could not
   load this worksheet."
3. **On screen.** A `no-print` row with a primary `Print this worksheet` and the note: "This page
   contains no answers. Print an answer key from the quiz itself, under Quizzes."
4. The title, the `Explanation` section if present, then `Practice` as a numbered list. Each
   practice item renders English then Telugu, each followed by an `.answer-space` ruled line that
   appears only in print.
5. **Empty.** A lesson with no practice section shows an info callout: "This lesson has no
   practice section yet, so there is nothing to print as a worksheet."
6. **In print.** A `print-header` with the lesson title and "Name: ____ Date: ____", a
   `print-footer` with "<title> — worksheet", every button hidden, and diagrams capped at 70%
   width. Answer safety is not a stylesheet rule: the payload has no answer field in it.

The answer key is a separate screen reached from the quiz editor
([src/screens/AnswerKeyPrint.tsx](../src/screens/AnswerKeyPrint.tsx)).

---

## 8. Run a quiz in Class Mode and reveal an answer

[src/screens/ClassMode.tsx](../src/screens/ClassMode.tsx).

1. The teacher is on a section stage. The bar shows `Add quiz` while no quiz is loaded.
2. `Add quiz` asks the server first for an **approved** quiz linked to this lesson, and uses
   the device copy only when the server cannot be asked. The stage jumps to question 1.
   - Otherwise a notice says why: not approved, none attached, no signal and nothing saved,
     or the request failed.
3. The progress counter now covers sections plus questions, and the keyboard pages through both:
   advancing past the last section moves to question 1, and going back from question 1 returns
   to the last section.
4. **A question stage.** "Question N" as the heading, the prompt in the selected language(s),
   diagrams, and the choices as a letter-numbered list (`<ol type="A">`).
5. **Reveal.** A large primary `Reveal answer` appears only when `hasAnswer` is true — that is,
   only when a usable key exists. It is `no-print`.
6. Pressing it is the only path by which an answer enters the component. Until then the answer
   has not been loaded at all.
   - The answers come from the same place as the questions: the server, or the separately
     stored `quiz_answers` record. One may stand in for the other only if the questions are
     identical.
7. **Revealed.** A bordered green panel showing whichever parts the key holds: `Answer:` with the
   correct choice's text, `Expected:` with the expected answer, and the rationale as plain text.
   The reveal is per question and remembered for the rest of the session, so paging back and
   forth does not re-fetch or re-hide it.
8. **Not available.** A notice says the answer could not be fetched, or is not saved on this
   phone, and the question can be tried again.

**Recording the result.** `POST /api/quiz-results` exists and validates class-level aggregates
against the number of pupils present, but **no screen writes it**. See journey 9.

---

## 9. Record a class result and carry a topic forward

**This journey is not implemented in the user interface.** It is documented here as a gap, not
as a flow, because the Review screen depends on it.

What exists:

- `POST /api/class-logs` with `CreateClassLogSchema` — what was taught, what worked, common
  mistakes, next step ([shared/api.ts](../shared/api.ts),
  [worker/routes/work.ts](../worker/routes/work.ts)).
- `POST /api/quiz-results` with `RecordQuizResultSchema` — pupils present, optional class
  average, optional per-question correct/incorrect counts, validated so aggregates cannot exceed
  the roll ([worker/routes/quizzes.ts](../worker/routes/quizzes.ts)).
- `POST /api/carry-forward` with `CarryForwardSchema` — topic, from-date, to-date, to-period and
  a reason of `not_covered`, `ran_out_of_time`, `class_cancelled` or `needs_revision`
  ([worker/routes/lessons.ts](../worker/routes/lessons.ts)). A carry-forward is deliberately an
  explicit record rather than a queue remap, so the original date and the reason survive
  ([docs/REFERENCES.md](REFERENCES.md) §2).
- `GET /api/review` which reads all three and builds coverage, results and evidence-linked
  suggestions.

What a teacher can do today, on [src/screens/Review.tsx](../src/screens/Review.tsx):

1. **Loading.** A card of `SkeletonLines count={5}` while the review and subject list load.
2. **Week navigation.** `‹ Previous`, `This week`, `Next ›`, with the Monday-to-Sunday range
   shown under the heading. A ghost `Export results as CSV` downloads
   `results-<from>-to-<to>.csv`.
3. **Empty** — which is what a teacher sees in practice, because nothing can write the
   underlying records from the UI: `EmptyState` — "No data for this week yet" / "Once you record
   what you taught and any class results, this page shows syllabus coverage, recurring mistakes,
   and what is worth revisiting — each one linked to the record it came from." The action is the
   advice "Record a class log after your next lesson."
4. **Error.** A danger callout: "Could not load the review."
5. **With data.** Three cards:
   - *Syllabus coverage* — subject, taught, of total. Both numbers always, never a bare
     percentage. "No syllabus topics have been added yet." when there are none.
   - *Class results* — date, pupils present, class average, with a missing average shown as
     `Not recorded` rather than zero. "No quiz results recorded this week." when there are none.
   - *Worth revisiting* — one card per suggestion with a badge for its kind (amber for
     `low quiz average`), the reason in plain words, and the line "Based on N <record type>s."
     so the teacher can check the claim. Nothing on this screen rates the teacher.
6. `Make a task` on a suggestion creates a `follow_up` task titled "Revision: <reason>", due in
   seven days, noted "Created from the weekly review.", and reports "Added to your tasks." in a
   success callout, or the failure message.
7. **Offline.** The review needs a connection; the load fails with the danger callout and the
   shell banner explains why.

---

## 10. Set up the timetable

### Add a recurring period

In Planner, select **Add a period → Repeat weekly**. Choose the subject and
class and enter the time once. **Use school days** selects the workspace's
configured teaching days, and the weekday checkboxes allow changes. Confirm
the start date and preview before saving. For example, **Add 6 weekly periods**
saves Monday–Saturday Maths at 9:00–9:45 am in one operation.

If a selected weekday has a recurring clash, the form keeps its values, shows
the conflicting day and time, and saves no rows. The teacher can adjust the
time or deselect that day and try again. Individual occurrences still use
**Change period** for moves or cancellations. **One-off** in the same
form adds a single date, prefilled when opened from that day's panel.

### Import a timetable spreadsheet

[src/screens/Planner.tsx](../src/screens/Planner.tsx) plus
[worker/routes/imports.ts](../worker/routes/imports.ts).

1. Planner → `Import a timetable` opens a dialog (focus trapped, Escape closes, focus restored).
2. **Before a file is chosen.** "Use the LessonWell template so the columns are recognised.
   Nothing is written until you review the rows and confirm." A ghost
   `Download the template` fetches `GET /api/imports/timetable/template`. A file input accepting
   `.xlsx`, `.csv` and `text/csv`, with the hint "Excel (.xlsx) or CSV, up to 2 MB."
3. **Reading.** Choosing a file posts it straight to
   `POST /api/imports/timetable/preview`. "Reading the file…" appears while it runs.
   The reader is a purpose-built `.xlsx` reader over `fflate` with hard bounds on entry count,
   decompressed size and cell count.
4. **Read failure.** The dialog stays on the file step and an info callout on the Planner shows
   the message, for example "Could not read that file."
5. **Preview.** A callout summarising "N of M rows will be imported", plus " K already exist and
   will be skipped." and " E have problems." when either applies — amber when there are errors,
   info otherwise. Then a scrollable table of the first 60 rows (with "Showing the first 60
   rows." beneath when there are more): row number; the period as `day start–end` with
   `subject · Grade grade+section`; and a status —
   - `Will import` (green), plus "Creates subject, class" naming every entity the row would
     create, so nothing is auto-created invisibly;
   - `Already present` (neutral) for a duplicate;
   - `Problem` (red) with every validation error listed.
6. **Confirming.** The footer offers `Choose a different file` (which clears the preview) and a
   primary `Import N rows`, disabled when no row is valid. The commit sends the stored
   `previewId` and the row numbers of the valid rows — the preview was parsed and stored
   server-side, so the rows the teacher approved are exactly the rows written and a second
   upload cannot be swapped in between the steps.
7. **Loading.** The import button spins.
8. **Success.** The dialog's preview clears and the Planner shows an info callout built from the
   server's counts: "Imported N periods, created X subjects, created Y classes, skipped Z
   already present." The week reloads.
9. **Idempotency.** Resolve-or-create runs subject → class → slot, and each slot carries a
   natural key with a unique constraint behind it. Re-running the identical file therefore
   creates nothing: every row is counted as skipped. A row that loses a concurrent insert is also
   counted as skipped rather than erroring. The stored preview row is deleted after a successful
   commit, so the same `previewId` cannot be committed twice.
10. **Failure.** "The import failed." in the same callout; nothing partial is reported as
    success.
11. **Offline.** The upload fails before it is sent; the callout carries the message and the
    shell banner is showing.

**Exporting.** `Export timetable` downloads `lessonwell-timetable.xlsx` from
`GET /api/exports/timetable` via a temporary anchor; the object URL is revoked after ten
seconds so a slow browser does not have the download cancelled underneath it.

---

## 11. Share a resource, and what a colleague can and cannot see

[src/screens/Resources.tsx](../src/screens/Resources.tsx),
[worker/routes/resources.ts](../worker/routes/resources.ts).

### Sharing

1. Resources → a filter card: `Show` (`Mine and shared` / `Only mine`), `Subject`
   (`All subjects` by default) and a `Search` field on the title. Changing any of them reloads.
2. **Loading.** A card of `SkeletonLines count={4}`.
3. **Empty.** `EmptyState` — "The library is empty" / "Approved lessons and quizzes you publish
   appear here, along with anything a colleague shares with the school. You can also save useful
   links." with a primary `Create a lesson`.
4. **Error.** A danger callout: "Could not load the library."
5. **Populated.** One row per resource: the title, then `kind · Grade n · shared by a colleague`
   where applicable; a `Shared` info badge; `Open link` for a link resource (opening in a new tab
   with `rel="noopener noreferrer"`); `Open` for anything with a lesson or quiz; and, **only on your
   own** resources, `Share with school` or `Stop sharing`.
6. `Share with school` posts to `/api/resources/:id/share`; `Stop sharing` deletes the same
   path. Either way the list reloads so the badge is never stale. A failure shows "Could not
   change sharing."
7. `Add a link` opens a dialog with a title and a web address (hint: "Only http and https links
   can be saved."). `Save link` is disabled until both are filled. The server rejects any other
   scheme with a field error rather than relying on the client to render it inertly. A failure
   shows "Could not save the link."

### What the colleague sees

- **Can see:** the shared resource in their own library under `Mine and shared`, labelled
  "shared by a colleague", with no `Share` / `Stop sharing` control (it is not theirs), and the
  lesson or link it points at.
- **Cannot see:** anything not explicitly shared. Sharing a lesson shares the lesson only — it
  never implies the owner's class logs, class results, tasks, notes or downloads.
- **Cannot see:** draft or archived material. Publishing and sharing require approval, and
  the database hides an already shared entry and its content while the material is not
  approved (migration `0038`). Approving it again brings it back.
- **Cannot see:** another teacher's resources in `Only mine`, which filters by owner, and cannot
  reach unshared rows at all under `all` — the broader scopes rely on row-level security, which
  exposes the caller's own rows plus explicitly shared ones.
- **Withdrawal is immediate.** `Stop sharing` deletes the share row, and the next load no longer
  returns it to the colleague.

---

## 12. Suspend a teacher, and what they experience

### The Super Admin's side

[src/screens/Admin.tsx](../src/screens/Admin.tsx), at `/office`.

1. `Teachers` → an `active` row's action is `Suspend`.
2. A dialog titled "Suspend this teacher?" states the consequence: "They lose access
   immediately, including any session they already have open. Their lessons and notes are kept
   and return if you reactivate them." A `Reason (recorded in the audit log)` field follows.
3. `Cancel` closes. The danger `Suspend` button submits
   `PATCH /api/admin/teachers/:id/status`.
4. **Loading.** The button spins.
5. **Success.** The roster reloads, the status badge turns red, the reason is shown beneath it,
   and an info callout reports: "Suspended. Their access stops on their very next request, even
   if they are already signed in."
6. **Failure.** "Could not change the status."
7. **Reactivating.** A `suspended` row's action is `Reactivate`, which reports "Reactivated.
   Access is restored immediately."
8. The action and its reason are written to the append-only audit log, which the `Audit log`
   panel shows as when / action / target / outcome and states cannot be edited or removed from
   inside the app.

### The suspended teacher's side

1. Their next API request — including the `GET /api/me` the app makes on load — is refused with
   `account_suspended` (HTTP 403). An already-open session does not survive; nothing is cached
   that would let it continue.
2. The shell drops to the `suspended` phase, replacing the entire app with: the heading "Your
   account is suspended", an amber callout — "Your access to this school workspace has been
   paused. Please contact your school administrator. Lessons downloaded to this device cannot
   be opened while the account is suspended." — and a `Sign out` button.
3. No navigation, no Today, no editor, no Administration.
4. **Reminders stop too.** The reminder sweep excludes a suspended teacher's subscriptions
   through the membership join, so suspension silences notifications as well as access
   ([worker/scheduled.ts](../worker/scheduled.ts)).
5. **Offline nuance, stated honestly in the UI.** The suspension takes effect on the next
   *request*. A device that is offline makes no request, so lessons already in IndexedDB remain
   readable until the app reaches the server or the teacher signs out — which is why the
   Downloads screen says so rather than implying a remote wipe.
6. **Signing out** clears every download for that account before the session is dropped, so
   nothing of theirs is left on a shared phone.
7. **Reactivation** restores access on the next load, with their lessons, notes and tasks
   intact. Their downloads are gone if they signed out.

### A related phase

A signed-in account that belongs to no workspace gets the `not_a_member` screen: "No workspace
found", the advice to ask an administrator to invite the address, and `Sign out`.

---

## 13. Keyboard interactions, collected

| Where | Keys |
|---|---|
| Class Mode | `→`, `PageDown`, `Space` — next stage; `←`, `PageUp` — previous stage; `Escape` — leave Class Mode and return to the lesson editor. The navigation keys call `preventDefault()`, so `Space` does not also scroll the stage. Arrow and page keys mean an ordinary presenter remote works. |
| Any dialog (import, rewrite, invite, suspend, add link) | `Tab` and `Shift+Tab` cycle within the dialog, wrapping at both ends; `Escape` closes it; focus starts on the first focusable control and returns to whatever opened the dialog on close. The page behind does not scroll while a dialog is open. |
| Forms | A real `<form>` wraps sign-in, so `Enter` submits and the browser offers autofill. |
| Everywhere | `Tab` reaches the skip link first, which reveals itself on focus and jumps to `#main`. Every interactive element keeps a visible 3px focus ring under `:focus-visible`; it is never removed. |
| Links | `Link` renders a real anchor, so middle-click, Ctrl/Cmd-click and "open in new tab" behave normally; only a plain left click is intercepted for client-side navigation. |

---

## 14. State vocabulary used across every journey

Consistency is the point of having a shared component set, so these behave identically wherever
they appear ([src/components/ui.tsx](../src/components/ui.tsx)).

| State | Component | Behaviour |
|---|---|---|
| Loading, inline | `Loading` | A spinner and "<label>…" inside `role="status" aria-live="polite"` |
| Loading, content shape | `SkeletonLines` | Shimmer bars of decreasing width, `aria-hidden` so nothing is announced |
| Loading, a control | `Button loading` | Shows a spinner, sets `aria-busy`, and stays disabled so a second tap cannot double-submit |
| Empty | `EmptyState` | A dashed card with a title, body (capped at 52 characters wide) and a **required** action — a dead end cannot be built by forgetting it |
| Error, blocking | `ErrorState` | A danger callout with `role="alert"` and an optional `Try again` |
| Error, inline on a field | `field-error` | Red text with `role="alert"`, wired to the input through `aria-describedby`, with `aria-invalid` on the control |
| Notice | `Callout` | Four tones (info, warning, danger, success); danger carries `role="alert"` |
| Status | `Badge` | Six tones; used for lesson status, download readiness, roster status and import row outcomes |
| Save | `SaveStatus` | `unsaved` / `saving` / `saved` / `error`, announced politely |
| Offline, global | The shell banner | `role="status"`, amber, naming what still works |
| Offline, per screen | A `Callout` | Each screen says what it specifically can and cannot do offline |
| Modal | `Dialog` | `role="dialog"`, `aria-modal`, labelled by its title, focus-trapped, Escape to close, focus restored, backdrop click closes |
