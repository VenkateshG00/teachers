/**
 * Response schemas sent to the provider for structured output.
 *
 * These are OpenAPI-subset JSON Schemas, which is what Gemini's `responseSchema`
 * accepts. They are NOT the validation boundary — `shared/lesson.ts`,
 * `shared/quiz.ts` and `shared/diagram.ts` are, and every response is re-parsed
 * through those before anything is stored. Constraining the model as well simply
 * means far fewer responses have to be rejected.
 *
 * One shape deserves explanation: a diagram is a discriminated union in Zod, but
 * the OpenAPI subset cannot express that. So the schema here is a single flat
 * object with `kind` as an enum and every variant's fields optional. Zod then
 * discriminates on `kind` and rejects anything that does not fit the chosen
 * variant, and `checkDiagramConsistency` rejects anything self-contradictory.
 */

import { DIAGRAM_KINDS } from '../../shared/diagram.js';
import { SECTION_KINDS } from '../../shared/lesson.js';
import { QUESTION_TYPES } from '../../shared/quiz.js';

const bilingual = {
  type: 'object',
  description: 'Text in English and Telugu. Fill only the languages requested.',
  properties: {
    en: { type: 'string' },
    te: { type: 'string' },
  },
  required: ['en', 'te'],
} as const;

const diagram = {
  type: 'object',
  description: 'Validated diagram data. Only fill the fields belonging to the chosen kind.',
  properties: {
    kind: { type: 'string', enum: [...DIAGRAM_KINDS] },
    caption: { type: 'string' },
    // groups
    groups: { type: 'integer' },
    perGroup: { type: 'integer' },
    total: { type: 'integer' },
    itemLabel: { type: 'string' },
    // array — named distinctly so they cannot collide with the comparison
    // table's `rows` / `columns`, which are arrays. worker/routes/ai.ts maps
    // these back to the domain field names.
    arrayRows: { type: 'integer' },
    arrayColumns: { type: 'integer' },
    product: { type: 'integer' },
    // number_line
    min: { type: 'integer' },
    max: { type: 'integer' },
    step: { type: 'integer' },
    marks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { value: { type: 'number' }, label: { type: 'string' } },
        required: ['value'],
      },
    },
    // fraction_bar
    parts: { type: 'integer' },
    shaded: { type: 'integer' },
    // bar_chart
    axisLabel: { type: 'string' },
    bars: {
      type: 'array',
      items: {
        type: 'object',
        properties: { label: { type: 'string' }, value: { type: 'number' } },
        required: ['label', 'value'],
      },
    },
    // labeled_diagram
    subject: { type: 'string' },
    labels: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
        },
        required: ['text', 'x', 'y'],
      },
    },
    // timeline
    events: {
      type: 'array',
      items: {
        type: 'object',
        properties: { when: { type: 'string' }, what: { type: 'string' } },
        required: ['when', 'what'],
      },
    },
    // comparison
    columns: { type: 'array', items: { type: 'string' } },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          attribute: { type: 'string' },
          values: { type: 'array', items: { type: 'string' } },
        },
        required: ['attribute', 'values'],
      },
    },
  },
  required: ['kind', 'caption'],
} as const;

const section = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...SECTION_KINDS] },
    body: bilingual,
    items: { type: 'array', items: bilingual, maxItems: 30 },
    diagrams: { type: 'array', items: diagram, maxItems: 4 },
  },
  required: ['kind', 'body', 'items', 'diagrams'],
} as const;

/** A whole lesson draft. */
export const LESSON_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'A short lesson title a teacher would write.' },
    sections: { type: 'array', items: section, minItems: 1, maxItems: SECTION_KINDS.length },
    assumptions: {
      type: 'array',
      description:
        'Anything you had to assume because the teacher did not supply the material. Empty if nothing was assumed. Never a substitute for a citation.',
      items: { type: 'string' },
      maxItems: 6,
    },
    usedTeacherSource: {
      type: 'boolean',
      description: 'True only if the teacher supplied source material and you used it.',
    },
  },
  required: ['title', 'sections', 'assumptions', 'usedTeacherSource'],
} as const;

/** One regenerated section. */
export const SECTION_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    section,
    assumptions: { type: 'array', items: { type: 'string' }, maxItems: 4 },
  },
  required: ['section', 'assumptions'],
} as const;

export const QUIZ_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    instructions: bilingual,
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          type: { type: 'string', enum: [...QUESTION_TYPES] },
          prompt: bilingual,
          choices: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, text: bilingual },
              required: ['id', 'text'],
            },
          },
          diagrams: { type: 'array', items: diagram, maxItems: 1 },
          points: { type: 'integer' },
          answer: {
            type: 'object',
            properties: {
              choiceId: { type: 'string' },
              expected: bilingual,
              rationale: bilingual,
              criteria: {
                type: 'array',
                maxItems: 6,
                items: {
                  type: 'object',
                  properties: { criterion: bilingual, maxPoints: { type: 'integer' } },
                  required: ['criterion', 'maxPoints'],
                },
              },
            },
          },
        },
        required: ['id', 'type', 'prompt', 'points', 'answer'],
      },
    },
    assumptions: { type: 'array', items: { type: 'string' }, maxItems: 4 },
  },
  required: ['title', 'instructions', 'questions', 'assumptions'],
} as const;

export const TRANSLATE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    translated: { type: 'string' },
    notes: {
      type: 'array',
      description: 'Only where a term genuinely has no direct equivalent.',
      items: { type: 'string' },
      maxItems: 5,
    },
  },
  required: ['translated', 'notes'],
} as const;

export const ANSWER_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    answer: bilingual,
    assumptions: { type: 'array', items: { type: 'string' }, maxItems: 4 },
  },
  required: ['answer', 'assumptions'],
} as const;
