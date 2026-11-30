/**
 * Marking answers, and checking the model's arithmetic.
 *
 * Two groups matter most here. The equivalence cases are a fairness question:
 * a class 5 pupil who writes `0.5` where the key says `1/2` is right, and
 * marking them wrong teaches them that the form matters more than the maths.
 *
 * The safety cases are the reason this module parses to a syntax tree instead
 * of calling `evaluate()` on text. The inputs are a model's output and whatever
 * a teacher types, and mathjs has a history of sandbox escapes through function
 * definition and property access. The allowlist is the boundary; a try/catch
 * would not be.
 */

import { describe, expect, it } from 'vitest';
import { parse } from 'mathjs';
import {
  answersMatch as matchWith,
  checkArithmetic as checkWith,
  toNumber as toNumberWith,
} from '../../shared/answer.js';
import type { ParseFn } from '../../shared/answer.js';

/*
 * `shared/answer.ts` takes the parser as an argument rather than importing
 * mathjs, so that shared code carries no dependency on it — a static import
 * cost the Worker 164 ms of cold start on EVERY request, including requests
 * that never touch a quiz. The tests bind it once here.
 */
const parseFn = parse as unknown as ParseFn;
const toNumber = (text: string): number | null => toNumberWith(parseFn, text);
const answersMatch = (expected: string, given: string): boolean =>
  matchWith(parseFn, expected, given);
const checkArithmetic = (question: string, answer: string): boolean | null =>
  checkWith(parseFn, question, answer);

describe('equivalent forms of the same number', () => {
  it.each([
    ['1/2', '0.5'],
    ['0.5', '1/2'],
    ['50%', '0.5'],
    ['1/4', '25%'],
    ['3/4', '0.75'],
    ['2', '2.0'],
    ['-1/2', '-0.5'],
    ['1 1/2', '1.5'],
    ['1 1/2', '3/2'],
    ['10/5', '2'],
    ['2^3', '8'],
    ['(2+3)*4', '20'],
  ])('%s matches %s', (expected, given) => {
    expect(answersMatch(expected, given)).toBe(true);
  });

  it('accepts a pupil rounding a recurring decimal', () => {
    // 1/3 is 0.333... A pupil who writes 0.333 has done the work.
    expect(answersMatch('1/3', '0.333333333')).toBe(true);
  });

  it.each([
    ['1/2', '0.6'],
    ['7/8', '0.87'],
    ['50%', '50'],
    ['2', '3'],
    ['1/3', '0.33'],
  ])('%s does NOT match %s', (expected, given) => {
    expect(answersMatch(expected, given)).toBe(false);
  });

  it('treats 50% and 50 as different, because they are', () => {
    // The commonest marking mistake in the other direction: accepting a
    // missing percent sign would mark a wrong answer right.
    expect(answersMatch('50%', '50')).toBe(false);
  });
});

describe('units', () => {
  it.each([
    ['2 cm', '20 mm'],
    ['1 m', '100 cm'],
    ['1 kg', '1000 g'],
    ['1 km', '1000 m'],
    ['1 l', '1000 ml'],
    ['60 s', '1 min'],
    ['120 s', '2 minute'],
  ])('%s matches %s', (expected, given) => {
    expect(answersMatch(expected, given)).toBe(true);
  });

  it('does not match across dimensions', () => {
    // 2 cm is not 2 grams, however the numbers look.
    expect(answersMatch('2 cm', '2 g')).toBe(false);
  });

  it('refuses a unit outside the school set', () => {
    // mathjs knows parsecs and bits. A classes 1-10 answer does not, and
    // parsing them would surprise a teacher more often than help.
    expect(toNumber('1 parsec')).toBeNull();
    expect(toNumber('8 bit')).toBeNull();
  });
});

describe('non-numeric answers still mark', () => {
  it('compares text when neither side is a number', () => {
    // This runs on EVERY question type, not only the numeric ones.
    expect(answersMatch('Photosynthesis', 'photosynthesis')).toBe(true);
    expect(answersMatch('  Delhi ', 'Delhi')).toBe(true);
    expect(answersMatch('Delhi', 'Mumbai')).toBe(false);
  });

  it('does not treat a word as a number', () => {
    expect(toNumber('Photosynthesis')).toBeNull();
    expect(toNumber('')).toBeNull();
  });

  it('refuses pi and e as symbols', () => {
    // A pupil writing "pi" means the word. An answer key needing π writes a
    // number.
    expect(toNumber('pi')).toBeNull();
    expect(toNumber('e')).toBeNull();
  });
});

describe('the parser refuses anything that is not arithmetic', () => {
  /*
   * These are the shapes a mathjs sandbox escape takes. Each must return null
   * — refused before evaluation, not caught after it.
   */
  it.each([
    ['a function call', 'config({})'],
    ['function definition', 'f(x) = x^2'],
    ['an assignment', 'a = 1'],
    ['property access', 'obj.constructor'],
    ['an index expression', 'a[0]'],
    ['a block', '1; 2'],
    ['an object', '{a: 1}'],
    ['an array', '[1, 2, 3]'],
    ['an unknown symbol', 'process'],
    ['a known mathjs function', 'sqrt(4)'],
    ['a conditional', 'true ? 1 : 2'],
  ])('refuses %s', (_label, input) => {
    expect(toNumber(input)).toBeNull();
  });

  it('refuses rather than throwing on nonsense', () => {
    expect(toNumber('((((')).toBeNull();
    expect(toNumber('1 +')).toBeNull();
    expect(toNumber('%%%')).toBeNull();
  });

  it('refuses division by zero rather than returning Infinity', () => {
    // Infinity marked against a pupil's answer would be meaningless.
    expect(toNumber('1/0')).toBeNull();
    expect(toNumber('1 1/0')).toBeNull();
  });
});

describe('checkArithmetic — checking the MODEL, not the pupil', () => {
  it('catches a wrong sum in generated material', () => {
    // The failure it exists for: an AI writing a sum a teacher may not check
    // before thirty children copy it down.
    // (3/4 + 1/8 really is 7/8 — my first version of this test was the wrong
    // one, which is a fair illustration of why the check is worth having.)
    expect(checkArithmetic('3/4 + 1/8', '3/4')).toBe(false);
    expect(checkArithmetic('2 + 2', '5')).toBe(false);
    expect(checkArithmetic('12 * 12', '124')).toBe(false);
  });

  it('confirms a correct one', () => {
    expect(checkArithmetic('3/4 + 1/8', '0.875')).toBe(true);
    expect(checkArithmetic('12 * 12', '144')).toBe(true);
    expect(checkArithmetic('What is 7 * 8?', '56')).toBe(true);
  });

  it('returns null when there is nothing to check', () => {
    /*
     * Null means "not a bare sum", and the caller must treat it as "no
     * opinion" rather than "wrong". Most questions are words.
     */
    expect(checkArithmetic('Name the capital of India', 'New Delhi')).toBeNull();
    expect(checkArithmetic('What is photosynthesis?', 'A process')).toBeNull();
    expect(checkArithmetic('7', '7')).toBeNull();
  });

  it('returns null rather than false for an answer it cannot parse', () => {
    // A unparseable answer is not evidence the model got the sum wrong.
    expect(checkArithmetic('2 + 2', 'four')).toBeNull();
  });
});
