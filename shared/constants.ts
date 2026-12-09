/**
 * Values that must agree across the client, the Worker and the database.
 * Anything here that is also a Postgres enum is mirrored in
 * supabase/migrations/0001_core.sql — change both together.
 */

/** Output languages. Independent of the subject: a Science lesson can be written in Telugu. */
/**
 * AI providers this build has an adapter for. Mirrors the CHECK constraint on
 * `workspaces.ai_provider` (migration 0012) — add to both or the database will
 * refuse a value the UI offers.
 *
 * Order matters: it is the order the admin screen lists them in, and the first
 * entry is the default for a new workspace.
 */
/**
 * The grades a school teaches, 1 to 10.
 *
 * A LIST, not a range check, because it is also the order the syllabus and
 * class pickers display — and "Class 10" must sort after "Class 9", which it
 * does not if the values are compared as text.
 *
 * Grades are stored as text on `classes.grade`, so a school that names them
 * differently ("Nursery", "XI") is not blocked: this is what the UI OFFERS, not
 * what the database permits. The all-subject rule applies to grades too.
 */
export const GRADES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] as const;
export type Grade = (typeof GRADES)[number];

/** How a grade is written in front of a teacher. */
export function gradeLabel(grade: string): string {
  return `Class ${grade}`;
}

export const AI_PROVIDERS = ['groq', 'gemini'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

// The same two providers a teacher can pick in chat, the Assistant, and the
// lesson editor. One set, not two: NVIDIA used to be the second chat option,
// with its own personal-key, trial-vs-production machinery (removed). Gemini
// needs none of that -- it works the same simple, shared-key way Groq already
// does, so it is the same type as the system-wide provider choice rather than
// a parallel one.
export const CHAT_AI_PROVIDERS = AI_PROVIDERS;
export type ChatAiProvider = AiProviderName;
export const CHAT_AI_PROVIDER_LABELS = { groq: 'Groq', gemini: 'Google Gemini' } as const;

/**
 * The single-letter badge in the chat provider picker. NOT the label's first
 * character: "Groq" and "Google Gemini" both start with G, which would make
 * the two badges identical and the picker unreadable at a glance.
 */
export const CHAT_AI_PROVIDER_MARKS = { groq: 'Q', gemini: 'G' } as const;


/**
 * What to call each one in front of a person, and whether it can be free.
 *
 * `groq` is GroqCloud (console.groq.com), NOT xAI's Grok (api.x.ai). They are
 * different companies, the names differ by one letter, and only one of them has
 * a free tier — so the label is spelled out to stop a Super Admin picking the
 * wrong thing on the strength of a headline.
 */
export const AI_PROVIDER_LABELS: Record<AiProviderName, string> = {
  groq: 'Groq (GroqCloud) — free tier',
  gemini: 'Google Gemini — free tier',
};

export const AI_REASONING_EFFORTS = ['low', 'medium', 'high'] as const;
export type AiReasoningEffort = (typeof AI_REASONING_EFFORTS)[number];

export const LANGUAGES = ['en', 'te', 'both'] as const;
export type Language = (typeof LANGUAGES)[number];

export const LANGUAGE_LABELS: Record<Language, string> = {
  en: 'English',
  te: 'తెలుగు (Telugu)',
  both: 'Both / రెండూ',
};

/**
 * Mirrors the `app_role` enum (migration 0014). Ordered most to least
 * privileged, which is also the order the admin screen lists them in.
 */
export const ROLES = ['super_admin', 'admin', 'teacher'] as const;
export type Role = (typeof ROLES)[number];

/**
 * What each role is called in front of a person, and what it means.
 *
 * Written out because "Super Admin" and "Administrator" are not
 * self-explanatory to a school: the difference that matters to them is who can
 * appoint whom, and who decides what the school spends.
 */
export const ROLE_LABELS: Record<Role, string> = {
  super_admin: 'Owner',
  admin: 'Administrator',
  teacher: 'Teacher',
};

/**
 * What each role may do, in the words a teacher reads.
 *
 * The line between the owner and the office is the one that matters and it is
 * stated in both directions, because an administrator reading this should know
 * what they cannot do and a teacher should know who can read their work. The
 * database draws the same line: `app_is_super_admin` in 0028, not
 * `app_is_admin`.
 */
export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  super_admin:
    'Everything an administrator can do, plus appointing administrators, choosing the AI provider and its limits, and reading any teacher\u2019s lessons, results, class logs and syllabus.',
  admin:
    'Invite, suspend and reinstate teachers, enter the school timetable, edit school settings, and read the audit log. Cannot appoint administrators, and cannot see a teacher\u2019s lessons, results or class logs.',
  teacher:
    'Their own classes, lessons and results. The head of the school can read them; another teacher cannot.',
};

/**
 * Whether a role may reach the administration area.
 *
 * A named predicate because the two-way check it replaces (`role ===
 * 'super_admin'`) was wrong in four places the moment a third role existed: it
 * locked administrators out of the area that is their whole job, and in one
 * place it labelled them "Teacher".
 *
 * This decides what the interface OFFERS. What it permits is decided by
 * `requireAdmin` in the Worker and by RLS; see migration 0014.
 */
export function canAdminister(role: Role | undefined | null): boolean {
  return role === 'super_admin' || role === 'admin';
}

/** Roles a Super Admin may invite somebody as. Never `super_admin`. */
export const INVITABLE_ROLES = ['admin', 'teacher'] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'suspended'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const WEEKDAY_LABELS: Record<Weekday, string> = {
  monday: 'Mon',
  tuesday: 'Tue',
  wednesday: 'Wed',
  thursday: 'Thu',
  friday: 'Fri',
  saturday: 'Sat',
  sunday: 'Sun',
};

/** Postgres `date_part('isodow')` is 1=Monday..7=Sunday. Keep this aligned with WEEKDAYS. */
export function weekdayFromIsoDow(isoDow: number): Weekday {
  const index = isoDow - 1;
  const day = WEEKDAYS[index];
  if (!day) throw new Error(`isoDow out of range: ${isoDow}`);
  return day;
}

/**
 * How the chatbot writes BACK. Deliberately separate from `LANGUAGES`.
 *
 * `LANGUAGES` describes saved teaching material — a lesson, a worksheet, a
 * quiz — and those have exactly two scripts a pupil can read. Tenglish is not
 * one of them: you would not print a Tenglish worksheet or project it for a
 * Telugu lesson, because pupils need correct Telugu script.
 *
 * Tenglish is for the CONVERSATION, where the audience is the teacher. Keeping
 * it out of `LANGUAGES` is what stops it ever reaching a pupil-facing document.
 *
 * Note what is NOT here: anything about the language the teacher TYPES. The
 * model already understands Tenglish input with no instruction at all
 * (measured), so typing is free everywhere in the app and needs no setting.
 */
export const CHAT_STYLES = ['en', 'tenglish', 'both'] as const;
export type ChatStyle = (typeof CHAT_STYLES)[number];

export const CHAT_STYLE_LABELS: Record<ChatStyle, string> = {
  en: 'English',
  tenglish: 'Tenglish',
  both: 'Telugu + English',
};

/** What the chatbot is being asked to do. */
export const CHAT_TOPICS = ['teaching', 'app'] as const;
export type ChatTopic = (typeof CHAT_TOPICS)[number];

export const ASSISTANT_MODES = ['explain', 'quiz', 'worksheet', 'translate', 'ask'] as const;
export type AssistantMode = (typeof ASSISTANT_MODES)[number];

export const ASSISTANT_MODE_LABELS: Record<AssistantMode, string> = {
  explain: 'Explain a Topic',
  quiz: 'Generate a Quiz',
  worksheet: 'Create a Worksheet',
  translate: 'Translate',
  ask: 'Ask a Question',
};

/** Draft material cannot be used in class until a teacher approves it. */
export const CONTENT_STATUSES = ['draft', 'approved', 'archived'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

/**
 * Hard input bounds, enforced server-side on every request (security check 16).
 * The client mirrors them only to give earlier feedback.
 */
export const LIMITS = {
  /** Free-form teacher text pasted into an AI request. */
  aiContextChars: 4000,
  aiTopicChars: 200,
  aiQuestionChars: 1000,
  lessonTitleChars: 200,
  sectionBodyChars: 20000,
  noteChars: 5000,
  taskTitleChars: 200,
  /** Private Supabase Storage attachment ceiling. Free plan gives 1 GB total. */
  attachmentBytes: 5 * 1024 * 1024,
  attachmentsPerLesson: 10,
  /** Spreadsheet import ceilings — see worker/sheets/read.ts for the zip-bomb guards. */
  importFileBytes: 2 * 1024 * 1024,
  importRows: 2000,
  /** Offline download ceiling per account, to keep IndexedDB bounded on a phone. */
  offlineLessons: 200,
  quizQuestions: 50,
  /** Pagination ceiling for every list endpoint. */
  pageSize: 100,
} as const;

/** Content types accepted for private attachments (security check 21). */
export const ALLOWED_ATTACHMENT_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type AllowedAttachmentType = (typeof ALLOWED_ATTACHMENT_TYPES)[number];

export const ALLOWED_IMPORT_TYPES = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
] as const;

export const TIMEZONE_FALLBACK = 'Asia/Kolkata';
