# Reference review note

Written before implementation, as required by the brief addendum. It records what was
inspected in each reference repository, the decision it informed, and the reuse position.

Inspection method: each repository was cloned at `--depth 1` on 2026-11-26 and read
locally. Nothing below was copied into LessonWell. **All LessonWell source is original.**
No reference repository is an application dependency.

| Repository | Licence | Reuse position |
|---|---|---|
| [chalkwright](https://github.com/w9smz8qkh6-stack/chalkwright) | Apache-2.0 | Patterns only, no code |
| [teacher-planner-obsidian](https://github.com/NSDerred/teacher-planner-obsidian) | GPL-3.0-only (dual) | **Patterns only — code reuse would impose GPL on this project** |
| [oak-ai-lesson-assistant](https://github.com/oaknational/oak-ai-lesson-assistant) (Aila) | MIT | Patterns only, no code |
| [lesson-loom](https://github.com/michael-borck/lesson-loom) | MIT code / CC-BY-4.0 content | Patterns only, no code |

Because the timetable reference is GPL-3.0-only and this project is not GPL, the safest
and simplest position was taken uniformly: **study the workflows, write original code.**
That removes any per-file licence audit and keeps attribution to this note. No `NOTICE`
obligations are triggered because no Apache-2.0 code was copied.

---

## 1. Chalkwright — Today and Class Mode

### Files inspected
- `src/contracts/v1/schedule.ts` — `ScheduleObservation` / `SchedulePeriodObservation`
- `src/contracts/v1/day-plan.ts` — `CanonicalDayPlan` / `DayPlanMeeting`
- `src/contracts/v1/display.ts` — the `displayStates` enum and `DisplayStateCase`
- `src/domain/content.ts` — `ContentCard`, `ContentCardType`, `hiddenTypes`, `normalizeContentCards`
- `src/application/display/controller.ts` — state selection against plan time boundaries

### What it does
A raw schedule is normalised once into a **canonical day plan** whose meetings carry
explicit phase boundaries (`checkInOpensAt`, `contentStartsAt`, `dismissalStartsAt`,
`officialEndsAt`). A separate selector compares "now" against those boundaries and returns
one of eight display states plus a current and next meeting id. Classroom content is a list
of typed cards, and `hiddenTypes` is a **domain-level set of card types that are never shown
on the classroom display** (`agenda`, `reminder`, `assessment_prompt`), alongside a
`hiddenTitles` set.

### Decisions it informed
1. **Today derives a canonical day from stored rules, it does not read rules directly.**
   `shared/day.ts` has `buildTeachingDay()`: recurring `schedule_slots` + `period_exceptions`
   + `calendar_days` collapse into an ordered list of resolved periods. Today, Planner, Class
   Mode, reminders and offline download all consume that one structure, so "next period" means
   the same thing everywhere.
2. **Phase is derived, never stored.** `resolvePeriodPhase()` returns
   `upcoming | starting_soon | in_progress | finished` from the resolved period times and the
   school timezone. Today's "next period" and its one-tap Class Mode entry come from this.
3. **Class Mode strips private content at the data layer, not in CSS.** This is the single most
   valuable pattern taken from Chalkwright. `shared/present.ts` has `toPresentation()`, which
   builds the projector payload from an **allowlist** of presentable section kinds and drops
   `teacher_notes`, `assessment` guidance and every quiz `answer`/`rationale` field. A quiz
   answer reaches the projector only through an explicit, separate reveal action in the client,
   never in the presentation payload. Hiding by stylesheet or `display:none` was rejected.

### Not adopted
Chalkwright is a room display driven by Google Calendar and Classroom with a check-in QR
code and SQLite state. LessonWell is a teacher-held planning workspace on Postgres, so the
provider adapters, attendance, calendar-ownership and QR work are out of scope.

---

## 2. Teacher Planner for Obsidian — timetable and reusable lessons

### Files inspected
- `src/types.ts` — `SchoolPeriod`, `DaySchedule`, `TimetableSlot`, `SlotExclusion`,
  `DateEvent`, `WeekOverride`, `UnplacedLesson`, `BulkApplyJournal`
- `src/utils/lessonOccurrences.ts` — `classOccurrences`, `groupByWeek`, `nextOccurrence`
- `src/utils/lessonShift.ts` — `planForward` / `planBackward` / `affectedCount`
- `src/utils/scheduleUtils.ts` — period resolution and `HH:MM` normalisation
- `docs/DESIGN-import.md` — the timetable and holiday import blueprint
- `docs/DESIGN-timetable-editor.md`

### What it does
A weekly pattern of `TimetableSlot`s (day, period, class, optional A/B week) is expanded into
dated occurrences. Three separate override types sit on top: `SlotExclusion` suppresses one
slot on one date, `DateEvent` adds a one-off, and `WeekOverride` marks holiday/INSET ranges.
"The lesson didn't happen" is modelled as a pure index remap over a class's ordered
occurrences: content at `from..n-1` each slides one occurrence later and the last one
overflows into an `UnplacedLesson` queue.

Its import spec is the most directly useful document in any of the four repositories:
- Target the project's **own template**, not per-MIS parsers ("a maintenance trap").
- Every import is **preview → confirm**; nothing is written silently.
- A row cannot be inserted alone — there is a **resolve-or-create chain**:
  period → subject → class → slot → override. "The parser is ~20% of the work. The
  resolve-or-create matching is ~80%."
- **Idempotency by natural key**: on commit, skip a row whose key already exists, so
  re-running the same import is a no-op.

### Decisions it informed
1. **Three override kinds, kept separate**, as in the reference: `period_exceptions`
   (`cancelled` / `moved` / `replaced`, scoped to one slot on one date), `calendar_days`
   (`holiday` / `non_teaching` / `event`, scoped to a date), and ad-hoc extra periods. One
   generic "exception" row for all three was tried on paper and made the Today query unreadable.
2. **`HH:MM` local time plus an IANA school timezone** on the workspace, rather than stored
   instants. Matches the reference and survives DST without rewriting rows.
3. **Excel import follows the import spec almost exactly**: own template, preview with
   per-row errors, the documented resolve-or-create order in
   `worker/routes/imports.ts`, and a natural key per row so a rerun inserts nothing. The
   spec's open question "auto-create unknown classes silently, or stop-and-ask" is resolved
   as **auto-create, but every created entity is listed in the preview before commit**.
4. **Divergence — carry-forward is a record, not a queue remap.** `planForward`'s overflow
   queue is elegant but it loses *why* and *from when* content moved: after two shifts you
   cannot tell the original date. The brief requires "preserve what changed and the original
   period date", so LessonWell writes an explicit `carry_forwards` row
   (`from_period_date`, `to_period_date`, `topic_id`, `reason`, `actor`) and leaves earlier
   periods untouched. Deliberate divergence, not an oversight.
5. **Excel generation is write-only for user files too.** The reference notes it never parses
   user-supplied Excel, and uses a write-only library for safety. LessonWell must import, so
   instead of taking on a parser dependency with a history of advisories, `worker/sheets/`
   contains an original ~200-line reader over `fflate` that handles exactly the subset the
   template needs (shared strings, inline strings, numbers, dates) with hard bounds on entry
   count, decompressed size and cell count. See `docs/DECISIONS.md` ADR-009.

---

## 3. Aila (Oak National Academy) — AI lesson drafting and revision

### Files inspected
- `packages/aila/src/protocol/schema.ts` — `CompletedLessonPlanSchema`, `allSectionsInOrder`,
  `LessonPlanKeySchema`, `CycleSchema`, `MisconceptionsSchema`, `KeywordsSchema`, `BasedOnSchema`
- `packages/aila/src/protocol/jsonPatchProtocol.ts` — per-key typed JSON Patch operations
- `packages/aila/src/protocol/schemaDescriptions.ts` — field descriptions shipped to the model
- `packages/teaching-materials/src/documents/partialLessonPlan/` — `schema.ts`,
  `buildPartialLessonPrompt.ts`, `lessonPromptParts.ts`, `generateLessonPlan.ts`
- `packages/teaching-materials/src/documents/teachingMaterials/{starterQuiz,exitQuiz,refinement}/schema.ts`

### What it does
A lesson is one Zod object with a fixed set of named sections and a canonical
`allSectionsInOrder` list. Revision is **not** a regeneration of the document: the model emits
**JSON Patch operations**, and each operation is validated by a schema specific to the key it
targets (`PatchCycle`, `PatchQuizV3`, `PatchKeywords`, …) before being applied. Prompts are
assembled from parts, and every schema field carries a `.describe()` string that is sent to
the model as the field's specification.

### Decisions it informed
1. **Section-keyed lesson document with per-section schemas.** `shared/lesson.ts` defines
   `LESSON_SECTIONS` in canonical order and a `sectionSchemas` map. A lesson's body is
   `sections: Record<SectionKind, LessonSection>`.
2. **Sectional regeneration preserves everything else by construction.** `POST /api/ai/regenerate`
   takes one `section` key, validates the model's output against `sectionSchemas[section]`
   only, and writes **only** `sections[section]`, bumping that section's own `revision` and
   `source` fields. The other sections are not in the write path at all, so teacher edits to
   explanation or activity cannot be clobbered by regenerating practice. This is the brief's
   acceptance criterion, satisfied structurally rather than by a merge rule.
3. **A full JSON Patch protocol was deliberately not adopted.** Aila needs it because it
   streams an evolving document through a multi-turn chat. LessonWell's assistant is
   form-driven and regenerates whole named sections, so replace-one-key is sufficient and far
   less code to get right. ADR-006.
4. **Field descriptions travel with the schema.** `shared/lesson.ts` keeps a
   `SECTION_SPECS` table of per-section instructions and field notes, rendered into the prompt
   by `worker/ai/prompts.ts`, so the prompt and the validator cannot drift apart.
5. **Provenance on the document.** Aila's `basedOn` became `sources[]` with
   `kind: 'teacher_text' | 'teacher_file' | 'link'`, plus `origin: 'ai' | 'teacher' | 'ai_edited'`
   per section and an `assumptions[]` array. This drives the "AI-generated" label, the
   teacher-source attribution, and the refusal to invent references.

---

## 4. Lesson Loom — a focused generation and editing workflow

### Files inspected
- `src/components/NewLesson.tsx` — the four-step wizard (`Material`, `Context`, `Framework`,
  `Generate`) and the exact fields requested before generation
- `src/components/PlanView.tsx` — post-generation section editing
- `src/types.ts` — `ContextSettings`, `Objective`, `Segment`, `FormativeCheck`, `GeneratedPlan`
- `src/frameworks.ts` — `Framework` with `stages[]` and `guidance`
- `src/lib/prompts.ts`, `src/lib/llm.ts`, `src/lib/providers.ts` — provider abstraction
- `LICENSING.md` — the split code/content licence

### What it does
A short wizard collects optional source material and teaching context, picks a pedagogical
framework, then produces one structured plan the teacher edits section by section. Two output
fields stand out: `assumptions: string[]` and `aiUseStatement`.

### Decisions it informed
1. **Resolving the brief's Aila-vs-Loom tie-break.** The brief says to choose whichever makes
   the teacher's first useful action fastest. Loom's form-then-draft wins over Aila's chat, so
   the assistant is a single form with a draft preview — **but the form is shorter than Loom's
   four steps**, because subject, grade, topic, objectives and duration are already on the
   `syllabus_topics` and `schedule_slots` records. Opening the assistant from a planner period
   pre-fills every one of them, leaving only mode, language and optional context. The teacher's
   first useful action is one tap from Today. ADR-005.
2. **`assumptions[]` and an AI label are required output fields, not prose.** Adopted directly
   from `GeneratedPlan`. When a request needs textbook material the teacher has not supplied,
   the model must state the assumption in `assumptions[]` instead of inventing a citation;
   the UI surfaces them above the draft, and `sources[]` stays empty rather than fabricated.
3. **Distinct Save and Approve.** Loom keeps editing and publishing separate. LessonWell uses
   `status: draft → approved`, and only `approved` material can become a daily quiz, a
   classroom resource or a shared worksheet.
4. **Provider abstraction shape.** Loom's `ProviderConfig { apiKey, model, baseUrl }` and
   single `llm.ts` entry point informed `worker/ai/provider.ts`, with the difference that keys
   are server-only in LessonWell — Loom stores them client-side, which suits a local
   single-user tool but not a shared school workspace.

---

## 5. Frappe Learning — assessment reference (consulted, largely declined)

Reviewed only to settle one question: whether quizzes needed per-student attempt records.
Frappe's LMS models quizzes around enrolled students and submissions, which presupposes
student accounts. The brief keeps student-level records out of the first release and asks for
class-level results with optional question-level aggregate counts, so the LMS model was
declined. `quiz_results` stores a class-level row and `quiz_question_results` stores
`correct_count` / `incorrect_count` per question, with no student identity anywhere.

## 6. Vite PWA Plugin — installability and offline app shell

`vite-plugin-pwa@2.0.0` is a real dependency. Peer range verified as
`vite ^3 || ^4 || ^5 || ^6 || ^7 || ^8` against the installed Vite 8, so it is compatible.

Used in **`injectManifest`** mode, not `generateSW`. The generated-service-worker mode wants
declarative runtime caching rules, and the brief forbids broad runtime caching of
authenticated APIs and private files. In `injectManifest` mode `src/sw.ts` precaches only the
public app shell from `self.__WB_MANIFEST` and contains **no `/api` fetch handler at all**, so
a private response cannot be cached by accident. Private lesson content is stored in
account-scoped IndexedDB by the application, never by the service worker. See ADR-007.
