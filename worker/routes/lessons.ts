/**
 * Lessons: create, read, edit, approve, copy, carry forward, and the classroom
 * presentation payload.
 *
 * Two behaviours here are load-bearing for the brief:
 *
 *  - `PATCH /api/lessons/:id` requires `expectedVersion`. A stale write is a 409,
 *    never a silent overwrite, which is what lets the editor show an honest save
 *    status and what stops two open tabs from eating each other's edits.
 *
 *  - `GET /api/lessons/:id/presentation` returns the Class Mode payload built by
 *    `toPresentation`, with `assertNoTeacherContent` run over it before it leaves
 *    the Worker. Answers and teacher notes are not in that object at all.
 */

import { ApiError } from '../../shared/errors.js';
import {
  CarryForwardSchema,
  CopyLessonSchema,
  CreateLessonSchema,
  ListQuerySchema,
  ResolveCarryForwardSchema,
  UpdateLessonSchema,
} from '../../shared/api.js';
import { LessonBodySchema } from '../../shared/lesson.js';
import type { LessonBody } from '../../shared/lesson.js';
import { toPresentation, assertNoTeacherContent } from '../../shared/present.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import { scopeToOwner } from '../auth.js';
import { userClient } from '../supabase.js';
import type { AuthedContext } from '../context.js';

const LESSON_FIELDS =
  'id,title,subject_id,class_id,topic_id,term_id,period_key,period_date,duration_minutes,body,status,version,created_at,updated_at';
const LESSON_LIST_FIELDS =
  'id,title,subject_id,class_id,topic_id,term_id,period_key,period_date,duration_minutes,status,version,updated_at';

export interface LessonRow {
  id: string;
  title: string;
  subject_id: string;
  class_id: string | null;
  topic_id: string | null;
  term_id: string | null;
  period_key: string | null;
  period_date: string | null;
  duration_minutes: number;
  body: unknown;
  status: 'draft' | 'approved' | 'archived';
  version: number;
}

export function registerLessonRoutes(router: Router<AuthedContext>): void {
  router.get('/api/lessons', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);
    if (query.termId) filters.push(['term_id', 'eq', query.termId]);
    if (query.status) filters.push(['status', 'eq', query.status]);
    /*
     * Owner-scoped unless the school's owner asked for the whole school.
     *
     * This used to add the filter only for `scope: 'mine'` and let anything
     * else fall through to RLS, which was safe while RLS returned owned-plus-
     * shared for everybody. 0028 made that false for a Super Admin, so the
     * decision is explicit and shared with the three other routes that read
     * teacher content. See scopeToOwner.
     */
    scopeToOwner(ctx.principal, query.scope, filters);
    if (query.search) filters.push(['title', 'ilike', `*${query.search}*`]);

    const rows = await db.select('lessons', {
      select: LESSON_LIST_FIELDS,
      filters,
      order: 'updated_at.desc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ lessons: rows });
  });

  router.get('/api/lessons/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<LessonRow>('lessons', {
      select: LESSON_FIELDS,
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    // RLS returning no row and the row not existing are indistinguishable to the
    // caller, which is intentional: a 404 here must not confirm that an id exists
    // for someone else (security check 33).
    if (row) return json({ lesson: row, shared: false });

    /*
     * Not the caller's own lesson. It may still be one a colleague shared.
     *
     * Migration 0009 removed the row-level share policy, because it exposed
     * `body` — which holds the assessment guidance and teacher notes — to every
     * active member. Shared content now comes back from a SECURITY DEFINER
     * function that strips those sections inside the database, so a direct
     * PostgREST call gets the same redacted payload this route returns.
     */
    const [shared] = await db.rpc<
      {
        id: string;
        title: string;
        subject_id: string;
        body: unknown;
        shared_by: string;
        updated_at: string;
      }[]
    >('app_shared_lesson', { p_lesson: id });

    if (!shared) throw new ApiError('not_found');

    return json({
      lesson: { ...shared, status: 'approved', version: 0, class_id: null, topic_id: null },
      // The client uses this to present the lesson read-only and to explain
      // why the teacher-only sections are absent.
      shared: true,
    });
  });

  /**
   * The classroom payload. Built from the stored body through the presentation
   * projection, never by trimming fields in the client.
   */
  router.get('/api/lessons/:id/presentation', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    /*
     * `deleted_at is null` is asked for HERE as well as in the policy, and
     * that duplication is deliberate.
     *
     * Migration 0030 already covers both arms of this route -- the SELECT
     * policy hides a trashed lesson from its owner, and `app_shared_lesson`
     * tests `deleted_at` inside the definer function. This is not a doubt
     * about either. It is the one boundary CLAUDE.md rule 3 names: the single
     * door into Class Mode, the pupil worksheet and the offline download. The
     * cost of being wrong here is a trashed lesson on a projector in front of
     * a class, so the condition is stated in the code a reviewer reads as well
     * as in the policy they have to go and look up. Everywhere else in the
     * Worker the policy is left to do it alone, which is 0030's argument and
     * is not weakened by one explicit test at the sharpest edge.
     */
    const [row] = await db.select<LessonRow>('lessons', {
      select: 'id,title,body,status',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['deleted_at', 'is', null],
      ],
      limit: 1,
    });

    /*
     * Approval is enforced HERE, once, because this endpoint is the only door
     * into everything that reaches a class: Class Mode (the projector), the
     * pupil worksheet print, and the offline download that Class Mode reads in
     * airplane mode. Gating the three callers instead would be three places to
     * forget, and the worksheet is the one most easily overlooked -- handing a
     * sheet to thirty pupils is as much "reaching a class" as projecting it.
     *
     * PRD §3: "nothing reaches a class until the teacher approves it." Until
     * now the filter above was id + workspace only, while `Today` offered
     * "Open Class Mode" beside a badge that read "Draft".
     *
     * The check is on the OWNED row only. The shared fallback below cannot be
     * unapproved: `POST /api/resources/publish` refuses anything whose status
     * is not `approved`, so a lesson can only be in the library approved. It
     * also carries no `status` to test -- `app_shared_lesson` does not return
     * one.
     *
     * An archived lesson is refused too, which is deliberate: it was taught,
     * and it is no longer the current material.
     */
    if (row && row.status !== 'approved') throw new ApiError('lesson_not_approved');
    /*
     * Fall back to the shared, sanitised copy.
     *
     * Migration 0009 made the raw row owner-only, so without this a colleague
     * projecting a lesson someone shared with them would get a 404 — and
     * sharing is advertised as including Class Mode. The sanitised body has
     * already had the teacher-only sections removed inside the database, and
     * toPresentation() removes them again from its own allowlist, so the two
     * agree regardless of which path produced the body.
     *
     * This arm CANNOT carry the explicit `deleted_at` test the owned arm
     * above does: the function is `security definer` and returns no
     * `deleted_at` to filter on, so its liveness test is necessarily the one
     * inside its own body (0030 adds it there, for the lesson and for the
     * joined library entry). Nothing in this file can second-guess it, which
     * is worth saying rather than leaving as an apparent omission.
     */
    const source =
      row ??
      (
        await db.rpc<{ id: string; title: string; body: unknown }[]>('app_shared_lesson', {
          p_lesson: id,
        })
      )[0];

    if (!source) throw new ApiError('not_found');

    const body = LessonBodySchema.parse(source.body);
    const presentation = toPresentation(source.title, body);

    // Belt and braces: if a future change widens the projection, this throws here
    // rather than putting an answer on a projector.
    assertNoTeacherContent(presentation);

    return json({ presentation });
  });

  router.post('/api/lessons', async (ctx) => {
    const input = await readJson(ctx.request, CreateLessonSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert<LessonRow>(
      'lessons',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        subject_id: input.subjectId,
        class_id: input.classId,
        topic_id: input.topicId,
        term_id: input.termId,
        title: input.title,
        period_key: input.periodKey,
        period_date: input.periodDate,
        duration_minutes: input.durationMinutes,
        body: input.body,
        status: 'draft',
      },
      { select: LESSON_FIELDS },
    );
    return json({ lesson: row }, 201);
  });

  router.patch('/api/lessons/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateLessonSchema);
    const db = userClient(ctx.principal, ctx.env);

    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.body !== undefined) patch.body = input.body;
    if (input.status !== undefined) patch.status = input.status;
    if (input.topicId !== undefined) patch.topic_id = input.topicId;
    if (input.periodKey !== undefined) patch.period_key = input.periodKey;
    if (input.periodDate !== undefined) patch.period_date = input.periodDate;
    if (input.durationMinutes !== undefined) patch.duration_minutes = input.durationMinutes;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    // Optimistic concurrency, enforced in the WHERE clause rather than by reading
    // first and then writing — which would race.
    const rows = await db.update<LessonRow>('lessons', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['version', 'eq', input.expectedVersion],
      ],
      select: LESSON_FIELDS,
    });

    if (rows.length === 0) {
      // Distinguish "gone" from "someone else saved first" so the UI can say which.
      const [exists] = await db.select<{ version: number }>('lessons', {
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
    return json({ lesson: rows[0] });
  });

  router.delete('/api/lessons/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    /*
     * A SOFT delete: the row stays, invisible, for 30 days (migration 0030).
     *
     * THE STORAGE DELETION USED TO BE HERE, AND HAS MOVED TO THE PURGE.
     *
     * It existed because `attachments.lesson_id` is `on delete cascade`
     * (0004), so the metadata rows went with the lesson while the stored
     * objects did not -- every file a deleted lesson held stayed in the private
     * bucket with nothing pointing at it, on a 1 GB free-tier bucket that only
     * ever grows. That problem has not gone away; it has moved to the end of
     * the retention window, where `app_trash_due` hands the Worker the storage
     * paths and the sweep deletes the objects BEFORE calling
     * `app_purge_trash`.
     *
     * Leaving the call here would have been worse than having no trash at all:
     * a soft delete fires no cascade, so the attachment rows survive, and
     * destroying their bytes now means a restored lesson comes back listing
     * files that no longer exist -- a recovery that LOOKS like it worked. For
     * the same reason the attachment rows themselves are deliberately not
     * touched: they are what restore needs.
     */
    /*
     * Through `app_trash_item`, not a direct update of the column.
     *
     * An ordinary UPDATE cannot set `deleted_at`: Postgres requires the NEW
     * row to satisfy the SELECT policy, and that policy is exactly what
     * `deleted_at` switches off -- so the statement is refused with "new row
     * violates row-level security policy". Migration 0030 explains it at
     * length. The function is `security definer` and re-checks the owner and
     * the membership itself.
     */
    const trashed = await db.rpc<boolean>('app_trash_item', { p_kind: 'lesson', p_id: id });

    /*
     * Still 204 when nothing matched, as the hard delete was. "Delete
     * something that is already gone" is the teacher tapping twice on a slow
     * connection, or the offline queue replaying; answering 404 to that turns
     * a no-op into an error message about a lesson they have already thrown
     * away.
     */
    if (!trashed) ctx.log.info({ code: 'trash.lesson.noop' });
    return noContent();
  });

  /** Copy a lesson to another class, term or period. */
  router.post('/api/lessons/:id/copy', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, CopyLessonSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [source] = await db.select<LessonRow>('lessons', {
      select: LESSON_FIELDS,
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    /*
     * A trashed source cannot be copied, and no filter is needed to stop it.
     *
     * The select above goes through `lessons_select_own`, which since 0030
     * requires `deleted_at is null`, so a trashed lesson returns no row and
     * this is the 404 -- the same answer the teacher gets for an id that was
     * never theirs. Checked rather than assumed, because the alternative is
     * silent: a copy of a trashed lesson would be a LIVE row with a live
     * `period_key`, which is the one way a thrown-away lesson could come back
     * into a timetable slot without anyone restoring anything.
     */
    if (!source) throw new ApiError('not_found');

    // A copy starts as a draft even when the source was approved: the teacher is
    // asked to re-approve for the new class rather than inheriting approval.
    const [row] = await db.insert<LessonRow>(
      'lessons',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        subject_id: source.subject_id,
        class_id: input.targetClassId ?? source.class_id,
        topic_id: source.topic_id,
        term_id: input.targetTermId ?? source.term_id,
        title: input.newTitle ?? `${source.title} (copy)`,
        period_key: input.targetPeriodKey,
        period_date: input.targetPeriodDate,
        duration_minutes: source.duration_minutes,
        body: source.body,
        status: 'draft',
      },
      { select: LESSON_FIELDS },
    );
    return json({ lesson: row }, 201);
  });

  /**
   * Carry an unfinished topic forward.
   *
   * Writes an explicit record rather than remapping a queue, so the original date
   * and the reason survive any number of further moves. See docs/REFERENCES.md §2.4.
   */
  router.post('/api/carry-forward', async (ctx) => {
    const input = await readJson(ctx.request, CarryForwardSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'carry_forwards',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        topic_id: input.topicId,
        from_period_date: input.fromPeriodDate,
        to_period_date: input.toPeriodDate,
        to_period_key: input.toPeriodKey,
        reason: input.reason,
        note: input.note,
      },
      { select: 'id,topic_id,from_period_date,to_period_date,to_period_key,reason,note' },
    );

    // The topic itself is marked so the syllabus view and the weekly review agree
    // with the planner about what still needs teaching.
    await db.update('syllabus_topics', { status: 'needs_revision' }, {
      filters: [
        ['id', 'eq', input.topicId],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: 'id',
    });

    return json({ carryForward: row }, 201);
  });

  /**
   * Close a carry-forward: "I have now taught this."
   *
   * Without it `resolved_at` was only ever READ, never written, so every
   * carry-forward stayed in "Worth revisiting" forever. The list grew for the
   * life of the workspace and the Review screen's most actionable section was
   * the one that could never be cleared — which teaches a teacher to ignore it.
   *
   * Scoped to the owner, not just the workspace: a carry-forward is one
   * teacher's note about their own class, and a colleague marking it taught
   * would be asserting something they cannot know. RLS already restricts the
   * rows; this makes the intent explicit at the route.
   */
  router.patch('/api/carry-forward/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, ResolveCarryForwardSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.update(
      'carry_forwards',
      // Re-opening is allowed: a teacher who closes one by mistake should not
      // need an administrator to undo it.
      { resolved_at: input.resolved ? new Date().toISOString() : null },
      {
        filters: [
          ['id', 'eq', id],
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
          ['owner_id', 'eq', ctx.principal.user.userId],
        ],
        select: 'id,topic_id,from_period_date,to_period_date,to_period_key,reason,note,resolved_at',
      },
    );
    if (!row) throw new ApiError('not_found');
    return json({ carryForward: row });
  });

  router.get('/api/carry-forward', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('carry_forwards', {
      select: 'id,topic_id,from_period_date,to_period_date,to_period_key,reason,note,resolved_at',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['resolved_at', 'is', null],
      ],
      order: 'to_period_date.asc',
      limit: 100,
    });
    return json({ carryForwards: rows });
  });
}

/** Parses and validates a stored lesson body, for other modules. */
export function parseLessonBody(value: unknown): LessonBody {
  const result = LessonBodySchema.safeParse(value);
  if (!result.success) {
    throw new ApiError('internal_error', { detail: 'stored lesson body failed validation' });
  }
  return result.data;
}
