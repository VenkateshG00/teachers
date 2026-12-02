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
    const [resource] = await db.select<{ id: string }>('resources', {
      select: 'id',
      filters: [
        ['id', 'eq', id],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });
    if (!resource) throw new ApiError('not_found');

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
     * The shares go with it automatically: `resource_shares.resource_id` is
     * `references resources (id) on delete cascade`
     * (0004_content.sql:210), so deleting them here first would be a second
     * statement doing nothing. Said explicitly because the opposite assumption
     * is the natural one to make.
     */
    await db.delete('resources', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
    });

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

    const existing = await db.select<{ id: string }>('attachments', {
      select: 'id',
      filters: [
        ['workspace_id', 'eq', ws],
        ['owner_id', 'eq', owner],
      ],
      limit: LIMITS.attachmentsPerLesson * 50,
    });
    if (existing.length >= LIMITS.attachmentsPerLesson * 50) {
      throw new ApiError('payload_too_large', { detail: 'attachment quota reached' });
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
