/**
 * Quizzes, the classroom projection, and class-level results.
 *
 * `GET /api/quizzes/:id/presentation` is the student-facing payload: it contains no
 * `answer` field on any question, because `toPresentationQuiz` does not copy one.
 * The teacher's reveal action calls `GET /api/quizzes/:id/answers`, a separate,
 * owner-only endpoint. Two endpoints rather than one payload with a flag, so that
 * "the projector got the answers" cannot happen through a mis-set boolean.
 */

import { ApiError } from '../../shared/errors.js';
import {
  CreateQuizSchema,
  UpdateQuizSchema,
  RecordQuizResultSchema,
  ListQuerySchema,
} from '../../shared/api.js';
import { QuizBodySchema, validateQuizForApproval, validateQuizResult } from '../../shared/quiz.js';
import { toPresentationQuiz, assertNoTeacherContent } from '../../shared/present.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import { scopeToOwner } from '../auth.js';
import { userClient } from '../supabase.js';
import type { AuthedContext } from '../context.js';

const QUIZ_FIELDS =
  'id,title,subject_id,class_id,topic_id,term_id,lesson_id,body,status,version,created_at,updated_at';
const QUIZ_LIST_FIELDS =
  'id,title,subject_id,class_id,topic_id,term_id,lesson_id,status,version,updated_at';

interface QuizRow {
  id: string;
  title: string;
  body: unknown;
  status: 'draft' | 'approved' | 'archived';
  version: number;
}

export function registerQuizRoutes(router: Router<AuthedContext>): void {
  router.get('/api/quizzes', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);
    if (query.status) filters.push(['status', 'eq', query.status]);
    // Filtered in SQL, not by the caller. A client that fetches a page and
    // picks a match can only ever be right about the quizzes on that page.
    if (query.lessonId) filters.push(['lesson_id', 'eq', query.lessonId]);
    if (query.scope === 'mine') filters.push(['owner_id', 'eq', ctx.principal.user.userId]);

    const rows = await db.select('quizzes', {
      select: QUIZ_LIST_FIELDS,
      filters,
      order: 'updated_at.desc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ quizzes: rows });
  });

  /**
   * The full quiz, INCLUDING its answer key, for editing.
   *
   * Restricted to the owner. RLS also grants read on a quiz that has been
   * shared into the library, and `QUIZ_FIELDS` contains `body` — so without the
   * explicit owner filter below, sharing a quiz would hand every colleague its
   * answer key and defeat the separate `/answers` endpoint entirely.
   *
   * A colleague reading a shared quiz uses `/presentation`, which has no
   * answers in it.
   */
  router.get('/api/quizzes/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<QuizRow>('quizzes', {
      select: QUIZ_FIELDS,
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (row) return json({ quiz: row, shared: false });

    // A quiz shared by a colleague, with every `answer` stripped inside the
    // database. See migration 0009.
    const [shared] = await db.rpc<
      {
        id: string;
        title: string;
        subject_id: string;
        body: unknown;
        shared_by: string;
        updated_at: string;
      }[]
    >('app_shared_quiz', { p_quiz: id });

    if (!shared) throw new ApiError('not_found');

    return json({ quiz: { ...shared, status: 'approved', version: 0 }, shared: true });
  });

  /** Student-facing. Contains no answers at all. */
  router.get('/api/quizzes/:id/presentation', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<QuizRow>('quizzes', {
      select: 'id,title,body',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    // Same shared fallback as the lesson presentation route: the raw row is
    // owner-only since migration 0009, and a colleague must still be able to
    // project a quiz that was shared with them. The sanitised copy already has
    // every `answer` stripped in SQL.
    const source =
      row ??
      (
        await db.rpc<{ id: string; title: string; body: unknown }[]>('app_shared_quiz', {
          p_quiz: id,
        })
      )[0];

    if (!source) throw new ApiError('not_found');

    const body = QuizBodySchema.parse(source.body);
    const presentation = toPresentationQuiz(body);
    assertNoTeacherContent(presentation);

    return json({ title: source.title, presentation });
  });

  /**
   * Teacher-only. The reveal action calls this, and only the OWNER may — a quiz
   * shared into the library is readable, but its answer key is not.
   */
  router.get('/api/quizzes/:id/answers', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<QuizRow>('quizzes', {
      select: 'id,body',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!row) throw new ApiError('not_found');

    const body = QuizBodySchema.parse(row.body);
    return json({
      answers: body.questions.map((q) => ({ id: q.id, answer: q.answer ?? null })),
    });
  });

  router.post('/api/quizzes', async (ctx) => {
    const input = await readJson(ctx.request, CreateQuizSchema);
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.insert<QuizRow>(
      'quizzes',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        subject_id: input.subjectId,
        class_id: input.classId,
        topic_id: input.topicId,
        term_id: input.termId,
        lesson_id: input.lessonId,
        title: input.title,
        body: input.body,
        status: 'draft',
      },
      { select: QUIZ_FIELDS },
    );
    return json({ quiz: row }, 201);
  });

  router.patch('/api/quizzes/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateQuizSchema);
    const db = userClient(ctx.principal, ctx.env);

    // Approving is the gate between "a draft" and "usable in class", so the
    // structural checks run here rather than at render time.
    if (input.status === 'approved') {
      const body = input.body
        ? QuizBodySchema.parse(input.body)
        : await (async () => {
            const [existing] = await db.select<QuizRow>('quizzes', {
              select: 'body',
              filters: [
                ['id', 'eq', id],
                ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
              ],
              limit: 1,
            });
            if (!existing) throw new ApiError('not_found');
            return QuizBodySchema.parse(existing.body);
          })();

      const problems = validateQuizForApproval(body);
      if (problems.length > 0) {
        throw new ApiError('validation_failed', {
          fields: Object.fromEntries(problems.slice(0, 10).map((p, i) => [`question_${i}`, p])),
        });
      }
    }

    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.body !== undefined) patch.body = input.body;
    if (input.status !== undefined) patch.status = input.status;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const rows = await db.update<QuizRow>('quizzes', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['version', 'eq', input.expectedVersion],
      ],
      select: QUIZ_FIELDS,
    });
    if (rows.length === 0) {
      // Distinguish "gone" from "someone else saved first", as the lesson
      // handler does, so the client can say which actually happened.
      const [exists] = await db.select<QuizRow>('quizzes', {
        select: 'version',
        filters: [
          ['id', 'eq', id],
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ],
        limit: 1,
      });
      if (!exists) throw new ApiError('not_found');
      throw new ApiError('conflict', { detail: `expected ${input.expectedVersion}` });
    }
    return json({ quiz: rows[0] });
  });

  router.delete('/api/quizzes/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('quizzes', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });
    return noContent();
  });

  /* --------------------------------------------------------------- results */

  router.post('/api/quiz-results', async (ctx) => {
    const input = await readJson(ctx.request, RecordQuizResultSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [quiz] = await db.select<QuizRow>('quizzes', {
      select: 'id,body',
      filters: [
        ['id', 'eq', input.quizId],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    if (!quiz) throw new ApiError('not_found');

    // Aggregates are checked against the roll count so a report cannot later show
    // "30 of 25 correct" and quietly undermine every other figure on the page.
    const body = QuizBodySchema.parse(quiz.body);
    const problems = validateQuizResult(input.result, body);
    if (problems.length > 0) {
      throw new ApiError('validation_failed', {
        fields: Object.fromEntries(problems.slice(0, 10).map((p, i) => [`result_${i}`, p])),
      });
    }

    const [result] = await db.insert<{ id: string }>(
      'quiz_results',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        quiz_id: input.quizId,
        class_id: input.classId,
        term_id: input.termId,
        taken_on: input.takenOn,
        present_count: input.result.presentCount,
        average_percent: input.result.averagePercent,
        notes: input.result.notes,
      },
      { select: 'id' },
    );

    if (result && input.result.questionCounts.length > 0) {
      await db.insert(
        'quiz_question_results',
        input.result.questionCounts.map((c) => ({
          result_id: result.id,
          question_id: c.questionId,
          correct_count: c.correctCount,
          incorrect_count: c.incorrectCount,
        })),
      );
    }

    return json({ resultId: result?.id ?? null }, 201);
  });

  router.get('/api/quiz-results', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    // See scopeToOwner: this route had no owner filter before 0028.
    scopeToOwner(ctx.principal, query.scope, filters);
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);
    if (query.termId) filters.push(['term_id', 'eq', query.termId]);

    const rows = await db.select('quiz_results', {
      select: 'id,quiz_id,class_id,term_id,taken_on,present_count,average_percent,notes',
      filters,
      order: 'taken_on.desc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ results: rows });
  });
}
