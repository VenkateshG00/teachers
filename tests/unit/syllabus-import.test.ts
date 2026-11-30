/**
 * The syllabus importer's validation rules.
 *
 * Every case here is a bug the first version of this importer actually had,
 * and all of them survived a green test run and a passing typecheck. They were
 * found by uploading a real file to a running Worker. The point of this file is
 * that the next person does not have to.
 */

import { describe, expect, it } from 'vitest';
import { validateRows } from '../../worker/routes/syllabus-import.js';
import type { ExistingContext } from '../../worker/routes/syllabus-import.js';
import type { SheetTable } from '../../worker/sheets/read.js';

const MATHS = 'subject-maths';
const SCIENCE = 'subject-science';

/** Mirrors `topicKey` in the route: subject, class, unit and title. */
function key(subjectId: string, classId: string | null, unit: string, title: string): string {
  return [subjectId, classId ?? '-', unit.trim().toLowerCase(), title.trim().toLowerCase()].join('|');
}

function context(overrides: Partial<ExistingContext> = {}): ExistingContext {
  return {
    subjects: new Map([['mathematics', MATHS], ['science', SCIENCE]]),
    classes: new Map([
      [`${MATHS}|6`, 'class-maths-6'],
      [`${MATHS}|7`, 'class-maths-7'],
    ]),
    topics: new Set<string>(),
    ...overrides,
  };
}

/** Builds a table the way `readCsv`/`readXlsx` do: header SEPARATE from rows. */
function table(rows: string[][]): SheetTable {
  return {
    header: ['subject', 'grade', 'unit', 'topic', 'topic (telugu)', 'objectives', 'order'],
    rows,
  };
}

describe('the syllabus importer', () => {
  it('reads the header from SheetTable.header, not from the first data row', () => {
    // The original read `rows[0]` as the header. That threw "the sheet needs a
    // Subject and a Topic column" on a file that had both, and when forced
    // past that, silently dropped the first topic of every import.
    const result = validateRows(table([['Mathematics', '6', 'Fractions', 'Halves', '', '', '']]), context());
    expect(result).toHaveLength(1);
    expect(result[0]!.data.title).toBe('Halves');
    expect(result[0]!.valid).toBe(true);
  });

  it('numbers rows the way the teacher sees them in the spreadsheet', () => {
    // Row 1 is the header, so the first topic is row 2. Reporting it as row 1
    // or row 0 sends a teacher to the wrong line to fix a typo.
    const result = validateRows(
      table([
        ['Mathematics', '6', 'U', 'First', '', '', ''],
        ['Mathematics', '6', 'U', 'Second', '', '', ''],
      ]),
      context(),
    );
    expect(result.map((r) => r.row)).toEqual([2, 3]);
  });

  it('ignores blank padding rows without reporting them as errors', () => {
    const result = validateRows(
      table([
        ['Mathematics', '6', 'U', 'Real', '', '', ''],
        ['', '', '', '', '', '', ''],
        ['', '', '', '', '', '', ''],
      ]),
      context(),
    );
    expect(result).toHaveLength(1);
  });

  it('refuses a subject that does not exist rather than creating it', () => {
    // Creating it would mean a typo silently produces a second "Mathmatics",
    // splitting a teacher's syllabus coverage in two with no warning.
    const result = validateRows(
      table([['Mathmatics', '6', 'U', 'Halves', '', '', '']]),
      context(),
    );
    expect(result[0]!.valid).toBe(false);
    expect(result[0]!.errors[0]).toContain('Mathmatics');
  });

  it('flags a topic that is already in the database', () => {
    const result = validateRows(
      table([['Mathematics', '6', 'U', 'Halves', '', '', '']]),
      context({ topics: new Set([key(MATHS, 'class-maths-6', 'U', 'Halves')]) }),
    );
    expect(result[0]!.duplicate).toBe(true);
    expect(result[0]!.valid).toBe(false);
  });

  it('flags the second of two identical rows in the same file', () => {
    const result = validateRows(
      table([
        ['Mathematics', '6', 'U', 'Halves', '', '', ''],
        ['Mathematics', '6', 'U', 'halves', '', '', ''],
      ]),
      context(),
    );
    expect(result[0]!.valid).toBe(true);
    expect(result[1]!.duplicate).toBe(true);
  });

  it('refuses a grade the school does not teach', () => {
    // The original accepted "99", attached the topic to no class, and left the
    // teacher unable to find it under any of their classes.
    const result = validateRows(
      table([['Mathematics', '99', 'U', 'Halves', '', '', '']]),
      context(),
    );
    expect(result[0]!.valid).toBe(false);
    expect(result[0]!.errors.join(' ')).toContain('99');
  });

  it('accepts "Class 6" as well as "6"', () => {
    const result = validateRows(
      table([['Mathematics', 'Class 6', 'U', 'Halves', '', '', '']]),
      context(),
    );
    expect(result[0]!.valid).toBe(true);
    expect(result[0]!.data.grade).toBe('6');
  });

  it('warns, but does not refuse, when the subject has no class for that grade', () => {
    const result = validateRows(
      table([['Science', '6', 'U', 'Photosynthesis', '', '', '']]),
      context(),
    );
    expect(result[0]!.valid).toBe(true);
    expect(result[0]!.willCreate.join(' ')).toContain('whole subject');
  });

  it('splits objectives on newlines and semicolons, capped at ten', () => {
    const many = Array.from({ length: 15 }, (_, i) => `Objective ${i}`).join(';');
    const result = validateRows(
      table([['Mathematics', '6', 'U', 'Halves', '', `One;Two\nThree`, '']]),
      context(),
    );
    expect(result[0]!.data.objectives).toEqual(['One', 'Two', 'Three']);

    const capped = validateRows(table([['Mathematics', '6', 'U', 'Capped', '', many, '']]), context());
    expect(capped[0]!.data.objectives).toHaveLength(10);
  });

  it('refuses a non-numeric order instead of writing a nonsense sequence', () => {
    const result = validateRows(
      table([['Mathematics', '6', 'U', 'Halves', '', '', 'abc']]),
      context(),
    );
    expect(result[0]!.valid).toBe(false);
    expect(result[0]!.errors.join(' ')).toContain('Order');
  });

  it('falls back to the file order when no order column is filled in', () => {
    const result = validateRows(
      table([
        ['Mathematics', '6', 'U', 'First', '', '', ''],
        ['Mathematics', '6', 'U', 'Second', '', '', ''],
      ]),
      context(),
    );
    expect(result.map((r) => r.data.sequence)).toEqual([1, 2]);
  });

  it('needs a Subject and a Topic column to do anything at all', () => {
    expect(() =>
      validateRows({ header: ['unit', 'order'], rows: [['U', '1']] }, context()),
    ).toThrow();
  });

  it('carries the Telugu title and the unit through', () => {
    const result = validateRows(
      table([['Mathematics', '6', 'Fractions', 'Halves', 'సజాతి', '', '']]),
      context(),
    );
    expect(result[0]!.data.titleTe).toBe('సజాతి');
    expect(result[0]!.data.unit).toBe('Fractions');
  });

  it('does not call the same title in two different classes a duplicate', () => {
    /*
     * A teacher who takes Mathematics for class 6 and class 7 teaches
     * "Fractions" to both. Keying a duplicate on subject and title alone —
     * which this importer did at first — refused the second one and made it
     * impossible to import a real syllabus for more than one class.
     */
    const result = validateRows(
      table([
        ['Mathematics', '6', 'Fractions', 'Adding', '', '', ''],
        ['Mathematics', '7', 'Fractions', 'Adding', '', '', ''],
      ]),
      context(),
    );
    expect(result.every((r) => r.valid)).toBe(true);
    expect(result.some((r) => r.duplicate)).toBe(false);
  });

  it('does not call the same title in two different units a duplicate', () => {
    // "Revision" closes several units of one subject.
    const result = validateRows(
      table([
        ['Mathematics', '6', 'Fractions', 'Revision', '', '', ''],
        ['Mathematics', '6', 'Decimals', 'Revision', '', '', ''],
      ]),
      context(),
    );
    expect(result.every((r) => r.valid)).toBe(true);
  });

  it('still catches a true duplicate: same subject, class, unit and title', () => {
    const result = validateRows(
      table([
        ['Mathematics', '6', 'Fractions', 'Adding', '', '', ''],
        ['Mathematics', '6', 'Fractions', 'adding', '', '', ''],
      ]),
      context(),
    );
    expect(result[0]!.valid).toBe(true);
    expect(result[1]!.duplicate).toBe(true);
  });
});
