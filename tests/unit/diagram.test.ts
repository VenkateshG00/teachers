/**
 * Diagram validation.
 *
 * The brief's worked example is the acceptance test: "3 groups of 4 pencils" must
 * show three groups of four and must match 3 x 4 = 12. These tests assert that a
 * diagram which disagrees with its own numbers, or with its caption, is rejected
 * before it can be stored and shown to a class.
 */

import { describe, it, expect } from 'vitest';
import { DiagramSchema, checkDiagramConsistency, filterValidDiagrams } from '../../shared/diagram.js';
import type { Diagram } from '../../shared/diagram.js';

const groups = (over: Partial<Extract<Diagram, { kind: 'groups' }>> = {}): Diagram => ({
  kind: 'groups',
  caption: '3 x 4 = 12',
  groups: 3,
  perGroup: 4,
  total: 12,
  itemLabel: 'pencil',
  ...over,
});

describe("the brief's worked example", () => {
  it('accepts 3 groups of 4 with the caption 3 x 4 = 12', () => {
    const diagram = DiagramSchema.parse(groups());
    expect(checkDiagramConsistency(diagram)).toEqual([]);
    expect(diagram).toMatchObject({ groups: 3, perGroup: 4, total: 12 });
  });

  it('rejects a total that does not equal groups x perGroup', () => {
    const problems = checkDiagramConsistency(DiagramSchema.parse(groups({ total: 11 })));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.code).toBe('groups_total_mismatch');
  });

  it('rejects a caption whose arithmetic is simply wrong', () => {
    const problems = checkDiagramConsistency(
      DiagramSchema.parse(groups({ caption: '3 x 4 = 11' })),
    );
    expect(problems.some((p) => p.code === 'caption_arithmetic_wrong')).toBe(true);
  });

  it('rejects a caption that is true but describes a different picture', () => {
    // 2 x 6 = 12 is correct arithmetic, but the diagram shows 3 groups of 4.
    // A teacher reading this caption aloud would be describing the wrong image.
    const problems = checkDiagramConsistency(
      DiagramSchema.parse(groups({ caption: '2 x 6 = 12' })),
    );
    expect(problems.some((p) => p.code === 'caption_diagram_mismatch')).toBe(true);
  });

  it('accepts the commuted caption, because 4 x 3 shows the same picture', () => {
    const problems = checkDiagramConsistency(
      DiagramSchema.parse(groups({ caption: '4 x 3 = 12' })),
    );
    expect(problems).toEqual([]);
  });

  it('accepts the several multiplication signs a model might emit', () => {
    for (const caption of ['3 x 4 = 12', '3 × 4 = 12', '3*4=12']) {
      expect(checkDiagramConsistency(DiagramSchema.parse(groups({ caption })))).toEqual([]);
    }
  });

  it('ignores a caption with no equation in it', () => {
    const problems = checkDiagramConsistency(
      DiagramSchema.parse(groups({ caption: 'Three groups of four pencils' })),
    );
    expect(problems).toEqual([]);
  });
});

describe('array diagrams', () => {
  it('requires the product to equal rows x columns', () => {
    const bad = DiagramSchema.parse({
      kind: 'array', caption: '', rows: 4, columns: 3, product: 11, itemLabel: 'dot',
    });
    expect(checkDiagramConsistency(bad)[0]?.code).toBe('array_product_mismatch');
  });

  it('accepts a correct array', () => {
    const good = DiagramSchema.parse({
      kind: 'array', caption: '4 x 3 = 12', rows: 4, columns: 3, product: 12, itemLabel: 'dot',
    });
    expect(checkDiagramConsistency(good)).toEqual([]);
  });
});

describe('other diagram kinds', () => {
  it('rejects a number line whose range is inverted', () => {
    const diagram = DiagramSchema.parse({
      kind: 'number_line', caption: '', min: 10, max: 0, step: 1, marks: [],
    });
    expect(checkDiagramConsistency(diagram).some((p) => p.code === 'number_line_range')).toBe(true);
  });

  it('rejects a mark outside the number line', () => {
    const diagram = DiagramSchema.parse({
      kind: 'number_line', caption: '', min: 0, max: 10, step: 1,
      marks: [{ value: 25, label: 'here' }],
    });
    expect(
      checkDiagramConsistency(diagram).some((p) => p.code === 'number_line_mark_outside'),
    ).toBe(true);
  });

  it('rejects a number line that would need too many ticks to draw', () => {
    const diagram = DiagramSchema.parse({
      kind: 'number_line', caption: '', min: 0, max: 1000, step: 1, marks: [],
    });
    expect(checkDiagramConsistency(diagram).some((p) => p.code === 'number_line_dense')).toBe(true);
  });

  it('rejects shading more parts than a fraction bar has', () => {
    const diagram = DiagramSchema.parse({
      kind: 'fraction_bar', caption: '', parts: 4, shaded: 7,
    });
    expect(
      checkDiagramConsistency(diagram).some((p) => p.code === 'fraction_shaded_exceeds'),
    ).toBe(true);
  });

  it('rejects a comparison row with the wrong number of values', () => {
    const diagram = DiagramSchema.parse({
      kind: 'comparison', caption: '',
      columns: ['Then', 'Now'],
      rows: [{ attribute: 'Travel', values: ['Cart', 'Bus', 'Extra'] }],
    });
    expect(checkDiagramConsistency(diagram).some((p) => p.code === 'comparison_row_width')).toBe(true);
  });
});

describe('schema bounds', () => {
  it('refuses an unknown diagram kind', () => {
    expect(DiagramSchema.safeParse({ kind: 'mandelbrot', caption: '' }).success).toBe(false);
  });

  it('refuses values outside the drawable range', () => {
    expect(DiagramSchema.safeParse(groups({ groups: 500 })).success).toBe(false);
    expect(DiagramSchema.safeParse(groups({ perGroup: 0 })).success).toBe(false);
  });

  it('refuses a label position outside the drawing area', () => {
    const result = DiagramSchema.safeParse({
      kind: 'labeled_diagram', caption: '', subject: 'Leaf',
      labels: [{ text: 'Tip', x: 1.5, y: 0.5 }],
    });
    expect(result.success).toBe(false);
  });
});

describe('batch filtering', () => {
  it('keeps the good ones and reports the rest, rather than failing wholesale', () => {
    // A lesson with one bad picture is still worth having: the alternative is
    // spending another unit of a small daily AI quota on a retry.
    const { diagrams, rejected } = filterValidDiagrams([
      groups(),
      groups({ total: 99 }),
      { kind: 'not_a_diagram' },
    ]);
    expect(diagrams).toHaveLength(1);
    expect(rejected.length).toBeGreaterThanOrEqual(2);
  });
});
