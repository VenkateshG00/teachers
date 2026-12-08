/**
 * School tasks, class logs, and the weekly review.
 *
 * The review is the one place the app draws conclusions, so it is deliberately
 * conservative. Every suggestion it makes carries the ids of the class logs and
 * quiz results it was derived from, so a teacher can see the evidence; and it
 * reports denominators rather than bare percentages. It makes no claim about a
 * teacher's ability, which the brief rules out explicitly.
 */

import { ApiError } from '../../shared/errors.js';
import {
  CreateTaskSchema,
  UpdateTaskSchema,
  CreateClassLogSchema,
  DateRangeQuerySchema,
  ListQuerySchema,
} from '../../shared/api.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import { scopeToOwner } from '../auth.js';
import { userClient } from '../supabase.js';
import type { AuthedContext } from '../context.js';

const TASK_FIELDS =
  'id,title,category,due_date,class_id,lesson_id,notes,remind_at,reminder_sent_at,completed,completed_at,created_at';
const LOG_FIELDS =
  'id,class_id,subject_id,topic_id,term_id,lesson_id,taught_on,what_was_taught,what_worked,common_mistakes,next_step,created_at';

export function registerWorkRoutes(router: Router<AuthedContext>): void {
  /* ----------------------------------------------------------------- tasks */

  router.get('/api/tasks', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);

    const rows = await db.select('tasks', {
      select: TASK_FIELDS,
      filters,
      order: 'completed.asc,due_date.asc,created_at.desc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ tasks: rows });
  });

  router.post('/api/tasks', async (ctx) => {
    const input = await readJson(ctx.request, CreateTaskSchema);
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.insert('tasks', {
      workspace_id: ctx.principal.membership.workspaceId,
      owner_id: ctx.principal.user.userId,
      title: input.title,
      category: input.category,
      due_date: input.dueDate,
      class_id: input.classId,
      lesson_id: input.lessonId,
      notes: input.notes,
      remind_at: input.remindAt,
    }, { select: TASK_FIELDS });
    return json({ task: row }, 201);
  });

  router.patch('/api/tasks/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateTaskSchema);
    const db = userClient(ctx.principal, ctx.env);

    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.category !== undefined) patch.category = input.category;
    if (input.dueDate !== undefined) patch.due_date = input.dueDate;
    if (input.classId !== undefined) patch.class_id = input.classId;
    if (input.lessonId !== undefined) patch.lesson_id = input.lessonId;
    if (input.notes !== undefined) patch.notes = input.notes;
    if (input.remindAt !== undefined) {
      patch.remind_at = input.remindAt;
      // A new or cleared reminder is allowed to fire again: without this, editing
      // the time on an already-sent reminder would silently do nothing, because
      // `app_claim_task_reminder` only ever claims a row once.
      patch.reminder_sent_at = null;
    }
    if (input.completed !== undefined) {
      patch.completed = input.completed;
      // The table's check constraint requires these to agree, so they are set
      // together rather than relying on the caller to send both.
      patch.completed_at = input.completed ? new Date().toISOString() : null;
      // Completing a task drops any pending reminder, unless this same request
      // also set one explicitly. Without this, a reminder set before the task
      // was completed would sit dormant and then fire -- for a time that is by
      // then stale -- the moment the task is later reopened, which is a worse
      // surprise than simply losing it. Only on the true transition: reopening
      // (`completed: false`) has nothing to clear that completing didn't
      // already clear.
      if (input.completed && input.remindAt === undefined) {
        patch.remind_at = null;
        patch.reminder_sent_at = null;
      }
    }
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const rows = await db.update('tasks', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: TASK_FIELDS,
    });
    if (rows.length === 0) throw new ApiError('not_found');
    return json({ task: rows[0] });
  });

  router.delete('/api/tasks/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('tasks', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });
    return noContent();
  });

  /* ------------------------------------------------------------ class logs */

  router.get('/api/class-logs', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    // See scopeToOwner: this route had no owner filter before 0028.
    scopeToOwner(ctx.principal, query.scope, filters);
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);
    if (query.termId) filters.push(['term_id', 'eq', query.termId]);

    const rows = await db.select('class_logs', {
      select: LOG_FIELDS,
      filters,
      order: 'taught_on.desc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ logs: rows });
  });

  router.post('/api/class-logs', async (ctx) => {
    const input = await readJson(ctx.request, CreateClassLogSchema);
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.insert('class_logs', {
      workspace_id: ctx.principal.membership.workspaceId,
      owner_id: ctx.principal.user.userId,
      class_id: input.classId,
      subject_id: input.subjectId,
      topic_id: input.topicId,
      term_id: input.termId,
      lesson_id: input.lessonId,
      taught_on: input.taughtOn,
      what_was_taught: input.whatWasTaught,
      what_worked: input.whatWorked,
      common_mistakes: input.commonMistakes,
      next_step: input.nextStep,
    }, { select: LOG_FIELDS });
    return json({ log: row }, 201);
  });

  /* ---------------------------------------------------------------- review */

  router.get('/api/review', async (ctx) => {
    const range = parseQuery(ctx.url, DateRangeQuerySchema);
    const db = userClient(ctx.principal, ctx.env);
    const ws: [string, string, string] = ['workspace_id', 'eq', ctx.principal.membership.workspaceId];
    /*
     * Review is THIS teacher's week, always.
     *
     * Every select below was filtered by workspace alone, relying on RLS to
     * return only the caller's rows. 0028 made that false: it gave the Super
     * Admin a SELECT policy on syllabus_topics, class_logs and quiz_results,
     * so the owner's own Review began aggregating forty teachers' coverage,
     * averages and recurring mistakes and presenting them as their own --
     * silently, because the numbers still look like numbers.
     *
     * That is the seventh instance of the defect 0028's own header enumerates
     * six of, and it arrived in the commit that wrote the header. A
     * school-wide view is a different screen and already exists: the term
     * report, which asks for it explicitly with ?scope=all.
     */
    const mine: [string, string, string] = ['owner_id', 'eq', ctx.principal.user.userId];

    const [topics, logs, results, carried] = await Promise.all([
      db.select<{ id: string; subject_id: string; class_id: string | null; title: string; status: string }>(
        'syllabus_topics',
        { select: 'id,subject_id,class_id,title,status', filters: [ws, mine], limit: 500 },
      ),
      db.select<{
        id: string;
        class_id: string;
        subject_id: string;
        topic_id: string | null;
        taught_on: string;
        common_mistakes: string;
        next_step: string;
      }>('class_logs', {
        select: 'id,class_id,subject_id,topic_id,taught_on,common_mistakes,next_step',
        filters: [ws, mine, ['taught_on', 'gte', range.from], ['taught_on', 'lte', range.to]],
        limit: 300,
      }),
      db.select<{
        id: string;
        quiz_id: string;
        class_id: string;
        taken_on: string;
        present_count: number;
        average_percent: number | null;
      }>('quiz_results', {
        select: 'id,quiz_id,class_id,taken_on,present_count,average_percent',
        filters: [ws, mine, ['taken_on', 'gte', range.from], ['taken_on', 'lte', range.to]],
        limit: 300,
      }),
      db.select<{ id: string; topic_id: string; reason: string; to_period_date: string }>(
        'carry_forwards',
        {
          select: 'id,topic_id,reason,to_period_date',
          filters: [ws, mine, ['resolved_at', 'is', null]],
          limit: 200,
        },
      ),
    ]);

    // Syllabus coverage per subject, with the denominator shown.
    const coverage = new Map<string, { taught: number; total: number }>();
    for (const topic of topics) {
      const entry = coverage.get(topic.subject_id) ?? { taught: 0, total: 0 };
      entry.total += 1;
      if (topic.status === 'taught') entry.taught += 1;
      coverage.set(topic.subject_id, entry);
    }

    /**
     * Suggestions, each carrying its evidence. Three sources, all factual:
     * a topic a teacher explicitly carried forward, a quiz whose class average was
     * low, and a recurring note in the class logs. Nothing is inferred about
     * teaching quality.
     */
    const suggestions: {
      kind: string;
      topicId: string | null;
      classId: string | null;
      reason: string;
      evidence: { type: string; id: string }[];
    }[] = [];

    for (const row of carried) {
      suggestions.push({
        kind: 'carried_forward',
        topicId: row.topic_id,
        classId: null,
        reason: `Carried forward to ${row.to_period_date} (${row.reason.replace(/_/g, ' ')}).`,
        evidence: [{ type: 'carry_forward', id: row.id }],
      });
    }

    for (const result of results) {
      // A threshold is a judgement, so it is stated in the text rather than hidden.
      if (result.average_percent !== null && result.average_percent < 60 && result.present_count > 0) {
        suggestions.push({
          kind: 'low_quiz_average',
          topicId: null,
          classId: result.class_id,
          reason: `Class average ${result.average_percent}% across ${result.present_count} pupils on ${result.taken_on}, below the 60% mark.`,
          evidence: [{ type: 'quiz_result', id: result.id }],
        });
      }
    }

    // A mistake noted on two or more days is "recurring"; one mention is not.
    const mistakeGroups = new Map<string, { ids: string[]; text: string; topicId: string | null }>();
    for (const log of logs) {
      const text = log.common_mistakes.trim();
      if (!text) continue;
      const key = `${log.topic_id ?? 'none'}:${text.toLowerCase().slice(0, 60)}`;
      const entry = mistakeGroups.get(key) ?? { ids: [], text, topicId: log.topic_id };
      entry.ids.push(log.id);
      mistakeGroups.set(key, entry);
    }
    for (const group of mistakeGroups.values()) {
      if (group.ids.length < 2) continue;
      suggestions.push({
        kind: 'recurring_mistake',
        topicId: group.topicId,
        classId: null,
        reason: `Noted in ${group.ids.length} class logs: ${group.text.slice(0, 160)}`,
        evidence: group.ids.map((id) => ({ type: 'class_log', id })),
      });
    }

    return json({
      range,
      coverage: [...coverage.entries()].map(([subjectId, c]) => ({
        subjectId,
        taught: c.taught,
        total: c.total,
      })),
      quizResults: results,
      logCount: logs.length,
      suggestions,
      /*
       * Carried-forward topics count as data. They are computed above and
       * returned regardless, but the screen gates its whole body on this flag —
       * so a teacher who had only used "carry a topic forward" was shown the
       * empty state, contradicting what the After class screen promises.
       */
      hasData: logs.length > 0 || results.length > 0 || carried.length > 0,
    });
  });
}
