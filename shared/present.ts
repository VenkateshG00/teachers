/**
 * The projector projection.
 *
 * This is the Chalkwright pattern (docs/REFERENCES.md §1): what may appear on a
 * classroom screen is decided by an ALLOWLIST in the domain layer, not by a
 * stylesheet. Class Mode and the student print view render only what comes out of
 * here, so "the answer leaked onto the projector" is not a CSS bug that can happen —
 * the answer is not in the object the component receives.
 *
 * Two consequences worth stating, because they are easy to undo by accident:
 *  - `PresentationLesson` has no field that could hold teacher notes or assessment
 *    guidance. Adding one would be a visible, reviewable type change.
 *  - `PresentationQuestion` has no `answer` field. The reveal action fetches the
 *    answer separately from the teacher-side payload, which is a distinct call the
 *    teacher initiates. See src/screens/ClassMode.tsx.
 */

import { SECTION_ORDER, SECTION_SPECS, sectionHasContent } from './lesson.js';
import type { LessonBody, SectionKind, BilingualText } from './lesson.js';
import type { QuizBody, QuizQuestion, QuestionType } from './quiz.js';
import type { Diagram } from './diagram.js';
import type { Language } from './constants.js';

/** Section kinds that may ever reach a classroom screen. Derived, not hand-listed. */
export const PRESENTABLE_SECTIONS: readonly SectionKind[] = SECTION_ORDER.filter(
  (kind) => !SECTION_SPECS[kind].teacherOnly,
);

export interface PresentationSection {
  readonly kind: SectionKind;
  readonly label: string;
  readonly body: BilingualText;
  readonly items: readonly BilingualText[];
  readonly diagrams: readonly Diagram[];
}

export interface PresentationLesson {
  readonly title: string;
  readonly language: Language;
  readonly sections: readonly PresentationSection[];
}

export interface PresentationQuestion {
  readonly id: string;
  readonly type: QuestionType;
  readonly index: number;
  readonly prompt: BilingualText;
  readonly choices: readonly { id: string; text: BilingualText }[];
  readonly diagrams: readonly Diagram[];
  readonly points: number;
  /** Whether an answer exists at all, so the UI can show or hide the Reveal control. */
  readonly hasAnswer: boolean;
}

export interface PresentationQuiz {
  readonly language: Language;
  readonly instructions: BilingualText;
  readonly questions: readonly PresentationQuestion[];
}

/**
 * Builds the classroom-safe view of a lesson.
 * Empty sections are dropped so the teacher does not page past blank slides.
 */
export function toPresentation(title: string, body: LessonBody): PresentationLesson {
  const sections: PresentationSection[] = [];

  for (const kind of PRESENTABLE_SECTIONS) {
    const section = body.sections[kind];
    if (!sectionHasContent(section)) continue;
    sections.push({
      kind,
      label: SECTION_SPECS[kind].label,
      body: section.body,
      items: section.items,
      diagrams: section.diagrams,
    });
  }

  return { title, language: body.language, sections };
}

/**
 * Builds the classroom-safe view of a quiz.
 * Note there is no code path here that copies `question.answer` — it is read only to
 * set the `hasAnswer` boolean.
 */
export function toPresentationQuiz(body: QuizBody): PresentationQuiz {
  return {
    language: body.language,
    instructions: body.instructions,
    questions: body.questions.map((question, index) => ({
      id: question.id,
      type: question.type,
      index,
      prompt: question.prompt,
      choices: question.choices.map((c) => ({ id: c.id, text: c.text })),
      diagrams: question.diagrams,
      points: question.points,
      hasAnswer: hasUsableAnswer(question),
    })),
  };
}

function hasUsableAnswer(question: QuizQuestion): boolean {
  const answer = question.answer;
  if (!answer) return false;
  if (answer.choiceId) return true;
  if (answer.expected && (answer.expected.en.trim() || answer.expected.te.trim())) return true;
  return answer.criteria.length > 0;
}

/**
 * Runtime assertion used by tests and by the Worker before it serves a presentation
 * payload. Belt and braces over the type system: if a future refactor widens one of
 * these objects, this fails loudly rather than leaking quietly.
 */
export function assertNoTeacherContent(payload: unknown): void {
  const forbidden = ['answer', 'rationale', 'teacher_notes', 'teacherNotes', 'assessment'];
  const seen = new WeakSet<object>();

  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${path}[${i}]`));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (forbidden.includes(key)) {
        throw new Error(`presentation payload contains teacher-only key "${key}" at ${path}`);
      }
      walk(value, `${path}.${key}`);
    }
  };

  walk(payload, '$');
}
