# LessonWell — Product Requirements

This document describes what the code in this repository actually does. Where a capability
is absent, it is listed under [Non-goals](#8-non-goals) or [Open questions](#12-open-questions)
rather than described as if it existed. Nothing here asserts that any test or check has been
run; that is the job of the verification notes.

The design choices behind Today, Class Mode and the assistant were informed by four
open-source projects; the review of each, and the reuse position taken, is recorded in
[docs/REFERENCES.md](REFERENCES.md) and is not repeated here.

---

## 1. Product overview

LessonWell is a private, invite-only workspace for school teachers. A teacher uses it to plan
their week, draft and edit teaching material, teach from a saved lesson on a projector, keep
track of school work, and decide what is worth revisiting.

It is a React single-page application served as an installable PWA from a Cloudflare Worker,
with Supabase (Postgres, Auth, Storage) behind it. The shell, navigation and route table are
in [src/App.tsx](../src/App.tsx); the Worker API is in [worker/index.ts](../worker/index.ts) and
[worker/routes/](../worker/routes/). Deployment configuration, including the single origin that
serves both the app and `/api`, is in [wrangler.jsonc](../wrangler.jsonc).

Three properties shape the product:

- **Every school subject works without code changes.** A subject is a row
  ([`CreateSubjectSchema`](../shared/api.ts)), and a teacher can create a private one from the
  onboarding wizard. A lesson is the same eight-section document whatever the subject
  ([shared/lesson.ts](../shared/lesson.ts)), so a subject a teacher invents today uses the same
  editor, validator, presentation projection, printer and offline path as Maths. There is no
  per-subject branch anywhere in the code.
- **Output language is independent of subject.** The languages are `en`, `te` and `both`
  ([shared/constants.ts](../shared/constants.ts)). Every piece of lesson text is a
  `BilingualText` pair, so a Science lesson can be written in Telugu, in English, or in both
  side by side.
- **Classroom-safe content is enforced in the data layer, not in CSS.**
  [shared/present.ts](../shared/present.ts) builds the projector payload from an allowlist of
  section kinds; teacher notes, assessment guidance and quiz answers have no field to live in.
  Class Mode and the printable worksheet render only that payload.

Launch configuration: one school workspace, one Super Admin, one invited teacher, with the
data model and roster screens already built for more teachers later.

---

## 2. Problem

A teacher who teaches several subjects across several classes carries most of the day in their
head or across disconnected tools: a paper timetable, a WhatsApp message about a cancelled
period, a notebook of what each class actually covered, textbook photocopies, and a separate
file of worksheets. The consequences visible in the code's design:

- **"What is next, and is it ready?" is hard to answer in the two minutes between periods.**
  The timetable, the lesson and its readiness live in different places.
- **Preparation work is repeated.** Material drafted for one class is not easy to find again,
  reuse, or share with the colleague teaching the parallel section.
- **Bilingual material doubles the work.** Producing the same explanation in English and
  Telugu by hand, and keeping the two aligned, is slow.
- **Classrooms lose connectivity.** A lesson that only exists on a server is unusable when the
  room has no signal, which is exactly when the teacher needs it.
- **Generated material cannot be trusted blindly.** A draft that silently invents a textbook
  citation, or that quietly replaces a teacher's own rewritten explanation, is worse than no
  draft at all.
- **Budget is zero.** The school cannot pay for software, so the product has to stay inside
  free tiers and degrade honestly when a free allowance runs out.

---

## 3. Goals

1. **Answer "what now" in one glance.** Today shows the current or next period, its phase, and
   one control that either opens Class Mode or starts planning
   ([src/screens/Today.tsx](../src/screens/Today.tsx)).
2. **Get from a planner period to a usable draft in one short form.** The assistant pre-fills
   subject, class, period and date from the URL when it is opened from a period
   ([src/screens/Assistant.tsx](../src/screens/Assistant.tsx)).
3. **Keep the teacher in control of generated material.** Nothing generated is stored until
   the teacher saves it; nothing reaches a class until the teacher approves it; regenerating
   one section cannot touch another ([worker/routes/ai.ts](../worker/routes/ai.ts),
   [src/screens/LessonEditor.tsx](../src/screens/LessonEditor.tsx)).
4. **Work offline for downloaded lessons.** A lesson the teacher explicitly saved opens in
   Class Mode with no connection, including its quiz and its answer key
   ([src/lib/offline.ts](../src/lib/offline.ts)).
5. **Support any subject and either language without configuration work.**
6. **Never surprise the teacher with cost or with a disappearing feature.** AI is capped per
   teacher and per school, the cap is shown before the teacher types, and when it is reached
   the rest of the product keeps working.
7. **Keep the workspace private.** Invite-only, no public registration, `noindex` on the
   document ([index.html](../index.html)), and a service worker that never caches an
   authenticated response ([src/sw.ts](../src/sw.ts)).

---

## 4. Target users

### 4.1 Super Admin (the school owner)

One person, created by a command the owner runs on their own machine
([scripts/bootstrap-super-admin.mjs](../scripts/bootstrap-super-admin.mjs)). There is no endpoint
in the deployed application that can create a Super Admin.

They are also a teacher and use the whole app; the administration area is extra.

| Need | Pain point the code addresses |
|---|---|
| Add a colleague without an IT department | `Invite a teacher` creates the membership first and reports honestly whether an email was actually sent ([worker/routes/admin.ts](../worker/routes/admin.ts)) |
| Remove access quickly when someone leaves | Suspend takes effect on the suspended teacher's next request, including an already-open session ([worker/auth.ts](../worker/auth.ts)) |
| Not get a surprise bill | AI limits are editable ceilings, and the Administration screen states plainly that nothing falls back to a paid provider |
| Know what changed | An append-only audit log of administrative actions, readable in the app and not editable from it |
| Set the school's calendar shape | School name, IANA timezone, teaching days and default language in one panel ([src/screens/Admin.tsx](../src/screens/Admin.tsx)) |

### 4.2 Teacher

The everyday user. Teaches several subjects and classes, works mostly on a phone, prepares in
the evening, teaches from a projector or a blackboard.

| Need | Pain point the code addresses |
|---|---|
| Know the next period and whether it is ready | The Today card shows phase (`Now` / `Starting soon` / `Next period`), the time, the room and a `Ready` or `Draft` badge |
| Not lose work | The lesson editor shows `Unsaved changes` / `Saving…` / `Saved` / an error, warns before an unload, and reports a version conflict rather than overwriting |
| A first draft, not a blank page | One form produces an eight-section draft the teacher edits; the draft is not saved until they choose to save it |
| Fix one part without redoing the rest | `Rewrite` sends one section key and writes back one section |
| Bilingual material side by side | `Show: Both` renders English and Telugu as paired columns above 760px |
| Teach without signal | `Save for offline` writes the presentation, the quiz and the answers into account-scoped IndexedDB and verifies them by reading them back |
| Not show the class the answer key | The projector payload has no field that could hold one; reveal is a separate action the teacher presses |
| Hand out a worksheet safely | The printable worksheet is its own route rendering the answer-free payload |
| Remember school work | Tasks with categories and due dates, surfaced on Today when due |
| Decide what to revisit | The weekly review shows coverage and results with denominators, and names the records each suggestion came from |

---

## 5. User stories

**Super Admin**

- S1. As a Super Admin I bootstrap the workspace from my own machine so that no deployed
  endpoint can mint an administrator.
- S2. As a Super Admin I invite a teacher by email and name, and I am told whether the email
  was sent so I can pass the link on myself if it was not.
- S3. As a Super Admin I revoke an invitation that has not been accepted.
- S4. As a Super Admin I suspend a teacher with a recorded reason, and reactivate them later
  with their material intact.
- S5. As a Super Admin I set the school name, timezone, teaching days and default language.
- S6. As a Super Admin I lower the daily AI ceilings per teacher and for the school.
- S7. As a Super Admin I read the audit log and the last 30 days of AI usage.

**Teacher**

- T1. As a teacher signing in for the first time I complete a four-step wizard (my name and
  language, subjects, one class, one period) and land on a Today screen that is not empty.
- T2. As a teacher I add a subject my school's list does not have, and use it everywhere.
- T3. As a teacher I open Today and see my current or next period with one primary action.
- T4. As a teacher I import my week from a spreadsheet, review every row, and confirm.
- T5. As a teacher I export my timetable as a spreadsheet.
- T6. As a teacher I ask the assistant for a lesson draft, a quiz or a worksheet, or just a
  question, and I see my remaining allowance before I type.
- T7. As a teacher I see what the assistant had to assume, so I can correct it or supply the
  real material.
- T8. As a teacher I save a draft, edit any section, and approve it when it is ready.
- T9. As a teacher I rewrite one section with an optional instruction and keep my edits to the
  others.
- T10. As a teacher I save a lesson onto this device and see that it is `Ready offline`.
- T11. As a teacher I open Class Mode and page through the lesson with arrow keys, page keys or
  a presenter remote, and leave with Escape.
- T12. As a teacher I attach a quiz in Class Mode, show a question, and reveal the answer when
  I choose to.
- T13. As a teacher I print a lesson, or print a pupil worksheet that carries no answers.
- T14. As a teacher I keep worksheet preparation, marking, meetings and follow-ups as tasks and
  see them on Today when due.
- T15. As a teacher I review the week's coverage and results and turn a suggestion into a task.
- T16. As a teacher I publish approved material to the library and share it with the school,
  and stop sharing it later.
- T17. As a teacher I save a useful web link in the library.
- T18. As a teacher I turn on a morning reminder at a time I choose, on teaching days only.
- T19. As a teacher I sign out on a shared staffroom phone and my downloads go with me.
- T20. As a teacher I see a quote for the board that does not change when I refresh.

---

## 6. Core features

Each feature below is described from the code that implements it. "Acceptance criteria" are
statements that can be checked against the implementation; they are not claims that checks
were run.

### 6.1 Today

**Purpose.** One screen that answers "what is happening now, is it ready, and what do I need to
prepare". [src/screens/Today.tsx](../src/screens/Today.tsx), served by `GET /api/today`
([worker/routes/schedule.ts](../worker/routes/schedule.ts)).

**User flow.** Open the app → Today loads today and tomorrow as resolved teaching days → the
next-period card appears at the top → tap `Open Class Mode` for an approved lesson,
`Review draft` for a draft, or `Plan this lesson` if there is no lesson attached. Teachers
can resume their most recently updated draft outside the lead card, start in the Assistant,
or open My lessons. The dashboard also shows the full timetable, cancelled periods,
tomorrow’s unprepared periods, tasks and the board quote.

**Inputs.** Nothing the teacher types. The server reads recurring `schedule_slots`,
`period_exceptions`, `calendar_days`, `extra_periods` and attached lessons, and collapses them
through `buildTeachingDay` ([shared/day.ts](../shared/day.ts)). Subject names come from
`GET /api/subjects`.

**Outputs.** The date in the school timezone; a next-period card showing phase, start–end time,
period label, room and a relative "in N min"; a timetable list with `Ready` / `Draft` /
`No lesson` badges; a `Changed or cancelled` group; a `To prepare for tomorrow` list; a quote;
up to five due tasks.

**Acceptance criteria.**

- Phase is derived, never stored: `resolvePeriodPhase` returns `upcoming`, `starting_soon`,
  `in_progress` or `finished` from the period times and the school timezone.
- The relative label stays current without a reload: a 60-second interval re-renders the
  screen.
- A timetable row with a lesson opens `/lessons/:id`. A row without a lesson opens Planner
  with the period selected and a direct draft action. From that action or Today’s tomorrow list,
  the Assistant opens with `subject`, `class`, `period` and `date` pre-filled in the query string.
- Cancelled periods are listed separately, struck through, with the exception kind as a badge,
  and are excluded from `periods`.
- A whole-day holiday or non-teaching day shows the calendar label and the statement that no
  classes are scheduled.
- The quote is chosen deterministically from the date (`YYYYMMDD % rows.length`), so refreshing
  does not change it.
- The quote respects the teacher's language: English, Telugu or both.

**Edge cases.**

- *No periods at all*: an empty state with `Set up your timetable`, linking to the planner.
- *Every period finished*: a card saying so, plus tomorrow's first start time if there is one.
- *Load fails*: `ErrorState` with `Try again`.
- *Load fails while offline*: the message points at Downloads and an `Open downloaded lessons`
  button is added. The API client throws code `offline` before any fetch when
  `navigator.onLine` is false ([src/lib/api.ts](../src/lib/api.ts)).
- *A period has no matching subject row*: the title falls back to "Lesson".

### 6.2 Planner and syllabus

**Purpose.** See and fill a week, and get a whole timetable in from a spreadsheet.
[src/screens/Planner.tsx](../src/screens/Planner.tsx), `GET /api/schedule?from&to`.

**User flow.** Open Planner → the current week (Monday-anchored) → move by `‹ Previous`,
`This week`, `Next ›` → tap a period to open its lesson, or to start a draft for it →
`Import a timetable` or `Export timetable`.

**Inputs.** A week anchor date, taken from `?date=` when the planner is opened from Today.
Optionally an `.xlsx` or `.csv` upload.

**Outputs.** Six day columns on desktop (a vertical list on phones), each with the day label, a
calendar-day badge where one applies, and its periods with the lesson title or `Plan it`. An
`.xlsx` timetable export.

**Acceptance criteria.**

- Desktop (≥900px) shows the week as six columns; phones show days stacked.
- A day that is a holiday or non-teaching day is visually distinct and shows its label.
- A period carrying a `moved` exception shows "Moved from <original date>".
- An entirely empty week shows an empty state whose action is the import dialog.
- The server rejects a range longer than 120 days.

**Edge cases.**

- The screen slices to the first six days of the returned week, so a seventh day is not shown
  in the grid.
- Syllabus topics are read-only from this screen: topics are created through
  `POST /api/topics` and consumed by the assistant's "Topic from your syllabus" selector; there
  is no syllabus editor screen.

### 6.3 Teaching assistant

**Purpose.** Produce a first draft fast, and never pretend to be more certain than it is.
[src/screens/Assistant.tsx](../src/screens/Assistant.tsx), `POST /api/ai/generate`
([worker/routes/ai.ts](../worker/routes/ai.ts)).

**User flow.** Open the assistant (from the tab bar, or from a period with everything
pre-filled) → remaining allowance is shown at the top → pick a mode → subject, class, syllabus
topic or free-text topic, language, minutes, optional pasted material → `Create a draft` →
read the assumptions and the draft → `Save and edit`, or `Try again`.

**Inputs.** Mode (`Explain a Topic`, `Generate a Quiz`, `Create a Worksheet`,
`Ask a Question`), subject id, optional class id, optional topic id or free text (≤200 chars),
language, 5–240 minutes, optional pasted material (≤4000 chars), a question for `ask` mode
(≤1000 chars), and an idempotency key.

**Outputs.** For `explain` and `worksheet`, an eight-section `LessonBody` draft with a title,
`assumptions[]` and `sources[]`. For `ask`, a bilingual answer with assumptions. A quota
snapshot comes back with every response and updates the meter.

**Acceptance criteria.**

- The remaining allowance is shown *before* the teacher types, as "N of M AI requests left
  today" plus the school total, with a meter that turns amber above 75% used and red at zero.
- The generate button is disabled when offline, when no subject is chosen, when the allowance
  is exhausted, or when no provider is configured.
- Nothing is written to the database by generation. The lesson is created only by
  `Save and edit`, which calls `POST /api/lessons`.
- Provenance is set by the server, not claimed by the model: a `teacher_text` source entry
  exists only when the teacher actually pasted material, and the draft says plainly whether it
  was written from supplied material or from general knowledge.
- Assumptions are surfaced above the draft with the advice to check them.
- Every section the model omitted still exists as an empty, teacher-owned section, so the
  editor always renders the full set of eight.
- One idempotency key covers one logical submission: a retry of the same request replays the
  stored answer instead of spending a second unit of quota. A new key is issued only after a
  successful generation.
- The quota reservation happens inside a per-workspace Postgres lock, and usage is recorded
  only for a real provider answer, so a timeout does not consume the allowance
  ([worker/ai/service.ts](../worker/ai/service.ts)).
- Teacher-only sections are never sent to the provider when regenerating
  (`summariseOtherSections` excludes them).

**Edge cases.** Each API error code is turned into advice (`describeAiError`):
`ai_quota_exhausted`, `ai_timeout`, `ai_invalid_output`, `ai_unavailable`,
`feature_not_configured`, `conflict` (a duplicate submission already in flight) and
`rate_limited`.

- *No provider configured*: an informational callout saying lessons can still be written by
  hand, and the button stays disabled.
- *Offline*: a warning that the assistant needs a connection while the editor does not.
- *Allowance exhausted*: a warning naming what still works, and the button is disabled.
- *A diagram the model returned is inconsistent with its own numbers*: that diagram is dropped
  and the rest of the generation is kept, rather than spending another unit of quota on a
  retry ([worker/routes/ai.ts](../worker/routes/ai.ts),
  [shared/diagram.ts](../shared/diagram.ts)).
- `Translate` is implemented at `POST /api/ai/translate` but is filtered out of the mode picker,
  so it has no user interface.
- `Generate a Quiz` returns a `QuizBody` from the server, but the draft panel and `Save and
  edit` both treat the response as a `LessonBody`. See [Open questions](#12-open-questions).

### 6.4 Lesson editor

**Purpose.** The teacher's own document, with honest save state and section-level rewriting.
[src/screens/LessonEditor.tsx](../src/screens/LessonEditor.tsx), route `/lessons/:id`.

**User flow.** Open a lesson → title, status badge, save status, and the action row
(`Save`, `Approve` or `Return to draft`, `Class Mode`, `Print`) → `Show` chooses English,
Telugu or both → `Save for offline` → the eight sections in canonical order, each editable →
`Rewrite` on a section opens a dialog for an optional instruction → `Rewrite this section`.

**Inputs.** Title (≤200 chars), per-section English and Telugu bodies (≤20000 chars each),
bullet points, an optional rewrite instruction (≤500 chars), and the view language.

**Outputs.** A saved lesson with an incremented version; a status of `draft` or `approved`; a
rewritten single section; an offline bundle.

**Acceptance criteria.**

- The eight sections and their order come from `SECTION_ORDER` in
  [shared/lesson.ts](../shared/lesson.ts): objectives, materials, explanation, board examples,
  activity, practice, assessment, teacher notes.
- The two teacher-only sections are `assessment` and `teacher_notes`. Both are labelled
  `Teacher only` and state that they never appear in Class Mode or on a pupil worksheet.
- Section provenance is labelled: `AI written` for `origin: 'ai'`, `AI, you edited` for
  `ai_edited`. Editing an AI section flips it to `ai_edited` (`markEdited`).
- Rewriting one section replaces only `sections[kind]` in local state, and the server response
  contains only that one section. Edits elsewhere are untouched because they are not in the
  write path.
- After a rewrite the screen says which section changed and that the others are unchanged.
- Save status is always visible and honest: `unsaved`, `saving`, `saved`, `error`.
- A save sends `expectedVersion`; a stale version is reported as "This lesson changed
  elsewhere. Reload to see the newer version", never silently overwritten.
- `beforeunload` is intercepted while there are unsaved changes.
- `Rewrite` is disabled offline with the title "Rewriting needs an internet connection".
- Saving while offline keeps the changes in the editor and says to save again on reconnect.

**Edge cases.**

- *A stored body that fails `LessonBodySchema`*: the editor loads an empty body, keeps the
  title, and warns that the lesson could not be read fully — rather than showing a blank error
  page.
- *Allowance exhausted mid-rewrite*: a notice that the section can still be edited by hand.
- *`Remove download`* clears the device copy and says so.
- `Save for offline` is disabled when offline and nothing is downloaded yet.

### 6.5 Assessments and Class Mode

**Purpose.** Project a lesson, and run a quiz where the answer appears only when the teacher
asks for it. [src/screens/ClassMode.tsx](../src/screens/ClassMode.tsx), route `/class/:lessonId`,
full screen with no shell and no navigation.

**User flow.** Open from Today, the lesson editor or Downloads → the first presentable section
fills the screen → page forward with `Next ›`, `→`, `PageDown` or `Space`; back with `‹ Back`,
`←` or `PageUp`; leave with `Exit` or `Escape` → `Add quiz` appends the quiz questions as
further stages → on a question, `Reveal answer` fetches and shows the answer.

**Inputs.** Keyboard, the on-screen bar, and a language toggle that cycles
`Both → English → తెలుగు → Both`.

**Outputs.** One stage at a time: section label, bodies, bullet items and diagrams; or a
question with its prompt, diagrams and lettered choices. A `currentIndex + 1 / totalStages`
counter. A revealed answer in a bordered panel showing the correct choice, the expected answer
and the rationale, whichever the key holds.

**Acceptance criteria.**

- What is rendered is the presentation payload from `toPresentation`, built from
  `PRESENTABLE_SECTIONS` — the section kinds whose `teacherOnly` flag is false. Teacher notes
  and assessment guidance are not in the object the component receives.
- `PresentationQuestion` has no `answer` field. The reveal is the only path by which an answer
  enters the component, and it runs on the press, never on load.
- `assertNoTeacherContent` is a runtime guard that throws if a payload ever contains `answer`,
  `rationale`, `teacher_notes`, `teacherNotes` or `assessment`.
- Empty sections are dropped so the teacher does not page past blank slides.
- Offline first: when the device is known to be offline, the IndexedDB copy is read immediately
  rather than waiting for a network timeout in front of a class.
- A network failure while online falls back silently to the device copy and shows an
  `Offline copy` badge.
- Escape returns to `/lessons/:id`.
- `Back` is disabled on the first stage and `Next` on the last.
- Quiz results are class-level only: `presentCount`, an optional `averagePercent`, and optional
  per-question correct/incorrect counts. No student identity is modelled anywhere
  ([shared/quiz.ts](../shared/quiz.ts)).
- `validateQuizResult` rejects aggregates that exceed the number of pupils present, so a report
  cannot show 30 of 25.

**Edge cases.**

- *Not downloaded and no connection*: "This lesson is not saved on this device, and there is no
  connection", with a button back to Today.
- *Online fetch fails and nothing is cached*: the equivalent message naming both failures.
- *A lesson with no presentable content*: the title plus "This lesson has no content to present
  yet".
- *The answer is not on the device*: the reveal panel says "The answer is not available on this
  device" instead of failing.
- *Questions with no answer key*: `hasAnswer` is false and no reveal control is shown.
- Quiz attachment is heuristic: `Add quiz` and the offline download both take the first quiz
  from `GET /api/quizzes?scope=mine`, not a quiz linked to this lesson. See
  [Open questions](#12-open-questions).
- There is no quiz authoring screen. Quizzes exist in the data model and the API
  ([worker/routes/quizzes.ts](../worker/routes/quizzes.ts)) and can be drafted by the assistant,
  but nothing in `src/screens/` creates or edits one.

### 6.6 Offline and PWA install

**Purpose.** A lesson the teacher chose to download opens in a classroom with no signal.
[src/lib/offline.ts](../src/lib/offline.ts), [src/sw.ts](../src/sw.ts),
[src/screens/Downloads.tsx](../src/screens/Downloads.tsx).

**User flow.** Open a lesson → `Save for offline` → the presentation, the quiz and the answers
are written to IndexedDB and read back → `Ready offline` → Downloads lists what the device
holds, with sizes and a storage estimate → `Open` goes straight to Class Mode; `Remove` or
`Remove all` clears it.

**Inputs.** A tap. Install is the browser's own install prompt against the manifest in
[vite.config.ts](../vite.config.ts).

**Outputs.** Account-scoped IndexedDB records, a manifest entry per lesson with a `ready` flag
and a size estimate, and an offline banner in the shell when the device goes offline.

**Acceptance criteria.**

- Content lives in IndexedDB, written by the application. The service worker precaches only the
  public app shell and has **no `/api` fetch handler at all**, so an authenticated response
  cannot be cached. This is why the build uses `injectManifest` rather than `generateSW`.
- Every record is keyed `${userId}:${kind}:${id}` and every read filters by the current user, so
  on a shared phone one teacher's query never matches another's records.
- `Ready offline` is verified, not assumed: `saveForOffline` reads every part back and a partial
  download is reported as `Incomplete`.
- Answers are stored under a separate record kind (`quiz_answers`) from the quiz presentation,
  mirroring the server's split, so the Class Mode read path cannot surface them by accident.
- Sign-out clears that account's downloads before the session is dropped, and an account switch
  clears the previous account's downloads before any screen renders
  ([src/lib/app-state.tsx](../src/lib/app-state.tsx)).
- The service worker waits rather than activating, and the app asks before reloading onto a new
  build, so a teacher is not swapped mid-lesson ([src/main.tsx](../src/main.tsx)).
- A deep link such as `/planner` while offline is served the cached shell; the client router
  then renders from IndexedDB.
- Push payloads are generic — no lesson title or class name — so nothing sensitive appears on a
  lock screen.
- The per-account download ceiling is 200 lessons (`LIMITS.offlineLessons`).

**Edge cases.**

- *IndexedDB unavailable* (private browsing, locked-down Android): Downloads says so plainly and
  the app continues to work online.
- *Download did not complete*: "Try again when you have a steadier connection".
- *Storage estimate unavailable*: the usage line is simply not shown.

### 6.7 Quotes and daily practice

**Purpose.** A short piece of text for the board, chosen once per day.

**Implemented.** Active `quotes` rows for the workspace are read by `GET /api/today` and
`GET /api/quotes` ([worker/routes/core.ts](../worker/routes/core.ts)). Today renders the quote in
English, Telugu or both according to the teacher's language, with its attribution, in a
distinct accent-coloured card. Selection is `Number(date) % rows.length`, so it is stable for
the day and does not change on refresh.

**Acceptance criteria.** The quote card is absent entirely when the workspace has no active
quotes. A quote with only one language filled shows only that language.

**Daily practice.** There is no separate daily-practice feature. Practice material lives in the
lesson's `practice` section, which is the section the printable worksheet uses, and in quizzes
run through Class Mode. There is no screen that authors quotes, and no generator that produces
a warm-up quiz for the day — note that Today's empty-state copy mentions "a warm-up quiz",
which overstates what exists. See [Open questions](#12-open-questions).

### 6.8 Reminders

**Purpose.** One optional morning push notification that opens Today.
[src/screens/Settings.tsx](../src/screens/Settings.tsx),
[worker/scheduled.ts](../worker/scheduled.ts), [worker/push/vapid.ts](../worker/push/vapid.ts).

**User flow.** Settings → `Morning reminder` → choose a time → `Turn on morning reminders` →
the browser permission prompt → a push subscription is created and sent to the server →
"A reminder opens Today at HH:MM on your teaching days" → `Turn off reminders` unsubscribes
both locally and on the server.

**Inputs.** A local `HH:MM` time in the school timezone, defaulting to `07:00`.

**Outputs.** A stored subscription (endpoint plus `p256dh` and `auth` keys) and a notification
with a generic title and body.

**Acceptance criteria.**

- Five distinct states are rendered: `unsupported`, `unconfigured`, `denied`, `off`, `on`, and
  each says what still works without reminders.
- The cron runs every 15 minutes; the handler computes the local date and time per workspace and
  treats a reminder as due within a 15-minute window.
- A holiday or non-teaching day in `calendar_days` is skipped, as is a weekday that is not one
  of the school's teaching days.
- Duplicate or retried cron runs cannot double-send: `app_claim_reminder` inserts against a
  unique constraint on (subscription, date) and returns whether this caller won.
- A `404` or `410` from the push service disables the subscription rather than retrying forever.
- A suspended teacher's subscriptions are excluded by the membership join, so suspension
  silences reminders as well as access.
- Housekeeping (`app_prune_ephemeral`) runs on every sweep whether or not push is configured, so
  expired import previews and stale rate-limit rows do not accumulate on a free-tier database.

**Edge cases.** Reminders stay unavailable until all three VAPID values are set
([.dev.vars.example](../.dev.vars.example)); the UI reports `unconfigured` rather than failing.

### 6.9 School tasks

**Purpose.** Keep worksheet preparation, marking, meetings, events and follow-ups in one list
that surfaces on Today. [src/screens/Tasks.tsx](../src/screens/Tasks.tsx).

**User flow.** Tasks → type what needs doing, pick a category, optionally a due date → `Add
task` → the list splits into `To do (n)` and `Done (n)` → tick a checkbox to complete.

**Inputs.** Title (≤200 chars), one of six categories (`worksheet_prep`, `marking`,
`school_event`, `meeting`, `follow_up`, `other`), an optional ISO date.

**Outputs.** A task list, and up to five due-or-overdue tasks on Today.

**Acceptance criteria.** Ticking is optimistic and reverts by reloading if the request fails.
Completed tasks are struck through and capped at the first 20 shown. Today's `Due now` card
reads incomplete tasks due on or before tomorrow, ordered by due date.

**Edge cases.** An empty list shows an empty state explaining the link to Today. `Add task` is
disabled until the title is non-empty.

### 6.10 Class log and weekly review

**Purpose.** Look back over a week, with every figure showing its denominator and every
suggestion naming the evidence behind it. [src/screens/Review.tsx](../src/screens/Review.tsx),
`GET /api/review?from&to` ([worker/routes/work.ts](../worker/routes/work.ts)).

**User flow.** Review → the current Monday-to-Sunday week → move by week → read `Syllabus
coverage`, `Class results` and `Worth revisiting` → `Make a task` turns a suggestion into a
follow-up task due in seven days → `Export results as CSV`.

**Inputs.** A week anchor. The underlying records are class logs, quiz results and
carry-forwards.

**Outputs.** Coverage as taught-and-total per subject; quiz results as date, pupils present and
class average; suggestions with a kind, a reason, and the count and type of supporting records.
A CSV export of class-level results for the range.

**Acceptance criteria.**

- Coverage shows both numbers, never a bare percentage, because "3 of 4" and "30 of 40" read
  very differently.
- A missing class average renders as `Not recorded`, not as zero.
- Nothing on the screen rates the teacher. Suggestions are about topics and classes.
- Each suggestion states how many records of what type support it; the server builds them from
  carry-forwards, low quiz averages and repeated class-log mistakes, attaching an `evidence[]`
  list of record ids.
- A week with no logs and no results shows an empty state rather than an empty table.

**Edge cases and what is missing.** `POST /api/class-logs`, `POST /api/quiz-results` and
`POST /api/carry-forward` all exist and are validated
([shared/api.ts](../shared/api.ts): `CreateClassLogSchema`, `RecordQuizResultSchema`,
`CarryForwardSchema`), but **no screen in `src/screens/` creates any of them**. A teacher
cannot currently record a class log, enter a class result, or carry a topic forward from the
user interface; the review reads records that only the API can write. This is the largest gap
between the API and the screens. See [Open questions](#12-open-questions).

### 6.11 Resource library and sharing

**Purpose.** Find your own approved material again, and let a colleague use it.
[src/screens/Resources.tsx](../src/screens/Resources.tsx),
[worker/routes/resources.ts](../worker/routes/resources.ts).

**User flow.** Resources → filter by `Mine and shared` or `Only mine`, by subject, by title
search → open a lesson, or open a saved link in a new tab → `Share with school` on your own
resource, `Stop sharing` to withdraw it → `Add a link` saves a titled web address.

**Inputs.** Scope, subject filter, free-text title search. For a link: a title (≤200 chars) and
an `http`/`https` URL (≤2000 chars).

**Outputs.** A list of resources with kind, grade, a `Shared` badge, and "shared by a colleague"
on anything that is not yours.

**Acceptance criteria.**

- Only approved material may enter the library: `POST /api/resources/publish` rejects anything
  whose status is not `approved`.
- Sharing is per resource and reversible, and shares with the workspace only.
- Sharing a lesson shares the lesson. It never implies class notes, class logs or results.
- `Share` / `Stop sharing` appears only on resources you own.
- Only `http` and `https` links are accepted, rejected at the server with a field error rather
  than relying on the client to render them inertly.
- Outbound links open with `rel="noopener noreferrer"`.
- Scope `mine` filters by owner; `shared` and `all` rely on row-level security to expose the
  caller's own rows plus explicitly shared ones.

**Edge cases.** An empty library shows an empty state whose action creates a lesson. A link
resource has no `Open` button, only `Open link`.

### 6.12 Excel import and export

**Purpose.** Get a week's timetable in from a spreadsheet without silent writes, and get data
back out. [worker/routes/imports.ts](../worker/routes/imports.ts),
[worker/sheets/](../worker/sheets/), dialog in [src/screens/Planner.tsx](../src/screens/Planner.tsx).

**User flow.** Planner → `Import a timetable` → `Download the template` → choose an `.xlsx` or
`.csv` → the file is parsed and a per-row preview appears → read the summary and the per-row
status → `Import N rows`, or `Choose a different file` → the week reloads and the result is
summarised.

**Inputs.** A file up to 2 MB, at most 2000 rows (`LIMITS.importFileBytes`,
`LIMITS.importRows`), with the template's columns: `day`, `start`, `end`, `subject`, `grade`,
`section`, and optional `period` and `room`. Weekday names are matched against an alias table.
On commit: a `previewId` and the list of accepted row numbers.

**Outputs.** A preview with a summary (`total`, `valid`, `duplicates`, `errors`) and per-row
validity, errors, duplicate flag and `willCreate` list. On commit, counts of created subjects,
classes and slots, and skipped rows.

**Acceptance criteria.**

- Preview then confirm. Nothing is written until the teacher confirms.
- The preview is stored server-side and the commit names it by id, so the rows the teacher
  approved are exactly the rows written; a second upload cannot be swapped in between the two
  steps.
- Resolve-or-create runs in a fixed order — subject, then class, then slot — and every entity a
  row would create is listed in the preview before anything is written.
- The import is idempotent by natural key: an already-present slot is skipped and counted, so
  re-running the same file writes nothing. The database unique constraint is the real guarantee;
  a concurrent insert that loses is counted as skipped.
- The preview row is deleted after a successful commit.
- The spreadsheet reader is an original reader over `fflate` with hard bounds on entry count,
  decompressed size and cell count, rather than a general-purpose parser
  ([worker/sheets/read.ts](../worker/sheets/read.ts)).
- Only `.xlsx` and `text/csv` are accepted (`ALLOWED_IMPORT_TYPES`).
- The dialog's `Import` button is disabled when no row is valid.

**Edge cases.** The preview table shows the first 60 rows and says so. A row with problems lists
every problem. A duplicate row is badged `Already present`. A file that cannot be read reports
"Could not read that file". Exports available: `GET /api/exports/timetable` (`.xlsx`) and
`GET /api/exports/results` (CSV, from the Review screen).

### 6.13 Administration

**Purpose.** One Super Admin area for the roster, school settings, AI ceilings and the audit
log. [src/screens/Admin.tsx](../src/screens/Admin.tsx),
[worker/routes/admin.ts](../worker/routes/admin.ts).

**User flow.** The `Admin` button in the header, or `Administration` in the desktop sidebar →
four panels selected by buttons: `Teachers`, `School settings`, `AI usage`, `Audit log`.

**Inputs.** For an invitation, an email (≤254 chars) and a name (≤120 chars). For suspension, a
reason recorded in the audit log. School settings: name, IANA timezone, default language and
teaching-day checkboxes. AI limits: integers per teacher per day and per workspace per day.

**Outputs.** The roster with role and status badges; an honest `nextStep` string after an
invitation; a 30-day AI usage table by day; an audit table of when, action, target and outcome.

**Acceptance criteria.**

- Hiding the screen from a teacher is a convenience, not a control: every endpoint checks the
  role on the server. The administration area is now its own interface at `/office` with its own
  sign-in page, so a teacher who navigates there is told "Your classes are on the other page"
  and given a button to them, rather than being shown a console whose every request returns 403.
  `/admin` redirects to `/office`. See [docs/ROLE_SPLIT_ARCHITECTURE.html](ROLE_SPLIT_ARCHITECTURE.html).
- The invitation creates the membership first, then attempts the Supabase Auth invite email.
  A failure to send is not treated as a failure to invite: the screen shows the owner-assisted
  path instead of claiming an email is on its way.
- The invited email address is not written into audit metadata; the audit entry points at the
  membership row that holds it.
- Suspension states plainly that access stops on the teacher's very next request, even in an
  already-open session, and that their lessons and notes are kept and return on reactivation.
- An invitation that has not been accepted can be revoked.
- AI limits are described as ceilings, with the explicit statement that LessonWell never enables
  billing and never falls back to a paid provider.
- The audit log says it cannot be edited or removed from inside the app.
- There is no code path in the deployed application that creates a Super Admin; that is the
  bootstrap script only.

**Edge cases.** Default ceilings are 25 requests per teacher per day and 60 per workspace per
day (`DEFAULT_AI_QUOTAS`); a Super Admin can lower them, and the hint tells them to check their
provider console rather than documentation. An empty audit log and empty usage both render as
plain statements.

---

## 7. MVP scope

**In, and implemented:**

- Sign-in by password or magic link; invite-only, no registration
  ([src/screens/SignIn.tsx](../src/screens/SignIn.tsx)).
- The four-step onboarding wizard ([src/screens/Onboarding.tsx](../src/screens/Onboarding.tsx)).
- Today, Planner with spreadsheet import and export, the assistant, the lesson editor, Class
  Mode, the printable worksheet, Resources, Review, Tasks, Downloads, Settings and
  Administration — the thirteen screens listed in the route table in
  [src/App.tsx](../src/App.tsx).
- Eight-section bilingual lessons with per-section provenance and sectional regeneration.
- The allowlist-based projector projection and the separate answer reveal.
- Account-scoped offline downloads and an installable PWA.
- Optional morning push reminders.
- The audit log, AI quotas and usage reporting.

**Explicitly deferred (API or data model present, no screen):**

- Recording a class log, a class result, or a carry-forward.
- Authoring or editing a quiz.
- Editing syllabus topics, terms, calendar days and period exceptions.
- Uploading private attachments (`POST /api/attachments/upload-url` exists; no upload UI).
- Translation as a user-facing assistant mode.

---

## 8. Non-goals

These are deliberately out of scope. None of them exists in the code.

- **No student accounts and no student-level records.** No student identity is modelled
  anywhere. Results are class-level: pupils present, an optional class average, and optional
  per-question correct/incorrect counts ([shared/quiz.ts](../shared/quiz.ts)). A per-student
  assessment model was considered and declined (see
  [docs/REFERENCES.md](REFERENCES.md) §5).
- **No publication to Google Play.** The product is a PWA, intended later to be wrapped as a
  private Android APK. Nothing in the repository builds or signs an app bundle, and the single
  origin in [wrangler.jsonc](../wrangler.jsonc) exists partly to keep that wrapper simple.
- **No billing, and no paid AI fallback.** There is no payment code. A provider named in
  configuration but not implemented raises a configuration error rather than silently using a
  different, possibly paid, provider ([worker/ai/service.ts](../worker/ai/service.ts)). When a
  ceiling is reached the assistant stops and everything else keeps working.
- **No HubSpot or any other CRM integration.** There is no HubSpot code, dependency,
  configuration key or stub in the repository. Nothing will call it until it is deliberately
  configured, which it is not.
- **No public registration and no self-service sign-up.** Accounts exist only by invitation.
  Sign-in says the same thing whether or not an address has an account, so it cannot be used to
  enumerate staff.
- **No multi-school tenancy at launch.** The data model is workspace-scoped throughout, but the
  launch configuration is one workspace with one Super Admin and one invited teacher.
- **No parent or pupil access.** There is no portal, no sharing link for people outside the
  workspace, and no public resource page.
- **No timetable sync with an external MIS or calendar.** Import is from the product's own
  spreadsheet template, deliberately rather than per-MIS parsers.
- **No attendance, no behaviour records and no marks register.**
- **No chat interface to the assistant.** It is a form that produces a draft, which was a
  deliberate choice over a conversational interface.
- **No dark theme.** `color-scheme` is declared `light` in [index.html](../index.html) and the
  token file defines one palette, with separate override blocks only for Class Mode and print.
- **No free-form HTML or SVG from the model.** Diagrams are validated structured data rendered
  by [src/components/Diagram.tsx](../src/components/Diagram.tsx); there is no
  `dangerouslySetInnerHTML` anywhere in the application.

---

## 9. Success metrics

Measured from data the application already holds, not from new tracking:

1. **Time from opening the app to a usable action.** Proxy: the proportion of days on which
   Today has a next-period card with an attached lesson (`plan !== null`).
2. **Lesson readiness.** Proportion of periods in a week whose attached lesson is `approved`
   rather than `draft`, from the badges Today and Planner already render.
3. **Preparation backlog.** Size of `toPrepare` on Today over time — periods tomorrow with no
   lesson attached.
4. **Assistant usefulness, not volume.** Proportion of generated drafts that are saved
   (`POST /api/lessons` after a generation), and proportion of saved drafts that reach
   `approved`.
5. **Teacher ownership of generated text.** Proportion of sections whose `origin` is
   `ai_edited` rather than `ai` — material the teacher actually made their own.
6. **Offline readiness before a lesson.** Proportion of lessons taught that had a verified
   `ready: true` manifest entry on the device.
7. **Quota headroom.** Daily AI requests against the ceiling, from
   `GET /api/admin/usage`. Repeatedly hitting the ceiling is a signal to change the workflow,
   not to buy capacity.
8. **Review acted upon.** Number of suggestions converted into tasks.
9. **Honest failure rate.** Counts of `ai_timeout`, `ai_invalid_output` and `ai_unavailable`
   from the Worker logs, since each one is a moment a teacher was let down.

---

## 10. Constraints

- **A $0 operating budget.** Every dependency must have a usable free tier, and the product
  must behave correctly when a free allowance is exhausted rather than degrading into errors.
- **Free-tier AI limits.** Defaults are 25 requests per teacher per day and 60 per workspace
  per day (`DEFAULT_AI_QUOTAS`), and the Administration hint tells the Super Admin to check what
  their provider's free tier actually allows in the provider console. Quota is reserved inside a
  per-workspace lock so two concurrent requests cannot both pass a limit, and usage is recorded
  only for a real answer so a timeout does not consume an allowance. Retries of one submission
  replay a stored answer rather than spending a second unit.
- **Free Supabase limits.** The attachment ceiling is 5 MB per file and 10 per lesson, chosen
  against a 1 GB storage allowance. The built-in invitation email quota is small and may be
  unconfigured, which is why the invitation flow reports honestly whether an email was sent.
- **Free-tier database hygiene.** The 15-minute cron prunes expired import previews and stale
  rate-limit rows on every run, so housekeeping does not depend on push being configured.
- **Phone-first hardware.** A 44px minimum touch target, a 16px minimum input font size to stop
  iOS zooming the viewport on focus, a bottom tab bar because the top of a six-inch screen is
  not reachable one-handed, and `env(safe-area-inset-bottom)` respected.
- **Unreliable classroom connectivity.** Class Mode reads the device copy first when offline
  rather than waiting for a timeout in front of a class.
- **Bounded device storage.** 200 downloaded lessons per account, with a storage estimate shown
  on Downloads.
- **Request bounds enforced server-side.** Every limit in `LIMITS`
  ([shared/constants.ts](../shared/constants.ts)) is enforced on the server; the client mirrors
  them only to give earlier feedback.
- **Single origin, no cookies.** The app and `/api` share an origin, and the API client sends a
  bearer token with `credentials: 'omit'`, so there is no CORS and no CSRF surface.
- **Telugu typography is a hard requirement, not a nicety.** Latin default stacks have no Telugu
  coverage, so the font stack, line height and size adjustments in
  [src/styles/tokens.css](../src/styles/tokens.css) and [src/styles/base.css](../src/styles/base.css)
  are load-bearing.
- **Node ≥ 22.12.0** ([package.json](../package.json)).

---

## 11. Assumptions

1. One school, one timezone. The workspace's IANA timezone governs every date, phase and
   reminder; the fallback is `Asia/Kolkata`.
2. The timetable is mostly a weekly repeating pattern, with three kinds of exception on top:
   whole-day calendar days, per-slot period exceptions, and one-off extra periods.
3. Local wall-clock times (`HH:MM`) plus a school timezone survive daylight-saving changes
   better than stored instants, so periods are stored that way.
4. Teachers own their own material. Lessons, quizzes, tasks and logs are per-owner; a colleague
   sees only what has been explicitly shared.
5. A teacher will read a draft before using it. The product makes that cheap — assumptions
   surfaced, provenance labelled, approval separate from saving — rather than assuming the draft
   is correct.
6. The model will sometimes be wrong or unavailable. Every AI path has a hand-written
   alternative, and every AI error has specific advice.
7. Email delivery may not work. The invitation flow is designed around that.
8. Devices are shared. Downloads are per-account and cleared on sign-out and on account switch.
9. English and Telugu are the only output languages needed at launch, though the language is a
   small enum that is independent of the subject.
10. A teacher can type a time and a date. There is no calendar picker component; native
    `type="date"` and `type="time"` inputs are used.
11. The browser supports IndexedDB, service workers and ES2022. Where it does not, the relevant
    feature reports its own unavailability.

---

## 12. Open questions

1. **How does a teacher record a class log, a class result or a carry-forward?** The schemas,
   endpoints and review logic all exist, but no screen writes them, so the Review screen can
   only ever show an empty state in normal use. This needs either a recording screen (most
   likely a post-lesson prompt from Today or Class Mode) or an explicit decision to defer the
   Review screen too.
2. **How is a quiz authored, and how is it linked to a lesson?** There is no quiz editor, and
   both Class Mode's `Add quiz` and the offline download take the first quiz the teacher owns
   from `GET /api/quizzes?scope=mine` rather than one associated with the lesson. `ListQuery`
   has no `lessonId` filter, although `CreateQuizSchema` accepts a `lessonId`.
3. **What should the assistant's `Generate a Quiz` mode do in the UI?** The server returns a
   `QuizBody` for that mode, but the draft panel reads `draft.body.assumptions` and
   `draft.body.sections`, and `Save and edit` posts the body to `POST /api/lessons`, which
   validates against `LessonBodySchema`. Either the mode needs its own panel and save path, or
   it should be removed from the picker as `translate` already is.
4. **Should `Translate` become a user-facing mode?** `POST /api/ai/translate` is implemented and
   bounded but is filtered out of the mode picker.
5. **How do Tasks and Downloads get reached on a phone?** The tab bar has five fixed slots for
   the primary destinations; Tasks and Downloads are sidebar-only on desktop and otherwise
   reachable on a phone only through contextual links (Today's `All tasks` link and Today's
   offline error state). Settings and Admin are header buttons.
6. **Where do quotes come from?** Nothing in the app creates or edits a `quotes` row, and
   Today's empty-state copy promises "a warm-up quiz" that does not exist as a feature.
7. **Is the printable answer key implemented?** The worksheet route states that the answer key
   prints separately "from the lesson editor", and `print.css` provides a `.page-break` rule for
   it, but no screen uses `.page-break` and the lesson editor's `Print` prints the editor.
8. **Should the planner show a seventh day?** The week grid slices to six days.
9. **Is the Telugu font actually self-hosted?** `tokens.css` says "Noto Sans Telugu … is
   self-hosted (see base.css)", but there is no `@font-face` rule in any stylesheet, no font
   file in `public/`, and no font link in `index.html`. Today the stack falls through to system
   Telugu faces.
10. **Is there a toast system?** `base.css` styles `.toast-region` and `.toast`, and reserves a
    `--z-toast` layer, but no component renders them; screens use `Callout` instead.
11. **How does a second teacher get a shared subject?** A teacher may only create `private`
    subjects, enforced server-side; there is no admin screen for the shared subject catalogue.

---

## 13. Definition of done

A feature in LessonWell is done when all of the following hold. These are the standards the
existing code was built to; this section does not assert that any of them have been verified.

**Function**

- The screen exists in the route table in [src/App.tsx](../src/App.tsx) and is reachable from the
  navigation or from a named link on another screen.
- Every write it performs has a `.strict()` schema in [shared/api.ts](../shared/api.ts), validated
  on the server, with no ownership-bearing field in the body — `workspace_id` and `owner_id` are
  derived from the session.
- Role checks are enforced on the server, not only by hiding UI.
- Every bound a user can reach is in `LIMITS` and enforced server-side.

**States**

- Loading, empty, error, offline and success states are all implemented, using the shared
  vocabulary in [src/components/ui.tsx](../src/components/ui.tsx).
- Every empty state carries an action. `EmptyState` makes `action` a required prop, so a dead
  end cannot be built by forgetting it.
- Every error message is actionable and names what still works.
- Anything that needs the internet is either disabled with a reason or marked.

**Data integrity**

- A write that can conflict uses `expectedVersion` and reports a conflict instead of
  overwriting.
- An operation that can be retried is idempotent, by idempotency key for AI requests and by
  natural key for imports.
- Nothing classroom-facing can carry teacher-only content, because the payload has no field for
  it, not because a stylesheet hides it.

**Language**

- All lesson-bearing text is a `BilingualText` pair, and the three language modes (`en`, `te`,
  `both`) all render correctly.
- Telugu text is marked `lang="te"` so the font stack and line height follow the content into
  bilingual pairs, print and Class Mode.

**Accessibility and design**

- Built from the shared components, with tokens from
  [src/styles/tokens.css](../src/styles/tokens.css) — no ad-hoc colours or sizes.
- Semantic HTML: real buttons, real labels, real form elements; no `div` behind a fake button.
- Focus is visible, touch targets are at least 44px, inputs are at least 16px on mobile.
- Status changes that matter are announced politely (`role="status"`, `aria-live="polite"`)
  without stealing focus.
- Works at phone width and at desktop width, and prints sensibly where printing applies.

**Offline**

- Any classroom-facing screen either works from the device copy or says clearly that it cannot.
- Nothing private is written to the HTTP cache; downloaded content is account-scoped and removed
  on sign-out and account switch.

**Documentation**

- The decision and its reasoning are recorded in the code as a comment where a reader would look
  for it, and in this document or [docs/REFERENCES.md](REFERENCES.md) where it is a product
  decision.
