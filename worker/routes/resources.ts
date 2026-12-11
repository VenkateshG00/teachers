/**
 * The resource library, explicit sharing, and private attachments.
 *
 * Attachment handling is where most of the file-upload checks land (21, 22, 48):
 *   - The storage key is `<workspace>/<owner>/<attachment-id>`, built entirely from
 *     server-generated uuids. A user-supplied filename is stored as a display label
 *     and never touches a path, so there is nothing to traverse.
 *   - Content type and size are checked against an allowlist before the upload URL
 *     is issued, and the bucket itself enforces both again.
 *   - Downloads are short-lived signed URLs, minted only for the owner.
 */

import { ApiError } from '../../shared/errors.js';
import { ShareResourceSchema, CreateResourceLinkSchema, ListQuerySchema } from '../../shared/api.js';
import { ALLOWED_ATTACHMENT_TYPES, LIMITS } from '../../shared/constants.js';
import { json, noContent, readJson, parseQuery, requireUuid, Router } from '../http.js';
import { userClient } from '../supabase.js';
import { audit } from '../audit.js';
import { enforceRateLimit } from '../ratelimit.js';
import type { AuthedContext } from '../context.js';
import { z } from 'zod';

const RESOURCE_FIELDS =
  'id,kind,title,url,lesson_id,quiz_id,attachment_id,subject_id,grade,language,notes,owner_id,updated_at';

const RequestUploadSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    contentType: z.enum(ALLOWED_ATTACHMENT_TYPES),
    sizeBytes: z.number().int().min(1).max(LIMITS.attachmentBytes),
    lessonId: z.string().uuid().nullable().default(null),
  })
  .strict();

export function registerResourceRoutes(router: Router<AuthedContext>): void {
  /* ------------------------------------------------------------- library */

  router.get('/api/resources', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
    ];
    if (query.subjectId) filters.push(['subject_id', 'eq', query.subjectId]);
    if (query.grade) filters.push(['grade', 'eq', query.grade]);
    if (query.language) filters.push(['language', 'eq', query.language]);
    if (query.search) filters.push(['title', 'ilike', `*${query.search}*`]);
    // 'mine' narrows to owned; 'shared' and 'all' rely on RLS, which already
    // exposes exactly the caller's own rows plus explicitly shared ones.
    if (query.scope === 'mine') filters.push(['owner_id', 'eq', ctx.principal.user.userId]);

    const rows = await db.select<{ id: string; owner_id: string }>('resources', {
      select: RESOURCE_FIELDS,
      filters,
      order: 'updated_at.desc',
      limit: query.limit,
      offset: query.offset,
    });

    const shares = await db.select<{ resource_id: string }>('resource_shares', {
      select: 'resource_id',
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      limit: 500,
    });
    const sharedIds = new Set(shares.map((s) => s.resource_id));

    return json({
      resources: rows.map((r) => ({
        ...r,
        shared: sharedIds.has(r.id),
        mine: r.owner_id === ctx.principal.user.userId,
      })),
    });
  });

  router.post('/api/resources/link', async (ctx) => {
    const input = await readJson(ctx.request, CreateResourceLinkSchema);

    // A stored link is rendered as an anchor, so only http(s) is accepted —
    // `javascript:` and `data:` URLs are rejected here rather than being relied on
    // to be inert in the client (security check 19).
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new ApiError('validation_failed', { fields: { url: 'Not a valid web address.' } });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ApiError('validation_failed', {
        fields: { url: 'Only http and https links can be saved.' },
      });
    }

    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.insert(
      'resources',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        owner_id: ctx.principal.user.userId,
        kind: 'link',
        title: input.title,
        url: parsed.toString(),
        subject_id: input.subjectId,
        grade: input.grade,
        language: input.language,
        notes: input.notes,
      },
      { select: RESOURCE_FIELDS },
    );
    return json({ resource: row }, 201);
  });

  /** Publish a lesson or quiz into the library as a resource. */
  router.post('/api/resources/publish', async (ctx) => {
    const schema = z
      .object({
        kind: z.enum(['lesson', 'quiz', 'worksheet']),
        id: z.string().uuid(),
        title: z.string().trim().min(1).max(200),
      })
      .strict();
    const input = await readJson(ctx.request, schema);
    const db = userClient(ctx.principal, ctx.env);
    const ws = ctx.principal.membership.workspaceId;

    // Only APPROVED material may enter the library. A draft is still being worked
    // on and must not become a classroom resource (brief §5).
    const table = input.kind === 'quiz' ? 'quizzes' : 'lessons';
    const [source] = await db.select<{ id: string; status: string; subject_id: string }>(table, {
      select: 'id,status,subject_id',
      filters: [
        ['id', 'eq', input.id],
        ['workspace_id', 'eq', ws],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!source) throw new ApiError('not_found');
    if (source.status !== 'approved') {
      throw new ApiError('conflict', { detail: 'approve the material before publishing it' });
    }

    const [row] = await db.insert(
      'resources',
      {
        workspace_id: ws,
        owner_id: ctx.principal.user.userId,
        kind: input.kind,
        title: input.title,
        subject_id: source.subject_id,
        ...(input.kind === 'quiz' ? { quiz_id: input.id } : { lesson_id: input.id }),
      },
      { select: RESOURCE_FIELDS },
    );
    return json({ resource: row }, 201);
  });

  /* --------------------------------------------------------------- share */

  router.post('/api/resources/:id/share', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    await readJson(ctx.request, ShareResourceSchema.partial().strict());
    const db = userClient(ctx.principal, ctx.env);

    // The RLS insert policy already requires ownership; this read makes the
    // failure a clean 404 rather than a policy violation.
    const [resource] = await db.select<{
      id: string;
      lesson_id: string | null;
      quiz_id: string | null;
    }>('resources', {
      select: 'id,lesson_id,quiz_id',
      filters: [
        ['id', 'eq', id],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!resource) throw new ApiError('not_found');

    // Colleagues are not shown unapproved material whatever this route does
    // (migration 0038). Refusing here stops "Share with school" appearing to
    // work on something that was returned to draft after it was published.
    const materialId = resource.lesson_id ?? resource.quiz_id;
    if (materialId) {
      const [source] = await db.select<{ status: string }>(
        resource.lesson_id ? 'lessons' : 'quizzes',
        {
          select: 'status',
          filters: [
            ['id', 'eq', materialId],
            ['owner_id', 'eq', ctx.principal.user.userId],
          ],
          limit: 1,
        },
      );
      if (source?.status !== 'approved') {
        throw new ApiError(resource.lesson_id ? 'lesson_not_approved' : 'quiz_not_approved');
      }
    }

    await db.insert('resource_shares', {
      workspace_id: ctx.principal.membership.workspaceId,
      resource_id: id,
      shared_by: ctx.principal.user.userId,
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'resource.share',
      targetType: 'resource',
      targetId: id,
    });
    return json({ shared: true }, 201);
  });

  /**
   * Remove something from the library.
   *
   * There was no delete route at all, and the DIKSHA search is built to add
   * links in bulk — so the one screen a school fills fastest had unbounded,
   * unremovable growth. Owner-scoped: a teacher removes their own entries, and
   * a shared one disappears for colleagues too, which is why the shares go
   * first rather than being left as rows pointing at nothing.
   */
  router.delete('/api/resources/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    /*
     * A SOFT delete since 0030: the row is marked, not destroyed, and the
     * teacher has 30 days to restore it before the scheduled purge removes it.
     *
     * THE CASCADE NO LONGER FIRES, AND THAT WAS NEARLY A BUG. The comment this
     * replaces was right about the old behaviour -- `resource_shares.resource_id`
     * is `references resources (id) on delete cascade` (0004_content.sql:210),
     * so a hard delete revoked a colleague's access as a side effect. An UPDATE
     * fires neither that cascade nor the one from `resources` to its shares, so
     * on its own this change would have left a trashed library entry sitting in
     * the school library for every active member to open.
     *
     * It does not, because 0030 added `deleted_at is null` to
     * `resources_select_shared` and to both `app_shared_lesson` and
     * `app_shared_quiz` -- the `security definer` functions that read past RLS
     * to serve `GET /api/lessons/:id/presentation`. Trashing a library entry is
     * exactly what un-sharing means, so the entry stops making its lesson
     * visible even when the lesson itself is live. That is the boundary in
     * CLAUDE.md rule 3: what can reach a projector in front of a class.
     *
     * Still no DELETE of `resource_shares` here. The share rows survive by
     * design: restoring the entry restores the sharing with it, which is what a
     * teacher who undid a mistake expects.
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
    await db.rpc<boolean>('app_trash_item', { p_kind: 'resource', p_id: id });

    /*
     * NOT audited. Removing your own saved link is ordinary housekeeping, and
     * `resource.share`/`resource.unshare` exist because those change what
     * COLLEAGUES can see. Logging every tidy-up would bury the events an
     * administrator actually reads.
     */
    return noContent();
  });

  router.delete('/api/resources/:id/share', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('resource_shares', {
      filters: [
        ['resource_id', 'eq', id],
        ['shared_by', 'eq', ctx.principal.user.userId],
      ],
    });
    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'resource.unshare',
      targetType: 'resource',
      targetId: id,
    });
    return noContent();
  });

  /* ---------------------------------------------------------- attachments */

  /**
   * Issues a one-off signed upload URL. The attachment row is created first so the
   * storage key is a uuid we minted, not anything the client chose.
   */
  router.post('/api/attachments/upload-url', async (ctx) => {
    await enforceRateLimit(ctx.env, ctx.log, 'upload', ctx.principal.user.userId);
    const input = await readJson(ctx.request, RequestUploadSchema);
    const ws = ctx.principal.membership.workspaceId;
    const owner = ctx.principal.user.userId;
    const db = userClient(ctx.principal, ctx.env);

    /*
     * The per-teacher ceiling on attachments across the whole workspace.
     * Unchanged at 500; named because it is now referenced three times.
     */
    const quota = LIMITS.attachmentsPerLesson * 50;

    /*
     * FILES IN THE TRASH DO NOT COUNT TOWARDS THE QUOTA, by the owner's
     * decision, and that is why this is two reads where it used to be one.
     *
     * `attachments` has no `deleted_at` of its own: 0030 put the trash on the
     * LESSON. So "is this file in the trash?" is a question about the row's
     * parent, and these are the only two kinds of file a teacher can have that
     * are NOT in the trash:
     *
     *   1. files hanging on no lesson at all -- nothing can have trashed them;
     *   2. files on a lesson that is still live.
     *
     * The second read uses PostgREST's `!inner` embed, so an attachment
     * survives the join only if its lesson does. The embedded
     * `deleted_at is null` is stated explicitly rather than left to
     * `lessons_select_own`: this read goes through `userClient`, so RLS really
     * is applying the same predicate, but nobody should have to know that to
     * see why the number is right. It is also the shape that fails loudly --
     * a wrong embed name makes PostgREST answer 400, which surfaces as a 500,
     * instead of quietly counting rows that should not be there.
     *
     * Two reads rather than one left embed on purpose. A left embed would
     * return `lessons: null` both for a trashed lesson and for no lesson at
     * all, leaving the Worker to re-implement the join in JavaScript off a
     * value whose shape (`null` or `[]`) decides the answer -- and the wrong
     * guess there is silently permissive. One extra subrequest out of the free
     * plan's 50 is the cheaper half of that trade.
     *
     * Each read is capped at the ceiling, which keeps the sum bounded without
     * changing the comparison: if either part alone reaches the ceiling the
     * total does too, and otherwise both parts are exact.
     */
    const [looseFiles, filesOnLiveLessons] = await Promise.all([
      db.select<{ id: string }>('attachments', {
        select: 'id',
        filters: [
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
          // The precedent for an IS NULL filter is `['resolved_at', 'is', null]`
          // in worker/routes/work.ts; `encodeFilterValue` renders it as `is.null`.
          ['lesson_id', 'is', null],
        ],
        limit: quota,
      }),
      db.select<{ id: string }>('attachments', {
        select: 'id,lessons!inner(id)',
        filters: [
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
          ['lessons.deleted_at', 'is', null],
        ],
        limit: quota,
      }),
    ]);

    if (looseFiles.length + filesOnLiveLessons.length >= quota) {
      /*
       * `detail` never reaches the client (shared/errors.ts), so this sentence
       * is for whoever reads the log. The teacher's wording lives in
       * `uploadMessage` in src/components/Attachments.tsx, and it already says
       * the right thing -- remove a file you no longer need -- which stays true
       * now that trashing one frees the allowance immediately.
       */
      throw new ApiError('payload_too_large', {
        detail: `attachment quota reached: ${quota} live files; trashed files are excluded`,
      });
    }

    /*
     * The per-LESSON cap, which was only ever a client-side promise.
     *
     * The check above is per owner across the whole workspace (500). The
     * client enforces `attachmentsPerLesson` before it uploads, so a teacher
     * is told early -- but anything calling this endpoint directly could hang
     * a hundred files on one lesson, and `LessonBodySchema.sources` is capped
     * at 20, so past that point the lesson could not even record them.
     */
    if (input.lessonId) {
      const onLesson = await db.select<{ id: string }>('attachments', {
        select: 'id',
        filters: [
          ['workspace_id', 'eq', ws],
          ['owner_id', 'eq', owner],
          ['lesson_id', 'eq', input.lessonId],
        ],
        limit: LIMITS.attachmentsPerLesson + 1,
      });
      if (onLesson.length >= LIMITS.attachmentsPerLesson) {
        throw new ApiError('payload_too_large', {
          detail: `at most ${LIMITS.attachmentsPerLesson} files per lesson`,
        });
      }
    }

    const attachmentId = crypto.randomUUID();
    const storagePath = `${ws}/${owner}/${attachmentId}`;

    const [row] = await db.insert<{ id: string }>(
      'attachments',
      {
        id: attachmentId,
        workspace_id: ws,
        owner_id: owner,
        lesson_id: input.lessonId,
        storage_path: storagePath,
        content_type: input.contentType,
        size_bytes: input.sizeBytes,
        // Kept for display only. Stripped of any path separators regardless.
        original_name: input.fileName.replace(/[/\\]/g, '_').slice(0, 255),
      },
      { select: 'id' },
    );

    // Storage signing is a Storage API call, not a PostgREST RPC.
    const response = await fetch(
      `${ctx.env.SUPABASE_URL}/storage/v1/object/upload/sign/attachments/${storagePath}`,
      {
        method: 'POST',
        headers: {
          apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ expiresIn: 300 }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) {
      // Roll the metadata row back so a failed upload does not leave a phantom
      // attachment that points at nothing.
      await db.delete('attachments', { filters: [['id', 'eq', attachmentId]] });
      throw new ApiError('upstream_unavailable', { detail: `storage sign ${response.status}` });
    }
    const signedBody = await response.json<{ url?: string; token?: string }>();

    return json(
      {
        attachmentId: row?.id ?? attachmentId,
        uploadUrl: `${ctx.env.SUPABASE_URL}/storage/v1${signedBody.url ?? ''}`,
        token: signedBody.token ?? null,
        expiresInSeconds: 300,
      },
      201,
    );
  });

  /** A short-lived download URL for an attachment the caller owns. */
  /**
   * The teacher's own uploaded files.
   *
   * WHY THIS EXISTS. `upload-url` inserts the `attachments` row BEFORE the
   * bytes are sent, and nothing confirms the upload. On the exact case this
   * product is built for -- a teacher on a weak phone connection -- a dropped
   * PUT leaves a row with no object behind it, counting against the
   * 500-per-owner quota. Until now there was no way to see such a row at all:
   * the only reader was `GET /api/attachments/:id/url`, which needs an id you
   * could only have if the upload had worked.
   *
   * So an invisible, un-deletable row could accumulate until a teacher was
   * told she had reached a quota she could not inspect. This makes them
   * visible, which is the precondition for clearing them.
   */
  router.get('/api/attachments', async (ctx) => {
    const query = parseQuery(ctx.url, ListQuerySchema);
    const db = userClient(ctx.principal, ctx.env);

    const filters: [string, string, string | number | boolean | null][] = [
      ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      // Owner-scoped explicitly as well as by RLS. An attachment is a
      // teacher's own file and no policy here is widened for an administrator,
      // but stating it means a future policy change cannot silently widen this
      // read -- which is how five HIGH findings happened in the timetable.
      ['owner_id', 'eq', ctx.principal.user.userId],
    ];
    if (query.lessonId) filters.push(['lesson_id', 'eq', query.lessonId]);

    const rows = await db.select(
      'attachments',
      {
        select: 'id,lesson_id,original_name,content_type,size_bytes,created_at',
        filters,
        order: 'created_at.desc',
        limit: query.limit,
        offset: query.offset,
      },
    );
    return json({ attachments: rows });
  });

  router.get('/api/attachments/:id/url', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.select<{ storage_path: string; content_type: string }>('attachments', {
      select: 'storage_path,content_type',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!row) throw new ApiError('not_found');

    const response = await fetch(
      `${ctx.env.SUPABASE_URL}/storage/v1/object/sign/attachments/${row.storage_path}`,
      {
        method: 'POST',
        headers: {
          apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ expiresIn: 300 }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) throw new ApiError('upstream_unavailable');
    const body = await response.json<{ signedURL?: string }>();

    return json({
      url: `${ctx.env.SUPABASE_URL}/storage/v1${body.signedURL ?? ''}`,
      contentType: row.content_type,
      expiresInSeconds: 300,
    });
  });

  router.delete('/api/attachments/:id', async (ctx, params) => {
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.select<{ storage_path: string }>('attachments', {
      select: 'storage_path',
      filters: [
        ['id', 'eq', id],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!row) throw new ApiError('not_found');

    // Remove the object first; a failure here leaves the row so the orphan is
    // visible and retryable, rather than leaving an unreferenced private file.
    const response = await fetch(
      `${ctx.env.SUPABASE_URL}/storage/v1/object/attachments/${row.storage_path}`,
      {
        method: 'DELETE',
        headers: {
          apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
        },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok && response.status !== 404) {
      throw new ApiError('upstream_unavailable', { detail: `storage delete ${response.status}` });
    }

    await db.delete('attachments', { filters: [['id', 'eq', id]] });
    return noContent();
  });
}
