/**
 * Diagrams are validated DATA, never markup.
 *
 * The brief's acceptance test is that "3 groups of 4 pencils" must show three groups
 * of four and must match `3 × 4 = 12`. That is only guaranteeable if the model emits
 * the numbers (`groups: 3, perGroup: 4`) and our own renderer draws them — if the
 * model emitted SVG or HTML we would be shipping unvalidated markup into the
 * classroom (and into the DOM: security check 19).
 *
 * So: the model picks a diagram kind and fills a small numeric payload, Zod bounds it,
 * `checkDiagramConsistency` re-derives any arithmetic the diagram asserts, and
 * src/components/Diagram.tsx renders it as SVG we control. A diagram whose caption
 * disagrees with its own numbers is rejected before it is ever stored.
 */

import { z } from 'zod';

export const DIAGRAM_KINDS = [
  'number_line',
  'array',
  'groups',
  'bar_chart',
  'fraction_bar',
  'labeled_diagram',
  'timeline',
  'comparison',
] as const;
export type DiagramKind = (typeof DIAGRAM_KINDS)[number];

const label = z.string().max(80);
const caption = z.string().max(300).default('');

/** A number line with optional marked points. Maths. */
const NumberLineSchema = z.object({
  kind: z.literal('number_line'),
  caption,
  min: z.number().int().min(-1000).max(1000),
  max: z.number().int().min(-1000).max(1000),
  step: z.number().int().min(1).max(100).default(1),
  marks: z
    .array(z.object({ value: z.number(), label: label.default('') }))
    .max(20)
    .default([]),
});

/** A rows x columns grid of identical counters. Maths multiplication. */
const ArraySchema = z.object({
  kind: z.literal('array'),
  caption,
  rows: z.number().int().min(1).max(12),
  columns: z.number().int().min(1).max(12),
  /** The product this array is meant to show. Cross-checked against rows x columns. */
  product: z.number().int().min(1).max(144),
  itemLabel: label.default('counter'),
});

/** N groups of M items. Maths grouping, the brief's worked example. */
const GroupsSchema = z.object({
  kind: z.literal('groups'),
  caption,
  groups: z.number().int().min(1).max(12),
  perGroup: z.number().int().min(1).max(12),
  total: z.number().int().min(1).max(144),
  itemLabel: label.default('item'),
});

const BarChartSchema = z.object({
  kind: z.literal('bar_chart'),
  caption,
  axisLabel: label.default(''),
  bars: z
    .array(z.object({ label, value: z.number().min(0).max(100_000) }))
    .min(1)
    .max(12),
});

/** A bar split into equal parts with some shaded. Fractions. */
const FractionBarSchema = z.object({
  kind: z.literal('fraction_bar'),
  caption,
  parts: z.number().int().min(2).max(20),
  shaded: z.number().int().min(0).max(20),
});

/** A simple box with callout labels. Science. */
const LabeledDiagramSchema = z.object({
  kind: z.literal('labeled_diagram'),
  caption,
  subject: label,
  /** Positions are fractions of the drawing area, so the renderer owns the geometry. */
  labels: z
    .array(
      z.object({
        text: label,
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
      }),
    )
    .min(1)
    .max(10),
});

/** Ordered events. Social Studies. */
const TimelineSchema = z.object({
  kind: z.literal('timeline'),
  caption,
  events: z
    .array(z.object({ when: z.string().max(40), what: z.string().max(160) }))
    .min(2)
    .max(12),
});

/** Side-by-side attributes. Social Studies and Science. */
const ComparisonSchema = z.object({
  kind: z.literal('comparison'),
  caption,
  columns: z.array(label).min(2).max(4),
  rows: z
    .array(z.object({ attribute: label, values: z.array(z.string().max(160)).min(2).max(4) }))
    .min(1)
    .max(10),
});

export const DiagramSchema = z.discriminatedUnion('kind', [
  NumberLineSchema,
  ArraySchema,
  GroupsSchema,
  BarChartSchema,
  FractionBarSchema,
  LabeledDiagramSchema,
  TimelineSchema,
  ComparisonSchema,
]);
export type Diagram = z.infer<typeof DiagramSchema>;

export interface DiagramProblem {
  readonly code: string;
  readonly message: string;
}

/**
 * Re-derives every arithmetic claim a diagram makes and compares it with the caption.
 *
 * Zod proves the shape; this proves the diagram is not self-contradictory. A model
 * that returns `groups: 3, perGroup: 4, total: 11` passes Zod and fails here, which
 * is exactly the class of error the brief's pencils example is testing for.
 */
export function checkDiagramConsistency(diagram: Diagram): DiagramProblem[] {
  const problems: DiagramProblem[] = [];
  const note = (code: string, message: string) => problems.push({ code, message });

  switch (diagram.kind) {
    case 'array': {
      const expected = diagram.rows * diagram.columns;
      if (diagram.product !== expected) {
        note(
          'array_product_mismatch',
          `${diagram.rows} x ${diagram.columns} is ${expected}, but the diagram states ${diagram.product}.`,
        );
      }
      checkCaptionArithmetic(diagram.caption, [diagram.rows, diagram.columns], expected, note);
      break;
    }
    case 'groups': {
      const expected = diagram.groups * diagram.perGroup;
      if (diagram.total !== expected) {
        note(
          'groups_total_mismatch',
          `${diagram.groups} groups of ${diagram.perGroup} is ${expected}, but the diagram states ${diagram.total}.`,
        );
      }
      checkCaptionArithmetic(diagram.caption, [diagram.groups, diagram.perGroup], expected, note);
      break;
    }
    case 'number_line': {
      if (diagram.min >= diagram.max) {
        note('number_line_range', 'The number line minimum must be below its maximum.');
      }
      if ((diagram.max - diagram.min) / diagram.step > 60) {
        note('number_line_dense', 'The number line would need more than 60 ticks to draw.');
      }
      for (const mark of diagram.marks) {
        if (mark.value < diagram.min || mark.value > diagram.max) {
          note('number_line_mark_outside', `The mark at ${mark.value} is outside the line.`);
        }
      }
      break;
    }
    case 'fraction_bar': {
      if (diagram.shaded > diagram.parts) {
        note(
          'fraction_shaded_exceeds',
          `${diagram.shaded} parts cannot be shaded out of ${diagram.parts}.`,
        );
      }
      break;
    }
    case 'comparison': {
      for (const row of diagram.rows) {
        if (row.values.length !== diagram.columns.length) {
          note(
            'comparison_row_width',
            `Row "${row.attribute}" has ${row.values.length} values but the table has ${diagram.columns.length} columns.`,
          );
        }
      }
      break;
    }
    case 'bar_chart':
    case 'labeled_diagram':
    case 'timeline':
      break;
  }
  return problems;
}

/**
 * When a caption spells out an equation such as "3 x 4 = 12", check it against the
 * diagram's own numbers. Captions are the part a teacher reads aloud, so a caption
 * that disagrees with the picture is worse than no caption.
 */
function checkCaptionArithmetic(
  text: string,
  factors: [number, number],
  product: number,
  note: (code: string, message: string) => void,
): void {
  // Accept the several multiplication signs a model might emit.
  const match = /(\d+)\s*[x×*]\s*(\d+)\s*=\s*(\d+)/u.exec(text);
  if (!match) return;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const stated = Number(match[3]);

  if (a * b !== stated) {
    note('caption_arithmetic_wrong', `The caption says ${a} x ${b} = ${stated}, which is false.`);
    return;
  }
  const sameFactors =
    (a === factors[0] && b === factors[1]) || (a === factors[1] && b === factors[0]);
  if (!sameFactors || stated !== product) {
    note(
      'caption_diagram_mismatch',
      `The caption says ${a} x ${b} = ${stated}, but the diagram shows ${factors[0]} and ${factors[1]} making ${product}.`,
    );
  }
}

/**
 * Normalises a provider's flat diagram payload onto the domain shape.
 *
 * The schema sent to the model cannot express a discriminated union, so every
 * variant's fields live on one flat object. `array` needs integer `rows` and
 * `columns` while `comparison` needs arrays of the same names, which cannot
 * coexist — so the model is asked for `arrayRows` / `arrayColumns` and they are
 * renamed here. Without this, one of the eight diagram kinds is unreachable.
 */
function normaliseDiagramPayload(candidate: unknown): unknown {
  if (typeof candidate !== 'object' || candidate === null) return candidate;
  const value = { ...(candidate as Record<string, unknown>) };

  if (value.kind === 'array') {
    if (value.arrayRows !== undefined) value.rows = value.arrayRows;
    if (value.arrayColumns !== undefined) value.columns = value.arrayColumns;
  }
  delete value.arrayRows;
  delete value.arrayColumns;

  return value;
}

/** Validates a batch and returns only the diagrams that are safe to store. */
export function filterValidDiagrams(input: unknown[]): {
  diagrams: Diagram[];
  rejected: DiagramProblem[];
} {
  const diagrams: Diagram[] = [];
  const rejected: DiagramProblem[] = [];
  for (const raw of input) {
    const candidate = normaliseDiagramPayload(raw);
    const parsed = DiagramSchema.safeParse(candidate);
    if (!parsed.success) {
      rejected.push({ code: 'diagram_schema', message: parsed.error.issues[0]?.message ?? 'invalid' });
      continue;
    }
    const problems = checkDiagramConsistency(parsed.data);
    if (problems.length > 0) {
      rejected.push(...problems);
      continue;
    }
    diagrams.push(parsed.data);
  }
  return { diagrams, rejected };
}
