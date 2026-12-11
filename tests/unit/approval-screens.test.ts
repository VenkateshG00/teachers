/**
 * Two requests that put unapproved quizzes in front of a class. No DOM test
 * library is installed, so these read the source; they guard those requests and
 * nothing about rendering. Class Mode's own choices are tested by behaviour in
 * approval-class-mode.test.ts.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('what the screens ask for', () => {
  const screen = (name: string): string =>
    readFileSync(new URL(`../../src/screens/${name}.${name.includes('-') ? 'ts' : 'tsx'}`, import.meta.url), 'utf8');

  it('the Assistant never approves a quiz on the teacher’s behalf', () => {
    expect(screen('Assistant')).not.toMatch(/status:\s*'approved'/);
  });

  it('the offline download picks up only an approved quiz', () => {
    expect(screen('Downloads-sync')).toContain('lessonId=${lessonId}&status=approved');
  });
});
