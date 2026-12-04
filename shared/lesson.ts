/**
 * The lesson document.
 *
 * Shape decision (ADR-006, informed by Oak's Aila): a lesson body is a map keyed by
 * section, not a free-form blob and not a prose string. Three properties follow from
 * that and all three are requirements in the brief:
 *
 *  1. Regenerating one section writes only `sections[key]`. Teacher edits in every
 *     other section are untouched *because they are not in the write path*, not
 *     because a merge rule remembered to spare them.
 *  2. Each section carries its own `origin` and `revision`, so the UI can label
 *     exactly which parts came from the model and which the teacher wrote.
 *  3. The projector projection (shared/present.ts) can allowlist section kinds.
 *
 * Subject-appropriate content rides in the same sections for every subject, so a
 * custom subject a teacher invents today works through the identical editor, schema,
 * validator, printer and offline path as Maths. There is no per-subject branch.
 */

import { z } from 'zod';
import { LIMITS, LANGUAGES } from './constants.js';
import { DiagramSchema } from './diagram.js';

export const SECTION_KINDS = [
  'objectives',
  'materials',
  'explanation',
  'board_examples',
  'activity',
  'practice',
  'assessment',
  'teacher_notes',
] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

/**
 * Canonical display order. Printing, Class Mode, the editor and the prompt all read
 * this one list, so a section cannot appear in a different order in two places.
 */
export const SECTION_ORDER: readonly SectionKind[] = SECTION_KINDS;

export const SECTION_LABELS: Record<SectionKind, string> = {
  objectives: 'Learning objectives',
  materials: 'Materials',
  explanation: 'Explanation',
  board_examples: 'Board examples',
  activity: 'Activity',
  practice: 'Practice',
  assessment: 'Assessment',
  teacher_notes: 'Teacher notes',
};

/**
 * Where a section's current content came from. `ai_edited` means the model drafted it
 * and the teacher has since changed it — regenerating that section warns first.
 */
export const SECTION_ORIGINS = ['ai', 'teacher', 'ai_edited'] as const;
export type SectionOrigin = (typeof SECTION_ORIGINS)[number];

/**
 * A bilingual body. When the lesson language is `both`, `en` and `te` are paired and
 * rendered side by side, which is what "Pair related sections in bilingual output"
 * requires. For a single-language lesson only the matching field is filled.
 */
export const BilingualTextSchema = z
  .object({
    en: z.string().max(LIMITS.sectionBodyChars).default(''),
    te: z.string().max(LIMITS.sectionBodyChars).default(''),
  })
  .strict();
export type BilingualText = z.infer<typeof BilingualTextSchema>;

export const LessonSectionSchema = z
  .object({
    kind: z.enum(SECTION_KINDS),
    body: BilingualTextSchema,
    /** Bullet items rendered as a list. Objectives and materials use this. */
    items: z.array(BilingualTextSchema).max(30).default([]),
    /** Validated, renderable diagram data. Never free-form SVG or HTML. */
    diagrams: z.array(DiagramSchema).max(6).default([]),
    origin: z.enum(SECTION_ORIGINS).default('teacher'),
    revision: z.number().int().min(0).default(0),
    /** Set when the model wrote this revision; lets the UI show "AI draft". */
    generatedAt: z.string().datetime().nullable().default(null),
  })
  .strict();
export type LessonSection = z.infer<typeof LessonSectionSchema>;

/**
 * Per-section schemas used to validate a single regenerated section.
 * `POST /api/ai/regenerate` validates against exactly one of these, so a model
 * response that is malformed for the requested section cannot be written at all.
 */
export const sectionSchemas: Record<SectionKind, z.ZodType<LessonSection>> = Object.fromEntries(
  SECTION_KINDS.map((kind) => [
    kind,
    LessonSectionSchema.refine((s) => s.kind === kind, {
      message: `section must be of kind "${kind}"`,
    }) as z.ZodType<LessonSection>,
  ]),
) as Record<SectionKind, z.ZodType<LessonSection>>;

/**
 * Instructions the model receives for each section, and the rules the validator
 * enforces. Keeping the prompt text next to the schema is the Aila pattern: the
 * specification and the validator cannot drift apart if they live in one table.
 */
export interface SectionSpec {
  readonly label: string;
  readonly guidance: string;
  readonly wantsItems: boolean;
  readonly allowsDiagrams: boolean;
  /** Never sent to the model and never projected to the classroom. */
  readonly teacherOnly: boolean;
}

export const SECTION_SPECS: Record<SectionKind, SectionSpec> = {
  objectives: {
    label: 'Learning objectives',
    guidance:
      'Two to four observable objectives, each starting with a verb a teacher can check in the lesson. No meta-commentary.',
    wantsItems: true,
    allowsDiagrams: false,
    teacherOnly: false,
  },
  materials: {
    label: 'Materials',
    guidance:
      'Only items an ordinary classroom has, or that the teacher listed. Do not assume a projector, printer or internet connection unless the context says so.',
    wantsItems: true,
    allowsDiagrams: false,
    teacherOnly: false,
  },
  explanation: {
    label: 'Explanation',
    guidance:
      'The core teaching content, pitched at the stated grade. Build from what the class already knows. Define each new term the first time it appears.',
    wantsItems: false,
    allowsDiagrams: true,
    teacherOnly: false,
  },
  board_examples: {
    label: 'Board examples',
    guidance:
      'Worked examples a teacher can copy onto a blackboard, each with its steps shown. For Maths, every number must be arithmetically correct and every diagram must match the numbers in its example.',
    wantsItems: true,
    allowsDiagrams: true,
    teacherOnly: false,
  },
  activity: {
    label: 'Activity',
    guidance:
      'One age-appropriate activity that fits the stated duration, with the teacher and pupil actions separated. Say how long it runs.',
    wantsItems: false,
    allowsDiagrams: true,
    teacherOnly: false,
  },
  practice: {
    label: 'Practice',
    guidance:
      'Practice items pupils attempt independently, ordered from easier to harder. Do not include the answers here — scoring guidance belongs in Assessment.',
    wantsItems: true,
    allowsDiagrams: true,
    teacherOnly: false,
  },
  assessment: {
    label: 'Assessment',
    guidance:
      'How the teacher checks the objectives were met, with answers or scoring guidance. This section is for the teacher.',
    wantsItems: true,
    allowsDiagrams: false,
    teacherOnly: true,
  },
  teacher_notes: {
    label: 'Teacher notes',
    guidance:
      'Likely misconceptions and what to do about them, plus timing warnings. Never shown to a class.',
    wantsItems: true,
    allowsDiagrams: false,
    teacherOnly: true,
  },
};

/** Where a claim in the lesson came from. The model may not invent entries here. */
export const SOURCE_KINDS = ['teacher_text', 'teacher_file', 'link'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const LessonSourceSchema = z
  .object({
    kind: z.enum(SOURCE_KINDS),
    label: z.string().min(1).max(300),
    /** Only set for `link`; validated as http(s) and never auto-fetched by the server. */
    url: z.string().url().max(2000).nullable().default(null),
    /** Only set for `teacher_file`; a Supabase Storage object id the teacher owns. */
    attachmentId: z.string().uuid().nullable().default(null),
  })
  .strict();
export type LessonSource = z.infer<typeof LessonSourceSchema>;

export const LessonBodySchema = z
  .object({
    version: z.literal(1),
    language: z.enum(LANGUAGES),
    sections: z.record(z.enum(SECTION_KINDS), LessonSectionSchema),
    /**
     * Teacher-provided material this lesson was built from. Empty is a valid and
     * honest answer; the model is instructed to leave it empty rather than invent
     * a citation, and to put the gap in `assumptions` instead.
     */
    sources: z.array(LessonSourceSchema).max(20).default([]),
    /**
     * Statements the model had to assume because the teacher did not supply the
     * material. Surfaced above the draft so the teacher can correct or supply it.
     * Adopted from Lesson Loom's `assumptions[]`.
     */
    assumptions: z.array(z.string().max(500)).max(10).default([]),
  })
  .strict();
export type LessonBody = z.infer<typeof LessonBodySchema>;

export function emptySection(kind: SectionKind): LessonSection {
  return {
    kind,
    body: { en: '', te: '' },
    items: [],
    diagrams: [],
    origin: 'teacher',
    revision: 0,
    generatedAt: null,
  };
}

export function emptyLessonBody(language: LessonBody['language'] = 'en'): LessonBody {
  const sections = {} as Record<SectionKind, LessonSection>;
  for (const kind of SECTION_KINDS) sections[kind] = emptySection(kind);
  return { version: 1, language, sections, sources: [], assumptions: [] };
}

/** True when a section has any content a teacher would recognise as written. */
export function sectionHasContent(section: LessonSection | undefined): boolean {
  if (!section) return false;
  if (section.body.en.trim() || section.body.te.trim()) return true;
  if (section.items.some((i) => i.en.trim() || i.te.trim())) return true;
  return section.diagrams.length > 0;
}

/**
 * Replace one section, preserving every other section byte for byte.
 * The single write path used by sectional regeneration and by the editor.
 */
export function replaceSection(
  body: LessonBody,
  kind: SectionKind,
  next: LessonSection,
): LessonBody {
  const previous = body.sections[kind];
  return {
    ...body,
    sections: {
      ...body.sections,
      [kind]: { ...next, kind, revision: (previous?.revision ?? 0) + 1 },
    },
  };
}

/**
 * Which language of a section could be filled in from the other, or null.
 *
 * This is the safety rule behind the editor's "Fill in Telugu" / "Fill in
 * English" control, and it is a named function rather than an inline condition
 * because the whole value of the feature rests on it: a machine translation
 * must never land on top of words a teacher wrote herself.
 *
 * So it answers only for the ONE state where that cannot happen -- exactly one
 * side written, the other empty. With both sides written there is something to
 * destroy and `Rewrite` is the honest control; with neither there is nothing to
 * translate from.
 *
 * Whitespace does not count as written, or a stray newline in the Telugu box
 * would hide the control for the rest of the lesson's life.
 */
export function fillableSide(section: LessonSection): 'en' | 'te' | null {
  const hasEnglish = section.body.en.trim().length > 0;
  const hasTelugu = section.body.te.trim().length > 0;
  if (hasEnglish && !hasTelugu) return 'te';
  if (hasTelugu && !hasEnglish) return 'en';
  return null;
}

/** Marks an AI-drafted section as teacher-edited once its text actually changes. */
export function markEdited(section: LessonSection): LessonSection {
  if (section.origin === 'ai') return { ...section, origin: 'ai_edited' };
  return section;
}
