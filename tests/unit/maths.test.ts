/**
 * Splitting lesson text into prose and maths.
 *
 * The parser matters more than the rendering: it decides what gets handed to
 * KaTeX, and a wrong split on a projector in front of a class is visible to
 * thirty people. The cases below are the ones a real lesson produces.
 */

import { describe, expect, it } from 'vitest';
import { hasMaths, splitMaths } from '../../src/components/Maths.js';

describe('splitMaths', () => {
  it('leaves ordinary prose alone', () => {
    const parts = splitMaths('Plants make food from sunlight.');
    expect(parts).toEqual([{ maths: false, value: 'Plants make food from sunlight.' }]);
  });

  it('separates an inline expression', () => {
    expect(splitMaths('Solve $x + 2 = 5$ for x.')).toEqual([
      { maths: false, value: 'Solve ' },
      { maths: true, value: 'x + 2 = 5' },
      { maths: false, value: ' for x.' },
    ]);
  });

  it('handles several expressions in one sentence', () => {
    const parts = splitMaths('Compare $\\frac{1}{2}$ with $\\frac{2}{4}$.');
    expect(parts.filter((p) => p.maths).map((p) => p.value)).toEqual([
      '\\frac{1}{2}',
      '\\frac{2}{4}',
    ]);
  });

  it('treats $$ as a literal dollar, not display maths', () => {
    /*
     * A teacher writing about money must not have the rest of the paragraph
     * swallowed as an equation. Class 1-10 lessons do not need display maths,
     * so the ambiguity is resolved in favour of the commoner case.
     */
    const parts = splitMaths('The book costs $$5 and the pen costs $$2.');
    expect(parts).toHaveLength(1);
    expect(parts[0]!.maths).toBe(false);
    expect(parts[0]!.value).toBe('The book costs $5 and the pen costs $2.');
  });

  it('leaves a lone unclosed $ as text rather than eating the paragraph', () => {
    // The failure this prevents: one stray dollar turning the rest of a
    // lesson section into an unreadable equation on the projector.
    const parts = splitMaths('It costs $5 to make and that is the whole lesson.');
    expect(parts).toHaveLength(1);
    expect(parts[0]!.maths).toBe(false);
    expect(parts[0]!.value).toContain('$5');
  });

  it('keeps Telugu text intact around an expression', () => {
    // Telugu is rendered by the browser, never by KaTeX; the split must not
    // disturb it.
    const parts = splitMaths('సమాధానం $x = 4$ అవుతుంది.');
    expect(parts[0]!.value).toContain('సమాధానం');
    expect(parts[1]).toEqual({ maths: true, value: 'x = 4' });
    expect(parts[2]!.value).toContain('అవుతుంది');
  });

  it('handles text that is only an expression', () => {
    expect(splitMaths('$a^2 + b^2 = c^2$')).toEqual([{ maths: true, value: 'a^2 + b^2 = c^2' }]);
  });

  it('survives an empty string', () => {
    expect(splitMaths('')).toEqual([]);
  });
});

describe('hasMaths', () => {
  it('is false for prose, so KaTeX is never downloaded for it', () => {
    // The whole point of the lazy load: a reading lesson must cost nothing.
    expect(hasMaths('The water cycle has four stages.')).toBe(false);
    expect(hasMaths('The book costs $$5.')).toBe(false);
    expect(hasMaths('It costs $5.')).toBe(false);
  });

  it('is true when there is a real expression', () => {
    expect(hasMaths('Solve $2x = 8$.')).toBe(true);
  });

  it('is false for an empty expression', () => {
    expect(hasMaths('Nothing here: $$')).toBe(false);
  });
});
