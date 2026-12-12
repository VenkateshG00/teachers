/**
 * Request and response contracts.
 *
 * Every mutating endpoint validates its body against a schema here, on the server,
 * before anything else happens (security checks 16 and 51). Each schema is `.strict()`
 * so an unknown key is an error rather than silently ignored — that is the mass
 * assignment guard: a client cannot smuggle `role`, `workspace_id` or `owner_id`
 * into an update by adding a field, because the schema rejects the whole request.
 *
 * Ownership-bearing fields are deliberately ABSENT from every write schema. The
 * server derives `workspace_id` and `owner_id` from the authenticated session, never
 * from the body (security check 34).
 */

import { z } from 'zod';
import {
  AI_PROVIDERS,
  AI_REASONING_EFFORTS,
  CHAT_AI_PROVIDERS,
  CHAT_STYLES,
  INVITABLE_ROLES,
  ASSISTANT_MODES,
  CONTENT_STATUSES,
  LANGUAGES,
  LIMITS,
  WEEKDAYS,
} from './constants.js';
import { LessonBodySchema } from './lesson.js';
import { QuizBodySchema, QuizResultSchema } from './quiz.js';
import { SECTION_KINDS } from './lesson.js';
import { EXCEPTION_KINDS, CALENDAR_DAY_KINDS } from './day.js';

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');
const shortText = (max: number) => z.string().trim().min(1).max(max);

/* ------------------------------------------------------------------ curriculum */

export const CreateSubjectSchema = z
  .object({
    name: shortText(80),
    nameTe: z.string().trim().max(80).default(''),
    /** Lowercase slug the UI shows in filters. Unique per workspace. */
    code: z
      .string()
      .trim()
      .toLowerCase()
      .min(2)
      .max(40)
      .regex(/^[a-z0-9][a-z0-9_-]*$/, 'use lowercase letters, digits, hyphen or underscore'),
    /**
     * Private custom subjects are visible only to their creator; shared ones are the
     * Super Admin's catalog. A teacher may only create `private`; the server enforces
     * this rather than trusting the field.
     */
    visibility: z.enum(['private', 'shared']).default('private'),
    colour: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default('#1f5f4f'),
  })
  .strict();
export type CreateSubjectInput = z.infer<typeof CreateSubjectSchema>;

/*
 * NOT `CreateSubjectSchema.partial()`. zod re-applies a field's `.default()`
 * when the key is absent -- `.partial()` does not turn a defaulted field into
 * "omitted means leave it alone", it turns it into "omitted means the
 * default" -- so a `.partial()` of a schema with `.default()` anywhere in it
 * silently resets that field on every update that does not mention it. Caught
 * on `UpdateTaskSchema` below while building per-task reminders: toggling
 * `completed` alone was wiping `nameTe` and `colour` here the same way. Each
 * field is declared fresh, `.optional()`, with no default.
 */
export const UpdateSubjectSchema = z
  .object({
    name: shortText(80).optional(),
    nameTe: z.string().trim().max(80).optional(),
    colour: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    archived: z.boolean().optional(),
  })
  .strict();

export const CreateClassSchema = z
  .object({
    /**
     * Whose class this is. Absent means the caller's own.
     *
     * The office entering the school timetable must create the class under
     * the TEACHER who teaches it, not under itself. A class owned by the
     * office is invisible to the teacher — `classes_select_own` is
     * `owner_id = auth.uid()` — so her Planner would show a period whose class
     * cannot be resolved, her topic pickers would be empty, and AI generation
     * with that classId would 404 for her.
     */
    teacherId: uuid.nullable().default(null),
    name: shortText(80),
    grade: shortText(20),
    section: z.string().trim().max(20).default(''),
    subjectId: uuid,
  })
  .strict();

/**
 * Correcting a class after it exists.
 *
 * `subjectId` is deliberately NOT patchable. A class carries lessons, topics,
 * quizzes and results; repointing it at another subject would silently move all
 * of that history into a subject it was never taught under. Archive the class
 * and make a new one instead.
 *
 * `teacherId` is not patchable either: handing a class to another teacher would
 * move its rows out of the first teacher's view and is a bigger decision than a
 * rename. `archived` is here so a class can be brought BACK — until now
 * `DELETE /api/classes/:id` archived it and nothing could undo that.
 */
export const UpdateClassSchema = z
  .object({
    name: shortText(80).optional(),
    grade: shortText(20).optional(),
    section: z.string().trim().max(20).optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export type UpdateClassInput = z.infer<typeof UpdateClassSchema>;

export const CreateTermSchema = z
  .object({
    name: shortText(60),
    startDate: isoDate,
    endDate: isoDate,
  })
  .strict()
  .refine((v) => v.startDate <= v.endDate, {
    message: 'the term must not end before it starts',
    path: ['endDate'],
  });

/**
 * A full replace, not a partial update: editing a term is one form with all
 * three fields already filled in (`TermsPanel`), and the one caller
 * (`PUT /api/terms/:id`) always sends all three. Reusing `CreateTermSchema`'s
 * shape here, rather than making every field independently optional, keeps
 * the one real invariant -- start before end -- checked the same way in both
 * places instead of once per combination of fields present.
 */
export const UpdateTermSchema = CreateTermSchema;

export const CreateQuoteSchema = z
  .object({
    textEn: z.string().trim().max(500),
    textTe: z.string().trim().max(500),
    attribution: z.string().trim().max(160).default(''),
    active: z.boolean().default(true),
  })
  .strict()
  .refine((v) => v.textEn.length > 0 || v.textTe.length > 0, {
    message: 'a quote needs text in at least one language',
    path: ['textEn'],
  });

/** Same full-replace reasoning as `UpdateTermSchema`. */
export const UpdateQuoteSchema = CreateQuoteSchema;

export const CreateTopicSchema = z
  .object({
    subjectId: uuid,
    classId: uuid.nullable().default(null),
    termId: uuid.nullable().default(null),
    unit: z.string().trim().max(120).default(''),
    title: shortText(200),
    titleTe: z.string().trim().max(200).default(''),
    objectives: z.array(z.string().trim().max(300)).max(10).default([]),
    sequence: z.number().int().min(0).max(999).default(0),
  })
  .strict();

/**
 * Edit a syllabus topic.
 *
 * Separate from `UpdateTopicProgressSchema`, which only moves `status`. Keeping
 * them apart means the After-class screen cannot rewrite a topic's text while
 * marking it taught, and the syllabus screen cannot silently reset progress
 * while fixing a spelling.
 *
 * Every field optional: the screen edits one row at a time and must not resend
 * values it merely displayed.
 */
export const UpdateTopicSchema = z
  .object({
    classId: uuid.nullable().optional(),
    termId: uuid.nullable().optional(),
    unit: z.string().trim().max(120).optional(),
    title: shortText(200).optional(),
    titleTe: z.string().trim().max(200).optional(),
    objectives: z.array(z.string().trim().max(300)).max(10).optional(),
    sequence: z.number().int().min(0).max(999).optional(),
  })
  .strict();

export const UpdateTopicProgressSchema = z
  .object({
    status: z.enum(['not_started', 'in_progress', 'taught', 'needs_revision']),
  })
  .strict();

/* -------------------------------------------------------------------- schedule */

const SlotFields = z
  .object({
    /**
     * Whose period this is. Absent means the caller's own, which is every
     * teacher's case.
     *
     * This is the ONE place a write schema names a person, and it is a
     * deliberate exception to "never accept an ownership field from a request
     * body" rather than a hole in it: the office entering the school
     * timetable must be able to say the period is Priya's. It is called
     * `teacherId` and not `ownerId` so the exception is visible at every call
     * site, the route refuses it from anyone who is not an administrator, and
     * a database trigger refuses it independently of the route.
     */
    teacherId: uuid.nullable().default(null),
    weekday: z.enum(WEEKDAYS),
    startTime: localTime,
    endTime: localTime,
    classId: uuid,
    subjectId: uuid,
    periodLabel: z.string().trim().max(40).default(''),
    room: z.string().trim().max(40).nullable().default(null),
    activeFrom: isoDate.nullable().default(null),
    activeUntil: isoDate.nullable().default(null),
  })
  .strict();

export const CreateSlotSchema = SlotFields
  .refine((v) => v.startTime < v.endTime, {
    message: 'the period must not end before it starts',
    path: ['endTime'],
  });

export const CreateSlotBatchSchema = SlotFields
  .omit({ teacherId: true, weekday: true, activeFrom: true, activeUntil: true })
  .extend({
    weekdays: z.array(z.enum(WEEKDAYS)).min(1).max(WEEKDAYS.length),
    activeFrom: isoDate,
  })
  .refine((v) => new Set(v.weekdays).size === v.weekdays.length, {
    message: 'Select each weekday once',
    path: ['weekdays'],
  })
  .refine((v) => v.startTime < v.endTime, {
    message: 'The period must end after it starts',
    path: ['endTime'],
  });

/**
 * Edit a recurring period in place.
 *
 * Every field optional, because the planner edits one thing at a time -- a
 * room, a time -- and sending the whole row back would make a stale form
 * overwrite a change made on another device.
 *
 * Editing rather than delete-and-recreate matters: a slot's id is referenced by
 * `schedule_exceptions`, so recreating it would silently discard every
 * cancellation and move already recorded against that period.
 */
export const UpdateSlotSchema = z
  .object({
    /** Move a period to a different teacher. Administrators only. */
    teacherId: uuid.optional(),
    weekday: z.enum(WEEKDAYS).optional(),
    startTime: localTime.optional(),
    endTime: localTime.optional(),
    classId: uuid.optional(),
    subjectId: uuid.optional(),
    periodLabel: z.string().trim().max(40).optional(),
    room: z.string().trim().max(40).nullable().optional(),
    activeFrom: isoDate.nullable().optional(),
    activeUntil: isoDate.nullable().optional(),
  })
  .strict()
  .refine((v) => v.startTime === undefined || v.endTime === undefined || v.startTime < v.endTime, {
    // Only checkable when both are supplied. A one-sided edit that would invert
    // the period is caught by the database CHECK, which is why that exists too.
    message: 'the period must not end before it starts',
    path: ['endTime'],
  });

export const CreateExceptionSchema = z
  .object({
    slotId: uuid,
    originalDate: isoDate,
    kind: z.enum(EXCEPTION_KINDS),
    movedToDate: isoDate.nullable().default(null),
    movedToStartTime: localTime.nullable().default(null),
    movedToEndTime: localTime.nullable().default(null),
    replacementSubjectId: uuid.nullable().default(null),
    note: z.string().trim().max(300).nullable().default(null),
  })
  .strict()
  .refine((v) => v.kind !== 'moved' || v.movedToDate !== null, {
    message: 'a moved period needs a new date',
    path: ['movedToDate'],
  })
  .refine((v) => v.kind !== 'replaced' || v.replacementSubjectId !== null, {
    message: 'a replaced period needs a replacement subject',
    path: ['replacementSubjectId'],
  })
  // Mirrors `exceptions_cancel_clean`: a cancellation has no destination.
  .refine(
    (v) => v.kind !== 'cancelled' || (v.movedToDate === null && v.replacementSubjectId === null),
    {
      message: 'a cancelled period cannot also be moved or replaced',
      path: ['kind'],
    },
  );

/**
 * A one-off period on one date: a remedial class, a revision session before an
 * exam, a make-up for a period that was lost.
 *
 * No `teacherId`, unlike `CreateSlotSchema`, and that is a decision rather than
 * an omission. `extra_periods` has only the four owner-scoped policies from
 * 0006 — 0019 gave `schedule_slots`, `period_exceptions` and `classes` an
 * administrator write policy and did NOT give one to this table. An
 * administrator naming a teacher here would be refused by
 * `extra_periods_insert_own` at the database, so the field would be a
 * parameter that cannot work. Admitting the office would need a migration and
 * the owner-membership guard trigger, which is a separate piece of work.
 *
 * `note` is absent for a different reason: `ResolvedPeriod` in shared/day.ts
 * does not carry it, so nothing in the application could ever show it back. A
 * field a teacher types into and never sees again is worse than no field.
 */
export const CreateExtraPeriodSchema = z
  .object({
    date: isoDate,
    startTime: localTime,
    endTime: localTime,
    classId: uuid,
    subjectId: uuid,
    /** Shown in the week beside the time — "Remedial", "Revision". */
    periodLabel: z.string().trim().max(40).default(''),
    room: z.string().trim().max(40).nullable().default(null),
  })
  .strict()
  // Mirrors the `extra_time_order` CHECK, so an inverted period is a 400 with a
  // field name rather than a generic database error.
  .refine((v) => v.startTime < v.endTime, {
    message: 'the period must not end before it starts',
    path: ['endTime'],
  });

export const CreateCalendarDaySchema = z
  .object({
    date: isoDate,
    kind: z.enum(CALENDAR_DAY_KINDS),
    label: shortText(120),
  })
  .strict();

/* ---------------------------------------------------------------------- lesson */

export const CreateLessonSchema = z
  .object({
    title: shortText(LIMITS.lessonTitleChars),
    subjectId: uuid,
    classId: uuid.nullable().default(null),
    topicId: uuid.nullable().default(null),
    termId: uuid.nullable().default(null),
    /** `slot:<id>:<date>` or `extra:<id>` from shared/day.ts. */
    periodKey: z.string().max(120).nullable().default(null),
    periodDate: isoDate.nullable().default(null),
    durationMinutes: z.number().int().min(5).max(240).default(40),
    body: LessonBodySchema,
  })
  .strict()
  // Mirrors the `lessons_period_pair` constraint. Without this the database
  // rejects the row and the teacher sees a generic server error.
  .refine((v) => v.periodKey === null || v.periodDate !== null, {
    message: 'a lesson attached to a period also needs the period date',
    path: ['periodDate'],
  });

export const UpdateLessonSchema = z
  .object({
    title: shortText(LIMITS.lessonTitleChars).optional(),
    body: LessonBodySchema.optional(),
    status: z.enum(CONTENT_STATUSES).optional(),
    topicId: uuid.nullable().optional(),
    periodKey: z.string().max(120).nullable().optional(),
    periodDate: isoDate.nullable().optional(),
    durationMinutes: z.number().int().min(5).max(240).optional(),
    /** Optimistic concurrency. A stale value is a 409, never a silent overwrite. */
    expectedVersion: z.number().int().min(0),
  })
  .strict();

export const CopyLessonSchema = z
  .object({
    targetClassId: uuid.nullable().default(null),
    targetTermId: uuid.nullable().default(null),
    targetPeriodKey: z.string().max(120).nullable().default(null),
    targetPeriodDate: isoDate.nullable().default(null),
    newTitle: shortText(LIMITS.lessonTitleChars).optional(),
  })
  .strict()
  /*
   * Mirrors `lessons_period_pair`, exactly as CreateLessonSchema does.
   * Without it a copy naming a period but no date reached the database and
   * came back a 500 -- an internal_error in the owner's logs for a request
   * that was merely invalid. The client cannot send it, but a schema that
   * only holds when the client is well-behaved is not a schema.
   */
  .refine((v) => v.targetPeriodKey === null || v.targetPeriodDate !== null, {
    message: 'a copy attached to a period also needs the period date',
    path: ['targetPeriodDate'],
  });

export const CarryForwardSchema = z
  .object({
    topicId: uuid,
    fromPeriodDate: isoDate,
    toPeriodDate: isoDate,
    toPeriodKey: z.string().max(120),
    reason: z.enum(['not_covered', 'ran_out_of_time', 'class_cancelled', 'needs_revision']),
    note: z.string().trim().max(300).default(''),
  })
  .strict()
  // Mirrors `carry_forward_order`.
  .refine((v) => v.fromPeriodDate <= v.toPeriodDate, {
    message: 'a topic cannot be carried backwards',
    path: ['toPeriodDate'],
  });

/* ------------------------------------------------------------------------ quiz */

export const CreateQuizSchema = z
  .object({
    title: shortText(LIMITS.lessonTitleChars),
    subjectId: uuid,
    classId: uuid.nullable().default(null),
    topicId: uuid.nullable().default(null),
    termId: uuid.nullable().default(null),
    lessonId: uuid.nullable().default(null),
    body: QuizBodySchema,
  })
  .strict();

export const UpdateQuizSchema = z
  .object({
    title: shortText(LIMITS.lessonTitleChars).optional(),
    body: QuizBodySchema.optional(),
    status: z.enum(CONTENT_STATUSES).optional(),
    expectedVersion: z.number().int().min(0),
  })
  .strict();

export const RecordQuizResultSchema = z
  .object({
    quizId: uuid,
    classId: uuid,
    termId: uuid.nullable().default(null),
    takenOn: isoDate,
    result: QuizResultSchema,
  })
  .strict();

/* -------------------------------------------------------------------------- AI */

export const AiGenerateSchema = z
  .object({
    provider: z.enum(CHAT_AI_PROVIDERS).optional(),
    mode: z.enum(ASSISTANT_MODES),
    subjectId: uuid,
    classId: uuid.nullable().default(null),
    topicId: uuid.nullable().default(null),
    /** Free text the teacher typed. Treated as untrusted data in the prompt. */
    topic: z.string().trim().max(LIMITS.aiTopicChars).default(''),
    grade: z.string().trim().max(20).default(''),
    objectives: z.array(z.string().trim().max(300)).max(8).default([]),
    language: z.enum(LANGUAGES),
    durationMinutes: z.number().int().min(5).max(240).default(40),
    /** Teacher-supplied source material. Never auto-fetched, never executed. */
    context: z.string().trim().max(LIMITS.aiContextChars).default(''),
    question: z.string().trim().max(LIMITS.aiQuestionChars).default(''),
    /**
     * Stable per logical submission. A retry of the same submission reuses the stored
     * result instead of spending the free quota twice (brief §6).
     */
    idempotencyKey: z.string().min(8).max(128),
  })
  .strict();

export type AiGenerateInput = z.infer<typeof AiGenerateSchema>;

/**
 * One question to the floating chatbot.
 *
 * No conversation history is sent. Two reasons, and the second is the real one:
 * history multiplies tokens on a free tier whose binding limit is 8,000 per
 * MINUTE, and a growing transcript is a growing prompt-injection surface — an
 * instruction smuggled into message three would be replayed on every later
 * turn. Each question stands alone, which a teacher asking "how do I teach
 * fractions" between lessons does not notice.
 */
export const AiChatSchema = z
  .object({
    question: z.string().trim().min(1).max(LIMITS.aiQuestionChars),
    /** How the reply is written. Not a content language — see CHAT_STYLES. */
    style: z.enum(CHAT_STYLES).default('en'),
    provider: z.enum(CHAT_AI_PROVIDERS).optional(),
    subjectId: uuid.nullable().default(null),
    grade: z.string().trim().max(20).default(''),
    /**
     * The last few turns, so "what about class 7?" means something.
     *
     * BOUNDED IN THE SCHEMA, not by client discipline, because the bound is a
     * cost control and the client is user-controlled. The arithmetic it comes
     * from, using the measured free-tier ceiling of 8,000 tokens per MINUTE
     * shared by the whole school:
     *
     *   system prompt     ~400 tokens
     *   context pack      ~700  (capped at 2,500 characters)
     *   history           ~500  (4 turns x 500 characters)
     *   question + answer ~800
     *   -------------------------
     *   ~2,400 per call  ->  about three questions a minute, school-wide
     *
     * Four turns rather than six for that reason: the context pack already
     * spends the budget the history would otherwise have had, and a teacher
     * referring back more than four turns is rarer than a teacher finding the
     * assistant busy.
     *
     * Every turn is treated as untrusted text and fenced like the question. A
     * client could forge an `assistant` turn, which is no worse than typing
     * the same words as a question -- the model has no authority either way.
     */
    history: z
      .array(
        z
          .object({
            role: z.enum(['teacher', 'assistant']),
            text: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .max(4)
      .default([]),
    idempotencyKey: z.string().min(8).max(128),
  })
  .strict();

export const AiRegenerateSectionSchema = z
  .object({
    provider: z.enum(CHAT_AI_PROVIDERS).optional(),
    lessonId: uuid,
    section: z.enum(SECTION_KINDS),
    language: z.enum(LANGUAGES),
    /** Optional steer, e.g. "make the practice easier". */
    instruction: z.string().trim().max(500).default(''),
    idempotencyKey: z.string().min(8).max(128),
  })
  .strict();

export const AiTranslateSchema = z
  .object({
    provider: z.enum(CHAT_AI_PROVIDERS).optional(),
    text: z.string().trim().min(1).max(LIMITS.aiContextChars),
    from: z.enum(['en', 'te']),
    to: z.enum(['en', 'te']),
    idempotencyKey: z.string().min(8).max(128),
  })
  .strict();

/* ----------------------------------------------------------------------- tasks */

export const TASK_CATEGORIES = [
  'worksheet_prep',
  'marking',
  'school_event',
  'meeting',
  'follow_up',
  'other',
] as const;

export const CreateTaskSchema = z
  .object({
    title: shortText(LIMITS.taskTitleChars),
    category: z.enum(TASK_CATEGORIES).default('other'),
    dueDate: isoDate.nullable().default(null),
    classId: uuid.nullable().default(null),
    lessonId: uuid.nullable().default(null),
    notes: z.string().trim().max(LIMITS.noteChars).default(''),
    // Settable; `reminderSentAt` is not -- the sweep writes it through
    // `app_claim_task_reminder`, never through a client request (migration 0036).
    remindAt: z.string().datetime().nullable().default(null),
  })
  .strict();

/*
 * NOT `CreateTaskSchema.partial()` -- see the comment on `UpdateSubjectSchema`
 * above, where this exact bug was also found and fixed: zod re-applies a
 * `.default()` when a field is omitted, so a `.partial()` of
 * `CreateTaskSchema` would answer `{category:'other', dueDate:null,
 * classId:null, lessonId:null, notes:'', remindAt:null}` for a body that only
 * sent `{completed: true}` -- which is indistinguishable, inside the route
 * handler's `if (input.field !== undefined)` checks, from the caller actually
 * asking to clear every one of those fields. Every PATCH that only toggled a
 * task's `completed` box was silently wiping its category, due date, class,
 * lesson link and notes. Each field is declared fresh, `.optional()`, with no
 * default.
 */
export const UpdateTaskSchema = z
  .object({
    title: shortText(LIMITS.taskTitleChars).optional(),
    category: z.enum(TASK_CATEGORIES).optional(),
    dueDate: isoDate.nullable().optional(),
    classId: uuid.nullable().optional(),
    lessonId: uuid.nullable().optional(),
    notes: z.string().trim().max(LIMITS.noteChars).optional(),
    remindAt: z.string().datetime().nullable().optional(),
    completed: z.boolean().optional(),
  })
  .strict();

/* ------------------------------------------------------------------- class log */

export const CreateClassLogSchema = z
  .object({
    classId: uuid,
    subjectId: uuid,
    topicId: uuid.nullable().default(null),
    termId: uuid.nullable().default(null),
    lessonId: uuid.nullable().default(null),
    taughtOn: isoDate,
    whatWasTaught: z.string().trim().max(LIMITS.noteChars).default(''),
    whatWorked: z.string().trim().max(LIMITS.noteChars).default(''),
    commonMistakes: z.string().trim().max(LIMITS.noteChars).default(''),
    nextStep: z.string().trim().max(LIMITS.noteChars).default(''),
  })
  .strict();

/* ------------------------------------------------------------------- resources */

export const ShareResourceSchema = z
  .object({
    resourceType: z.enum(['lesson', 'quiz', 'worksheet', 'link', 'file']),
    resourceId: uuid,
    /** Sharing a lesson shares the lesson only. It never implies notes or results. */
    shareWith: z.enum(['workspace']).default('workspace'),
  })
  .strict();

/**
 * A DIKSHA search. Every field optional except the paging cap, because a
 * teacher browsing by class and subject alone is the commonest case.
 */
export const DikshaSearchQuerySchema = z
  .object({
    q: z.string().trim().max(120).default(''),
    /** "6", not "Class 6" — the route adds the prefix DIKSHA expects. */
    grade: z.string().trim().max(10).default(''),
    subject: z.string().trim().max(60).default(''),
    medium: z.string().trim().max(40).default('English'),
    board: z.string().trim().max(60).default(''),
    limit: z.coerce.number().int().min(1).max(30).default(20),
  })
  .strict();

export const CreateResourceLinkSchema = z
  .object({
    title: shortText(200),
    url: z.string().url().max(2000),
    subjectId: uuid.nullable().default(null),
    grade: z.string().trim().max(20).default(''),
    language: z.enum(LANGUAGES).default('en'),
    notes: z.string().trim().max(LIMITS.noteChars).default(''),
  })
  .strict();

/* ----------------------------------------------------------------------- admin */

export const InviteTeacherSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    displayName: shortText(120),
    /**
     * `teacher` by default, so an existing caller that omits it cannot
     * accidentally create an administrator.
     *
     * `super_admin` is absent from `INVITABLE_ROLES` on purpose: there is one
     * owner, created out-of-band by `scripts/bootstrap-super-admin.mjs`, and no
     * endpoint in the deployed application can mint another.
     */
    role: z.enum(INVITABLE_ROLES).default('teacher'),
  })
  .strict();

/**
 * One teacher's daily AI allowance.
 *
 * `null` clears the override and returns them to the school's number, which is
 * why it is nullable rather than "set it to the default" — a school that later
 * raises its own ceiling should carry every un-overridden teacher along
 * without anyone editing rows one at a time.
 */
/**
 * A teacher's OWN Groq key. School quotas still apply.
 *
 * The key is WRITE-ONLY from here on: no route returns it, no response carries
 * it, and the only thing ever shown back is the last four characters. See
 * worker/crypto.ts for why the plaintext never reaches Postgres.
 */
/*
 * Groq-only, on purpose. Gemini needs no personal key -- it runs on the
 * school's own shared `GEMINI_API_KEY`, the same simple model `AI_PROVIDERS`
 * already uses for lesson/quiz generation. A personal key only ever existed
 * here because NVIDIA Build issues one per developer account with no shared
 * school tier; Gemini has no such requirement, so there is nothing to collect.
 */
export const SetAiKeySchema = z
  .object({
    provider: z.literal('groq'),
    apiKey: z.string().max(2048),
  })
  .strict()
  .transform(({ provider, apiKey }, ctx) => {
    const key = apiKey.trim();

    let message: string | undefined;
    if (key.length < 20) {
      message = 'This key looks incomplete. Copy the full key from your provider.';
    } else if (key.length > 200) {
      message = 'Paste only the API key. The copied text is longer than 200 characters.';
    } else if (!/^gsk_[A-Za-z0-9]+$/.test(key)) {
      message = 'A Groq key starts with gsk_';
    }
    if (message) ctx.addIssue({ code: 'custom', path: ['apiKey'], message });

    return { provider, apiKey: key };
  });
export type SetAiKeyInput = z.infer<typeof SetAiKeySchema>;

export const AiKeyProviderQuerySchema = z
  .object({ provider: z.literal('groq').default('groq') })
  .strict();

export const SetTeacherAiLimitSchema = z
  .object({ dailyLimit: z.number().int().min(0).max(500).nullable() })
  .strict();

export const SetMembershipStatusSchema = z
  .object({
    // `invited` is deliberately absent: it is a state the system assigns when an
    // invitation is created, not one an administrator can move a teacher back
    // into. Suspend or reactivate instead.
    status: z.enum(['active', 'suspended']),
    reason: z.string().trim().max(300).default(''),
  })
  .strict();

export const UpdateSchoolSettingsSchema = z
  .object({
    name: shortText(120).optional(),
    timezone: z.string().trim().max(64).optional(),
    teachingDays: z.array(z.enum(WEEKDAYS)).max(7).optional(),
    aiPerTeacherPerDay: z.number().int().min(0).max(500).nullable().optional(),
    aiPerWorkspacePerDay: z.number().int().min(0).max(2000).nullable().optional(),
    defaultLanguage: z.enum(LANGUAGES).optional(),
    /*
     * Which AI to use. An allowlist, not free text: the value reaches a
     * provider factory, and `.strict()` plus `z.enum` is what stops an
     * unexpected string getting that far. Whether the chosen provider is
     * actually usable (an adapter exists AND its key is present) is checked in
     * the Worker, because that depends on the deployment rather than the request.
     *
     * There is deliberately no field for an API key. Keys are Worker secrets;
     * accepting one here would put it in a request body, a database row, an
     * audit entry and every later settings response.
     */
    aiProvider: z.enum(AI_PROVIDERS).optional(),
    // null clears the pin and returns to the Worker's default for the provider.
    aiModel: shortText(120).nullable().optional(),
    aiReasoningEffort: z.enum(AI_REASONING_EFFORTS).nullable().optional(),
    /**
     * Tried once when the chosen provider is out of quota or refuses the call.
     * null disables failover.
     *
     * A second PROVIDER, not a second key: every API key in one Groq account
     * draws on one organisation-wide pool, so extra keys buy nothing, and
     * extra accounts are forbidden by Groq's acceptable-use policy. Two
     * different companies' free tiers are genuinely independent.
     */
    aiFallbackProvider: z.enum(AI_PROVIDERS).nullable().optional(),
    /*
     * The school's location, for the weather shown beside the greeting in the
     * teacher header (0042). `latitude`/`longitude` are a pair: both present,
     * or both null to clear it. `locationLabel` is display text only ("Vijayawada")
     * and plays no part in the weather lookup itself.
     */
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    locationLabel: z.string().trim().max(120).optional(),
  })
  .strict()
  .refine(
    (v) => {
      // Neither touched: fine, this PATCH is not about location.
      if (v.latitude === undefined && v.longitude === undefined) return true;
      // Touched: both must be present, and both null or both a number.
      return v.latitude !== undefined && v.longitude !== undefined && (v.latitude === null) === (v.longitude === null);
    },
    {
      message: 'latitude and longitude must be set together, or cleared together',
      path: ['longitude'],
    },
  );

/* ---------------------------------------------------------------- notifications */

export const PushSubscribeSchema = z
  .object({
    endpoint: z.string().url().max(1000),
    keys: z
      .object({
        p256dh: z.string().min(1).max(200),
        auth: z.string().min(1).max(100),
      })
      .strict(),
    /** Local time the teacher wants the reminder, in the school timezone. */
    reminderTime: localTime.default('07:00'),
  })
  .strict();

/* --------------------------------------------------------------------- imports */

export const ImportCommitSchema = z
  .object({
    /** The id returned by the preview call. Binds a commit to one previewed file. */
    previewId: uuid,
    /** Row numbers the teacher chose to import. */
    acceptRows: z.array(z.number().int().min(0).max(LIMITS.importRows)).max(LIMITS.importRows),
  })
  .strict();

/* --------------------------------------------------------------------- queries */

/**
 * Close or re-open a carry-forward.
 *
 * A boolean, not a timestamp: the server decides when "now" is. Accepting a
 * client-supplied date would let a device with a wrong clock, or a crafted
 * request, backdate when a topic was taught — and that record feeds the Review
 * screen a head teacher reads.
 */
export const ResolveCarryForwardSchema = z.object({ resolved: z.boolean() }).strict();

/* ----------------------------------------------------------------- trash */

/**
 * The four kinds of thing that can be thrown away.
 *
 * Classes and subjects are deliberately absent: they already archive
 * reversibly, and two recovery systems for one idea is how a teacher ends up
 * looking in the wrong place. Tasks, timetable slots and holidays are absent
 * because they take seconds to recreate, and a trash full of them is a trash
 * nobody reads.
 */
export const TRASH_KINDS = ['lesson', 'quiz', 'topic', 'resource'] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export const RestoreFromTrashSchema = z
  .object({
    kind: z.enum(TRASH_KINDS),
    id: uuid,
  })
  .strict();

/**
 * Emptying the trash. Both fields absent means everything.
 *
 * `.strict()` as everywhere: the two ids that decide WHOSE trash this is --
 * the workspace and the owner -- are never in the body. They come from the
 * session, and the Postgres function re-reads them from `auth.uid()` rather
 * than trusting the Worker (CLAUDE.md rule 2).
 */
export const EmptyTrashSchema = z
  .object({
    kind: z.enum(TRASH_KINDS).nullable().default(null),
    id: uuid.nullable().default(null),
  })
  .strict();

export const ListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(LIMITS.pageSize).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    subjectId: uuid.optional(),
    classId: uuid.optional(),
    termId: uuid.optional(),
    /**
     * Narrow to the content attached to one lesson.
     *
     * Added because its absence was a classroom-visible defect: the offline
     * bundler had no way to ask "the quiz for THIS lesson", so it took the
     * first of the teacher's 50 most recently updated quizzes and stored that
     * quiz's ANSWER KEY against this lesson. In airplane mode Class Mode then
     * projected an unrelated quiz and revealed its answers.
     */
    lessonId: uuid.optional(),
    /**
     * Whose rows to list. Administrators only; for anyone else it resolves to
     * themselves, so a teacher adding it by hand sees their own.
     */
    teacherId: uuid.optional(),
    grade: z.string().trim().max(20).optional(),
    language: z.enum(LANGUAGES).optional(),
    status: z.enum(CONTENT_STATUSES).optional(),
    search: z.string().trim().max(120).optional(),
    scope: z.enum(['mine', 'shared', 'all']).default('mine'),
  })
  .strict();
export type ListQuery = z.infer<typeof ListQuerySchema>;

/**
 * Whose timetable to show. Administrators only; a teacher always sees theirs.
 */
/** A list scoped to one teacher. Administrators only; others see their own. */
export const TeacherScopeQuerySchema = z
  .object({ teacherId: uuid.optional() })
  .strict();

export const ScheduleScopeQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    teacherId: uuid.optional(),
  })
  .strict();

export const DateRangeQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
  })
  .strict()
  .refine((v) => v.from <= v.to, { message: 'from must not be after to', path: ['to'] });
