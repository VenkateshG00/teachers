/**
 * Subjects, classes, terms and syllabus topics.
 *
 * Every handler reads and writes through `userClient`, so RLS is the enforcement
 * layer and these handlers only have to be correct about shape, not about access.
 * Ownership columns are set from the principal and are not accepted from the body
 * (security checks 34, 51) — the request schemas in shared/api.ts do not even
 * contain an `ownerId` or `workspaceId` field to send.
 */

import { ApiError } from '../../shared/errors.js';
import {
  CreateSubjectSchema,
  UpdateSubjectSchema,
  CreateClassSchema,
  UpdateClassSchema,
  CreateTermSchema,
  UpdateTermSchema,
  CreateTopicSchema,
  UpdateTopicProgressSchema,
  UpdateTopicSchema,
  ListQuerySchema,
} from '../../shared/api.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import type { RouteParams } from '../http.js';
import { userClient } from '../supabase.js';
import { resolveOwner } from './schedule.js';
import { audit } from '../audit.js';
import { requireAdmin, scopeToOwner } from '../auth.js';
import type { AuthedContext } from '../context.js';

export interface SubjectRow {
  id: string;
  code: string;
  name: string;
  name_te: string;
  colour: string;
  visibility: 'private' | 'shared';
  owner_id: string | null;
  archived: boolean;
}

const SUBJECT_FIELDS = 'id,code,name,name_te,colour,visibility,owner_id,archived';
// `owner_id` included: without it nothing in a response says whose class a
// row is, so an administrator's picker showed forty indistinguishable
// "Class 6 A" entries.
const CLASS_FIELDS = 'id,name,grade,section,subject_id,archived,owner_id';
const TERM_FIELDS = 'id,name,start_date,end_date';
const TOPIC_FIELDS =
  'id,subject_id,class_id,term_id,unit,title,title_te,objectives,sequence,status';

export function registerCurriculumRoutes(router: Router<AuthedContext>): void {
  /* ------------------------------------------------------------- subjects */

  router.get('/api/subjects', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    if (query.status !== 'archived') filters.push(['archived', 'eq', false]);

    /*
     * The visibility filter is EXPLICIT, and must stay that way.
     *
     * It used to be absent, with a comment explaining that RLS already returned
     * shared entries plus the caller's own. That was true until 0022 let a
     * Super Admin read every teacher's private subject — at which point an
     * absent filter would have put forty teachers' private inventions into the
     * Super Admin's own Planner, Syllabus and Assistant pickers as subjects
     * they do not teach.
     *
     * That is the same defect as `loadTeachingDays`, `GET /api/slots` and
     * `GET /api/classes`: a widened policy under a query that still assumed the
     * old one. Here the route states what it wants rather than inheriting it.
     *
     * `scope=all` is what the eye icon on the Classes & subjects screen sends.
     * It is refused for anyone but a Super Admin even though RLS would refuse
     * it too, because a clear 403 beats an empty list.
     */
    if (query.scope === 'all') {
      if (!ctx.principal.isSuperAdmin) {
        throw new ApiError('forbidden', {
          detail: 'only a super admin lists other teachers\' private subjects',
        });
      }
    } else {
      // Shared catalogue plus the caller's own private subjects: what every
      // picker in the application needs, for every role.
      filters.push([
        'or',
        'raw',
        `(visibility.eq.shared,owner_id.eq.${ctx.principal.user.userId})`,
      ]);
    }

    const rows = await db.select<SubjectRow>('subjects', {
      select: SUBJECT_FIELDS,
      filters,
      order: 'name.asc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ subjects: rows });
  });

  router.post('/api/subjects', async (ctx) => {
    const input = await readJson(ctx.request, CreateSubjectSchema);
    const db = userClient(ctx.principal, ctx.env);

    // A teacher may only create a private subject. A Super Admin creating a shared
    // catalog entry is a different, audited action. RLS enforces this too; refusing
    // here gives a clear message instead of an opaque policy violation.
    const wantsShared = input.visibility === 'shared';
    if (wantsShared && !ctx.principal.isSuperAdmin) {
      throw new ApiError('forbidden', { detail: 'only a super admin creates catalog subjects' });
    }

    const [row] = await db.insert<SubjectRow>(
      'subjects',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: wantsShared ? null : ctx.principal.user.userId,
        code: input.code,
        name: input.name,
        name_te: input.nameTe,
        colour: input.colour,
        visibility: input.visibility,
      },
      { select: SUBJECT_FIELDS },
    );

    if (wantsShared) {
      await audit(ctx.env, ctx.log, {
        workspaceId: ctx.principal.membership.workspaceId,
        actorId: ctx.principal.user.userId,
        action: 'catalog.subject_create',
        targetType: 'subject',
        targetId: row?.id ?? null,
        metadata: { code: input.code },
      });
    }

    return json({ subject: row }, 201);
  });

  router.patch('/api/subjects/:id', async (ctx, params: RouteParams) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateSubjectSchema);
    const db = userClient(ctx.principal, ctx.env);

    // Build the patch from an explicit allowlist. Spreading the parsed input would
    // still be safe because the schema is strict, but naming each column keeps the
    // write surface visible in a diff.
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.nameTe !== undefined) patch.name_te = input.nameTe;
    if (input.colour !== undefined) patch.colour = input.colour;
    if (input.archived !== undefined) patch.archived = input.archived;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const rows = await db.update<SubjectRow>('subjects', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: SUBJECT_FIELDS,
    });
    if (rows.length === 0) throw new ApiError('not_found');

    if (input.archived !== undefined) {
      ctx.log.info({ code: 'subject.archive', note: String(input.archived) });
    }
    return json({ subject: rows[0] });
  });

  /* -------------------------------------------------------------- classes */

  router.get('/api/classes', async (ctx) => {
    /*
     * Scoped to one teacher. Before 0019 this needed no owner filter, because
     * RLS returned only the caller's own rows. `classes_select_admin` broke
     * that: an administrator's own Planner, Syllabus, After-class and
     * Assistant pickers began listing EVERY teacher's classes as
     * indistinguishable duplicates. Same shape as the `loadTeachingDays`
     * regression, in a different file.
     */
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ['owner_id', 'eq', resolveOwner(ctx, query.teacherId)],
    ];
    /*
     * Archived classes are hidden unless asked for, which matches the subjects
     * route. The filter used to be unconditional, and that made archiving a
     * one-way door: `DELETE /api/classes/:id` archives rather than deletes, but
     * an archived class could never appear in any list, so nothing could ever
     * bring it back. A teacher who archived the wrong class had no recourse.
     */
    if (query.status !== 'archived') filters.push(['archived', 'eq', false]);
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);

    const rows = await db.select('classes', {
      select: CLASS_FIELDS,
      filters,
      order: 'grade.asc,section.asc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ classes: rows });
  });

  router.post('/api/classes', async (ctx) => {
    const input = await readJson(ctx.request, CreateClassSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'classes',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: resolveOwner(ctx, input.teacherId),
        subject_id: input.subjectId,
        name: input.name,
        grade: input.grade,
        section: input.section,
      },
      { select: CLASS_FIELDS },
    );
    return json({ class: row }, 201);
  });

  router.patch('/api/classes/:id', async (ctx, params: RouteParams) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateClassSchema);
    const db = userClient(ctx.principal, ctx.env);

    // An explicit allowlist rather than a spread, so the write surface is
    // visible in a diff. `subject_id` and `owner_id` are absent on purpose:
    // see UpdateClassSchema.
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.grade !== undefined) patch.grade = input.grade;
    if (input.section !== undefined) patch.section = input.section;
    if (input.archived !== undefined) patch.archived = input.archived;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    /*
     * No `owner_id` filter here, and that is correct rather than an omission:
     * `classes_update_own` restricts a teacher to their own rows, and 0019's
     * `classes_update_admin` lets the office correct a class it entered. Adding
     * an owner filter would break the second case; widening the policy without
     * one would be the bug this file already carries a comment about.
     */
    const rows = await db.update('classes', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: CLASS_FIELDS,
    });
    if (rows.length === 0) throw new ApiError('not_found');
    return json({ class: rows[0] });
  });

  router.delete('/api/classes/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    // Archive rather than delete: historical lessons, logs and reports reference it.
    const rows = await db.update('classes', { archived: true }, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: CLASS_FIELDS,
    });
    if (rows.length === 0) throw new ApiError('not_found');
    return noContent();
  });

  /* ---------------------------------------------------------------- terms */

  router.get('/api/terms', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('terms', {
      select: TERM_FIELDS,
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      order: 'start_date.asc',
      limit: 50,
    });
    return json({ terms: rows });
  });

  router.post('/api/terms', async (ctx) => {
    requireAdmin(ctx.principal);
    const input = await readJson(ctx.request, CreateTermSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'terms',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        name: input.name,
        start_date: input.startDate,
        end_date: input.endDate,
      },
      { select: TERM_FIELDS },
    );

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.term_update',
      targetType: 'term',
      targetId: (row as { id?: string } | undefined)?.id ?? null,
    });
    return json({ term: row }, 201);
  });

  /**
   * A full replace of a term's name and dates, plus the one thing changing its
   * dates can silently break: `term_id` on everything already filed is frozen
   * at the moment it was written (0023), not re-derived when `terms` changes.
   * `app_recompute_terms` (0041) re-runs the same lookup for every row in the
   * workspace, so a grown, shrunk or shifted range is reflected everywhere a
   * report reads `term_id`, not only in new rows written after today.
   */
  router.patch('/api/terms/:id', async (ctx, params) => {
    requireAdmin(ctx.principal);
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateTermSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.update(
      'terms',
      { name: input.name, start_date: input.startDate, end_date: input.endDate },
      {
        filters: [
          ['id', 'eq', id],
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ],
        select: TERM_FIELDS,
      },
    );
    if (!row) throw new ApiError('not_found');

    const moved = await db.rpc<number>('app_recompute_terms', {
      p_workspace: ctx.principal.membership.workspaceId,
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.term_update',
      targetType: 'term',
      targetId: id,
      metadata: { count: moved },
    });
    return json({ term: row, refiled: moved });
  });

  /**
   * `terms_admin_write` (0017) already permits this; the FK on every table
   * that names a term is `on delete set null` (0002, 0004). In practice a
   * row never even passes through that unfiled state: the FK's SET NULL runs
   * as an UPDATE, which fires the row's own `_term` BEFORE UPDATE trigger
   * (0023) on the way through, and that trigger's guard -- "an explicit term
   * on the incoming row wins" -- does not hold for a value the FK action is
   * itself in the middle of setting to null, so it recomputes from the row's
   * own date immediately and finds whichever OTHER term now covers it, if
   * any. `app_recompute_terms` runs anyway, as a defensive no-op confirmed
   * by its own test (`tests/integration/terms-quotes-extra-periods.test.ts`):
   * cheap, and a backstop if a future table referencing `terms` is added
   * without that trigger.
   */
  router.delete('/api/terms/:id', async (ctx, params) => {
    requireAdmin(ctx.principal);
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    const [existing] = await db.select<{ id: string }>('terms', {
      select: 'id',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    if (!existing) throw new ApiError('not_found');

    await db.delete('terms', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });

    const moved = await db.rpc<number>('app_recompute_terms', {
      p_workspace: ctx.principal.membership.workspaceId,
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.term_delete',
      targetType: 'term',
      targetId: id,
      metadata: { count: moved },
    });
    return noContent();
  });

  /* --------------------------------------------------------------- topics */

  router.get('/api/topics', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    // Owner-scoped unless the school's owner asked for the whole school. This
    // route had NO owner filter before 0028 widened the policy; see scopeToOwner.
    scopeToOwner(ctx.principal, query.scope, filters);
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);
    if (query.classId) filters.push(['class_id', 'eq', query.classId]);
    if (query.termId) filters.push(['term_id', 'eq', query.termId]);

    const rows = await db.select('syllabus_topics', {
      select: TOPIC_FIELDS,
      filters,
      order: 'sequence.asc,title.asc',
      limit: query.limit,
      offset: query.offset,
    });
    return json({ topics: rows });
  });

  router.post('/api/topics', async (ctx) => {
    const input = await readJson(ctx.request, CreateTopicSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'syllabus_topics',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        subject_id: input.subjectId,
        class_id: input.classId,
        term_id: input.termId,
        unit: input.unit,
        title: input.title,
        title_te: input.titleTe,
        objectives: input.objectives,
        sequence: input.sequence,
      },
      { select: TOPIC_FIELDS },
    );
    return json({ topic: row }, 201);
  });

  router.patch('/api/topics/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateTopicSchema);
    const db = userClient(ctx.principal, ctx.env);

    const patch: Record<string, unknown> = {};
    if (input.classId !== undefined) patch.class_id = input.classId;
    if (input.termId !== undefined) patch.term_id = input.termId;
    if (input.unit !== undefined) patch.unit = input.unit;
    if (input.title !== undefined) patch.title = input.title;
    if (input.titleTe !== undefined) patch.title_te = input.titleTe;
    if (input.objectives !== undefined) patch.objectives = input.objectives;
    if (input.sequence !== undefined) patch.sequence = input.sequence;
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    /*
     * `status` is deliberately NOT patchable here. Progress moves through
     * /progress, so an edit to a topic's wording cannot quietly reset what a
     * teacher has already recorded as taught -- which would also silently
     * change the coverage figure the Review screen reports.
     */
    const [row] = await db.update('syllabus_topics', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      select: TOPIC_FIELDS,
    });
    if (!row) throw new ApiError('not_found');
    return json({ topic: row });
  });

  router.delete('/api/topics/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    /*
     * A SOFT delete since 0030: the row is marked, not destroyed, and the
     * teacher has 30 days to restore it before the scheduled purge removes it.
     *
     * Why an UPDATE is enough to hide it. 0030 added `deleted_at is null` to
     * `syllabus_topics_select_own` (and to the Super Admin's widened read), so
     * the row vanishes from every reader in the Worker without one of them
     * being touched. That is deliberate: the previous reversible-removal
     * feature in this file -- `archived` on classes, a few hundred lines up --
     * is filtered in the handlers instead, there are three hand-written copies
     * of that filter, and it has already failed twice. A trash has around
     * thirty readers; remembering was never going to work.
     *
     * The predicate also went into the UPDATE policy's USING clause, which is
     * why a trashed topic cannot be edited back to life through a direct
     * PostgREST call -- restore is `app_restore_item`, one audited path.
     *
     * Owner-scoped, not merely workspace-scoped: a syllabus topic is one
     * teacher's plan for their own class, and a colleague deleting it would
     * remove coverage history they cannot see the consequences of.
     *
     * Lessons keep their `topic_id`, because nothing is deleted and the ON
     * DELETE SET NULL cascade therefore does not fire. A restored topic comes
     * back with the lessons still attached to it, which is the point.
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
    await db.rpc<boolean>('app_trash_item', { p_kind: 'topic', p_id: id });
    /*
     * Still 204, and still silent about whether a row matched. The route was
     * idempotent before and stays so: deleting an id that is already in the
     * trash is not an error a teacher can act on.
     */
    return noContent();
  });

  router.patch('/api/topics/:id/progress', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateTopicProgressSchema);
    const db = userClient(ctx.principal, ctx.env);

    const rows = await db.update('syllabus_topics', { status: input.status }, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      select: TOPIC_FIELDS,
    });
    if (rows.length === 0) throw new ApiError('not_found');
    return json({ topic: rows[0] });
  });
}
