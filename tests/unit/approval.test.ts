/**
 * The approval gate above the database: which requests the Worker refuses.
 */

import { describe, expect, it } from 'vitest';
import { callRoute, IDS } from '../support/route-harness.js';
import type { Capture, Reply, RouteCall } from '../support/route-harness.js';

const QUIZ = '88888888-8888-4888-8888-888888888888';
const RESOURCE = '99999999-9999-4999-8999-999999999999';

const question = (choiceId: string | null) => ({
  id: 'q1',
  type: 'multiple_choice',
  prompt: { en: 'What is 3 x 4?', te: '' },
  choices: [
    { id: 'a', text: { en: '7', te: '' } },
    { id: 'b', text: { en: '12', te: '' } },
  ],
  diagrams: [],
  points: 1,
  answer: { choiceId, expected: null, rationale: null, criteria: [] },
});

const body = (choiceId: string | null) => ({
  version: 1,
  language: 'en',
  instructions: { en: '', te: '' },
  questions: [question(choiceId)],
});

/** Parses, and would be accepted for approval. */
const GOOD = body('b');
/** Parses, but has no correct choice marked, so it may not be approved. */
const BAD = body(null);

const errorCode = (result: RouteCall): string | undefined =>
  (result.json as { error?: { code?: string } } | null)?.error?.code;

describe('GET /api/quizzes/:id/presentation', () => {
  const present = (own: unknown[], shared: unknown[] = []): Promise<RouteCall> =>
    callRoute({
      path: `/api/quizzes/${QUIZ}/presentation`,
      reply: (c: Capture): Reply => ({ rows: c.rpc === 'app_shared_quiz' ? shared : own }),
    });

  it.each(['draft', 'archived'])('refuses the caller’s own %s quiz', async (status) => {
    const result = await present([{ id: QUIZ, title: 'Quiz', body: GOOD, status }]);

    expect(result.status).toBe(409);
    expect(errorCode(result)).toBe('quiz_not_approved');
    expect(JSON.stringify(result.json)).not.toContain('3 x 4');
    expect(result.one('quizzes').select).toContain('status');
  });

  it('serves an approved quiz, without its answers', async () => {
    const result = await present([{ id: QUIZ, title: 'Quiz', body: GOOD, status: 'approved' }]);

    expect(result.status).toBe(200);
    expect(JSON.stringify(result.json)).not.toContain('choiceId');
  });

  it('serves what the sanitising function returns for a colleague', async () => {
    const result = await present([], [{ id: QUIZ, title: 'Shared', body: GOOD }]);
    expect(result.status).toBe(200);
  });

  it('is a 404 when neither path returns the quiz', async () => {
    expect((await present([])).status).toBe(404);
  });
});

describe('PATCH /api/quizzes/:id keeps every approved quiz approvable', () => {
  const patch = (status: string, sent: Record<string, unknown>): Promise<RouteCall> =>
    callRoute({
      method: 'PATCH',
      path: `/api/quizzes/${QUIZ}`,
      body: { ...sent, expectedVersion: 1 },
      reply: (c: Capture): Reply => ({
        rows: [{ id: QUIZ, status: c.method === 'GET' ? status : 'saved', body: BAD, version: 1 }],
      }),
    });

  const wrote = (result: RouteCall): boolean => result.calls.some((c) => c.method === 'PATCH');

  it('refuses an edit that would break an approved quiz', async () => {
    const result = await patch('approved', { body: BAD });

    expect(result.status).toBe(400);
    expect(errorCode(result)).toBe('validation_failed');
    expect(wrote(result)).toBe(false);
  });

  it('accepts a sound edit to an approved quiz, which stays approved', async () => {
    const result = await patch('approved', { body: GOOD });

    expect(result.status).toBe(200);
    expect(result.calls.find((c) => c.method === 'PATCH')!.body).toEqual({ body: GOOD });
  });

  it.each(['draft', 'archived'])('lets a %s quiz be saved unfinished', async (status) => {
    expect((await patch(status, { body: BAD })).status).toBe(200);
  });

  it.each(['draft', 'archived'])('lets a broken approved quiz move to %s', async (status) => {
    expect((await patch('approved', { body: BAD, status })).status).toBe(200);
  });

  it('lets an approved quiz be renamed without re-reading its questions', async () => {
    expect((await patch('approved', { title: 'New name' })).status).toBe(200);
  });

  it('still refuses to approve the stored questions when they are unsound', async () => {
    const result = await patch('draft', { status: 'approved' });

    expect(result.status).toBe(400);
    expect(wrote(result)).toBe(false);
  });
});

describe('POST /api/resources/:id/share', () => {
  const share = (kind: 'lesson' | 'quiz' | 'link', status: string): Promise<RouteCall> =>
    callRoute({
      method: 'POST',
      path: `/api/resources/${RESOURCE}/share`,
      body: {},
      reply: (c: Capture): Reply => {
        if (c.table === 'resources') {
          return {
            rows: [
              {
                id: RESOURCE,
                lesson_id: kind === 'lesson' ? IDS.task : null,
                quiz_id: kind === 'quiz' ? QUIZ : null,
              },
            ],
          };
        }
        return { rows: c.method === 'GET' ? [{ status }] : [] };
      },
    });

  const shared = (result: RouteCall): boolean =>
    result.calls.some((c) => c.table === 'resource_shares');

  it.each([
    ['lesson', 'draft', 'lesson_not_approved'],
    ['lesson', 'archived', 'lesson_not_approved'],
    ['quiz', 'draft', 'quiz_not_approved'],
    ['quiz', 'archived', 'quiz_not_approved'],
  ] as const)('refuses a %s that is %s', async (kind, status, code) => {
    const result = await share(kind, status);

    expect(result.status).toBe(409);
    expect(errorCode(result)).toBe(code);
    expect(shared(result)).toBe(false);
  });

  it.each(['lesson', 'quiz', 'link'] as const)('shares an approved %s', async (kind) => {
    const result = await share(kind, 'approved');

    expect(result.status).toBe(201);
    expect(shared(result)).toBe(true);
  });
});
