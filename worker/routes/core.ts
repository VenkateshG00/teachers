/**
 * Health, the signed-in teacher's own profile, onboarding, their own AI provider
 * key, and push subscriptions.
 */

import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import {
  EmptyTrashSchema,
  PushSubscribeSchema,
  RestoreFromTrashSchema,
  SetAiKeySchema,
} from '../../shared/api.js';
import { LANGUAGES } from '../../shared/constants.js';
import { json, noContent, readJson, Router } from '../http.js';
import { userClient, preMembershipClient } from '../supabase.js';
import { authenticate } from '../auth.js';
import { enforceRateLimit } from '../ratelimit.js';
import {
  aiKeyAad,
  canSealSecrets,
  encryptSecret,
  requireAiKeySecret,
  secretHint,
} from '../crypto.js';
import type { AuthedContext, PublicContext } from '../context.js';
import type { Logger } from '../log.js';
import { configProblems } from '../env.js';

const UpdateProfileSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    preferredLanguage: z.enum(LANGUAGES).optional(),
    onboarded: z.boolean().optional(),
  })
  .strict();

/**
 * The only columns of `teacher_ai_keys` any response path may see. `ciphertext`
 * and `iv` are deliberately not declared here, so a select list that named them
 * would not type-check its way into a response body.
 */
interface TeacherAiKeyRow {
  readonly provider: string;
  readonly hint: string;
  readonly updated_at: string;
}

/**
 * Proves a pasted Groq key works, before it is stored.
 *
 * `GET /openai/v1/models` is chosen over a chat completion on purpose: it is
 * authenticated, so an unusable key answers 401, and it generates no tokens, so
 * verification does not eat into the teacher's own per-minute allowance.
 *
 * The provider's error body is never read. Groq's error text can echo request
 * content, and nothing from it may reach a log field or a client.
 */
async function verifyGroqKey(apiKey: string, log: Logger): Promise<void> {
  let response: Response;
  try {
    response = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      // A header, not a query parameter, so the key cannot reach a proxy access
      // log — the same reasoning as worker/ai/groq.ts.
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    log.exception(
      { code: 'ai.teacher_key_verify', aiProvider: 'groq', note: 'provider unreachable' },
      error,
    );
    throw new ApiError('upstream_unavailable', { detail: 'could not reach groq to verify a key' });
  }

  if (response.status === 401 || response.status === 403) {
    log.warn({
      code: 'ai.teacher_key_verify',
      aiProvider: 'groq',
      aiStatus: 'rejected',
      status: response.status,
      note: 'provider refused the key',
    });
    throw new ApiError('validation_failed', {
      fields: {
        apiKey:
          'Groq did not accept this key. Check that the whole key was copied and that it has not been revoked.',
      },
    });
  }

  /*
   * Groq's own 429. Deliberately NOT reported as an invalid key: refusing the
   * paste would be wrong, because waiting fixes it and the key may be perfectly
   * good. `ai_busy` already says "try again in a minute" to a teacher.
   */
  if (response.status === 429) {
    throw new ApiError('ai_busy', { detail: 'groq rate limited the verification call' });
  }

  if (!response.ok) {
    log.warn({
      code: 'ai.teacher_key_verify',
      aiProvider: 'groq',
      aiStatus: 'error',
      status: response.status,
      note: 'provider could not verify the key',
    });
    throw new ApiError('upstream_unavailable', {
      detail: `groq verification returned ${response.status}`,
    });
  }
}

export function registerPublicRoutes(router: Router<PublicContext>): void {
  /**
   * Claims an outstanding invitation for the signed-in user's own address.
   *
   * This lives on the PUBLIC router because the caller is authenticated but is
   * not yet a member, so `requirePrincipal` would reject them before any
   * authenticated route could run. The token is still verified here; only the
   * membership requirement is skipped, and the database function reads the
   * address from `auth.users` rather than from the request.
   *
   * It exists because the `on_auth_user_created` trigger can only fire for a
   * NEW account. An invited teacher who already had an account would otherwise
   * be permanently stuck at "No workspace found".
   */
  router.post('/api/claim-invitation', async (ctx) => {
    if (!ctx.config.capabilities.database) throw new ApiError('feature_not_configured');

    const user = await authenticate(ctx.request, ctx.env);
    await enforceRateLimit(ctx.env, ctx.log, 'admin', `claim:${user.userId}`);

    /*
     * The user's OWN token, not the service role.
     *
     * `app_claim_invitation()` derives identity from `auth.uid()`. The
     * service-role key carries no `sub` claim, so calling it that way made
     * auth.uid() NULL, the function took its null branch, and the endpoint
     * returned `claimed: false` every time — the teacher it exists for stayed
     * stuck. Forwarding the user's token is also the only safe shape: passing a
     * user id as a parameter instead would turn this into an impersonation
     * endpoint.
     */
    const db = preMembershipClient(user.token, ctx.env);
    const rows = await db.rpc<{ claimed: boolean; workspace_id: string | null }[]>(
      'app_claim_invitation',
      {},
    );
    const result = rows[0] ?? { claimed: false, workspace_id: null };

    ctx.log.info({
      code: 'invitation.claim',
      note: result.claimed ? 'claimed' : 'nothing to claim',
    });

    return json({ claimed: result.claimed, workspaceId: result.workspace_id });
  });

  /**
   * Health. Deliberately says only whether each capability is configured — never a
   * value, a URL or a version (security checks 10, 12). It is unauthenticated so
   * uptime checks work, which is precisely why it must stay this thin.
   */
  router.get('/api/health', async (ctx) => {
    const problems = configProblems(ctx.env);

    /*
     * `?deep=1` actually touches the database.
     *
     * The shallow check only reports whether configuration is present, which
     * would read "ok" while Supabase is paused — and a free project pauses
     * after about a week of inactivity. An uptime check pointed at the shallow
     * endpoint would therefore never notice the one outage most likely to
     * happen. The deep check is opt-in so that a frequent liveness probe does
     * not itself cost a database round trip every time.
     */
    let database: 'unknown' | 'reachable' | 'unreachable' = 'unknown';
    if (ctx.url.searchParams.get('deep') === '1' && ctx.config.capabilities.database) {
      /*
       * Probe choice matters, and an earlier version got it wrong.
       *
       * It called `/rest/v1/` with the anon key. That endpoint accepts only the
       * service role, so it answered 401 and the check reported "unreachable"
       * against a database that was demonstrably up — a false alarm, which is
       * worse than no alarm.
       *
       * `/auth/v1/settings` is the right probe for the anon path: it is served
       * by the project, accepts the publishable or anon key, and returns 200
       * while the project is awake. When a service-role key is present we use
       * PostgREST instead, which exercises the database itself rather than
       * only the auth service.
       */
      const useServiceRole = Boolean(ctx.env.SUPABASE_SERVICE_ROLE_KEY);
      const url = useServiceRole
        ? `${ctx.env.SUPABASE_URL}/rest/v1/`
        : `${ctx.env.SUPABASE_URL}/auth/v1/settings`;
      const key = useServiceRole
        ? (ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '')
        : (ctx.env.SUPABASE_ANON_KEY ?? '');

      try {
        const response = await fetch(url, {
          headers: useServiceRole
            ? { apikey: key, authorization: `Bearer ${key}` }
            : { apikey: key },
          signal: AbortSignal.timeout(5000),
        });
        database = response.ok ? 'reachable' : 'unreachable';
      } catch {
        database = 'unreachable';
      }
    }

    const healthy = ctx.config.capabilities.database && database !== 'unreachable';

    return json(
      {
        status: !ctx.config.capabilities.database
          ? 'unconfigured'
          : healthy
            ? 'ok'
            : 'degraded',
        appName: ctx.config.appName,
        capabilities: ctx.config.capabilities,
        database,
        // The names of missing variables, never their values. Shown so an
        // operator can diagnose a fresh deployment without reading logs.
        configurationProblems: ctx.config.isProduction ? problems.length : problems,
      },
      healthy ? 200 : 503,
    );
  });

  /**
   * The small amount of configuration the browser legitimately needs before
   * sign-in. Everything here is public by definition; no secret is reachable.
   */
  router.get('/api/config', async (ctx) => {
    return json({
      appName: ctx.config.appName,
      timezone: ctx.config.timezone,
      supabaseUrl: ctx.env.SUPABASE_URL ?? null,
      supabaseAnonKey: ctx.env.SUPABASE_ANON_KEY ?? null,
      capabilities: ctx.config.capabilities,
      // The VAPID PUBLIC key is public by design; the private key never leaves the
      // Worker and is not in this object.
      vapidPublicKey: ctx.config.capabilities.push ? (ctx.env.VAPID_PUBLIC_KEY ?? null) : null,
    });
  });
}

export function registerMeRoutes(router: Router<AuthedContext>): void {
  router.get('/api/me', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);

    const [profile] = await db.select<{
      id: string;
      display_name: string;
      preferred_language: string;
      onboarded_at: string | null;
    }>('profiles', {
      select: 'id,display_name,preferred_language,onboarded_at',
      filters: [['id', 'eq', ctx.principal.user.userId]],
      limit: 1,
    });

    const [workspace] = await db.select<{
      id: string;
      name: string;
      timezone: string;
      teaching_days: string[];
      default_language: string;
    }>('workspaces', {
      select: 'id,name,timezone,teaching_days,default_language',
      filters: [['id', 'eq', ctx.principal.membership.workspaceId]],
      limit: 1,
    });

    return json({
      user: {
        id: ctx.principal.user.userId,
        email: ctx.principal.user.email,
        displayName: profile?.display_name ?? '',
        preferredLanguage: profile?.preferred_language ?? 'en',
        onboarded: Boolean(profile?.onboarded_at),
      },
      membership: {
        workspaceId: ctx.principal.membership.workspaceId,
        role: ctx.principal.membership.role,
        status: ctx.principal.membership.status,
      },
      workspace: workspace ?? null,
      capabilities: ctx.config.capabilities,
    });
  });

  router.patch('/api/me', async (ctx) => {
    const input = await readJson(ctx.request, UpdateProfileSchema);
    const db = userClient(ctx.principal, ctx.env);

    const patch: Record<string, unknown> = {};
    if (input.displayName !== undefined) patch.display_name = input.displayName;
    if (input.preferredLanguage !== undefined) patch.preferred_language = input.preferredLanguage;
    if (input.onboarded !== undefined) {
      patch.onboarded_at = input.onboarded ? new Date().toISOString() : null;
    }
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const [row] = await db.update('profiles', patch, {
      filters: [['id', 'eq', ctx.principal.user.userId]],
      select: 'id,display_name,preferred_language,onboarded_at',
    });
    return json({ profile: row });
  });

  /* ------------------------------------------- the teacher's own AI key */

  /**
   * Stores a teacher's own Groq key, after proving it works.
   *
   * WHY A LIVE CALL BEFORE SAVING. The alternative is discovering the key is
   * wrong at the moment it is used, which is 8am in front of a class. A paste
   * that lost its last character, or a key that was revoked in the Groq console
   * last month, is refused here while the teacher is still looking at the
   * Settings screen and can fix it. `GET /v1/models` is the cheapest proof
   * available: it is authenticated, so a bad key answers 401, and it generates
   * nothing, so it spends none of the teacher's own tokens-per-minute budget.
   *
   * The response carries `hint`, `provider` and `updatedAt` and NOTHING else.
   * The key is write-only from the moment it arrives: no route returns it, no
   * log line holds it, and `/api/config` has never known about it.
   *
   * one row, which is also what the primary key in migration 0029 enforces.
   */
  /*
   * POST, not PUT, although this replaces the whole key.
   *
   * `worker/index.ts` answers anything outside GET/POST/PATCH/DELETE with a
   * 400 before the router is consulted, and `Router` has no `.put`. Adding the
   * method would mean touching the allowlist, the `allow` header, the Router
   * and the client for a shade of REST semantics this codebase uses nowhere
   * else. POST to a fixed path, replacing what is there, is the house pattern.
   */
  router.post('/api/me/ai-key', async (ctx) => {
    /*
     * Checked FIRST, before the body is read and before Groq is called. An
     * unconfigured deployment should refuse immediately rather than verify a
     * key against a provider and then discover it has nowhere safe to put it.
     */
    const keySecret = requireAiKeySecret(ctx.env);

    const input = await readJson(ctx.request, SetAiKeySchema);

    /*
     * A tighter bucket than the `write` one index.ts already applied, because
     * this handler makes an OUTBOUND call on someone else's service.
     *
     * `upload` rather than `ai`: the comment on the `diksha` bucket in
     * worker/ratelimit.ts makes the argument already — an outbound call that is
     * not a generation should not share the counter that exists to protect the
     * provider's generation quota, or twelve key pastes would leave a teacher
     * unable to draft a lesson. 12 per five minutes is far beyond what pasting
     * a key legitimately needs.
     */
    await enforceRateLimit(ctx.env, ctx.log, 'upload', `aikey:${ctx.principal.user.userId}`);

    await verifyGroqKey(input.apiKey, ctx.log);

    /*
     * Sealed AGAINST THIS ROW. See the aad note in worker/crypto.ts: without
     * it, a teacher could paste a colleague's ciphertext and iv into their own
     * row -- a write their own RLS policy permits -- and spend the colleague's
     * key. Both ids come from the session.
     */
    const sealed = await encryptSecret(
      input.apiKey,
      keySecret,
      aiKeyAad(ctx.principal.membership.workspaceId, ctx.principal.user.userId),
    );
    const hint = secretHint(input.apiKey);

    const db = userClient(ctx.principal, ctx.env);

    /*
     * Select-then-write rather than an upsert, matching the push-subscription
     * handler below. It keeps the ownership columns out of the UPDATE path
     * entirely: a re-paste rewrites only the sealed value and the hint.
     */
    /*
     * Both ids, not just the owner. The primary key is
     * (workspace_id, owner_id), so a teacher who belonged to two workspaces
     * would have the probe find the OTHER workspace's row, take the UPDATE
     * branch, match zero rows, and get a 200 saying the key was stored when
     * nothing was written. One school makes that unreachable today; the filter
     * costs nothing and does not depend on it staying that way.
     */
    const existing = await db.select<{ owner_id: string }>('teacher_ai_keys', {
      select: 'owner_id',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });

    const sealedColumns = {
      provider: input.provider,
      ciphertext: sealed.ciphertext,
      iv: sealed.iv,
      hint,
    };

    // Never the ciphertext and never the iv — there is no reason for a response
    // path to be able to read them, so the select list cannot name them.
    const returning = 'provider,hint,updated_at';
    let saved: TeacherAiKeyRow | undefined;

    if (existing.length > 0) {
      [saved] = await db.update<TeacherAiKeyRow>('teacher_ai_keys', sealedColumns, {
        filters: [
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
          ['owner_id', 'eq', ctx.principal.user.userId],
        ],
        select: returning,
      });
    } else {
      [saved] = await db.insert<TeacherAiKeyRow>(
        'teacher_ai_keys',
        {
          // Both come from the verified session. Neither is in SetAiKeySchema,
          // which is `.strict()`, so a body carrying either is rejected whole
          // rather than quietly ignored (AGENTS.md rule 2).
          workspace_id: ctx.principal.membership.workspaceId,
          owner_id: ctx.principal.user.userId,
          ...sealedColumns,
        },
        { select: returning },
      );
    }

    // The hint is four characters and is what Settings displays; it is not a
    // secret. `note` is developer-written, as worker/log.ts requires.
    ctx.log.info({ code: 'ai.teacher_key_set', aiProvider: input.provider, note: 'stored' });

    return json({
      hint: saved?.hint ?? hint,
      provider: saved?.provider ?? input.provider,
      updatedAt: saved?.updated_at ?? null,
    });
  });

  /**
   * Whether a key is configured, and which one it is — never the key itself,
   * and never the ciphertext. The select list is the enforcement.
   */
  router.get('/api/me/ai-key', async (ctx) => {
    /*
     * Checked HERE as well as on the write, and that ordering is the point.
     *
     * Without it, a deployment with no AI_KEY_SECRET answered
     * `{configured: false}`, Settings rendered the paste form, and the refusal
     * arrived only after the teacher had typed their real Groq key and pressed
     * Save. Offering a control the server will refuse is this codebase's most
     * repeated defect; doing it with somebody's credential in the box is the
     * worst version of it.
     */
    if (!canSealSecrets(ctx.env)) throw new ApiError('feature_not_configured');
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select<TeacherAiKeyRow>('teacher_ai_keys', {
      select: 'provider,hint,updated_at',
      filters: [
        // Both, so this row is the same one POST writes and DELETE removes.
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
      limit: 1,
    });

    return json({
      configured: Boolean(row),
      hint: row?.hint ?? null,
      provider: row?.provider ?? null,
      updatedAt: row?.updated_at ?? null,
    });
  });

  /**
   * Removes the key. The teacher's AI requests fall back to the school's, which
   * is exactly the state they were in before they pasted one.
   *
   * Filtered on the session's own ids, so this cannot be aimed at anybody else;
   * `teacher_ai_keys_delete_own` in migration 0029 would refuse it even if it
   * were.
   */
  router.delete('/api/me/ai-key', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    await db.delete('teacher_ai_keys', {
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['owner_id', 'eq', ctx.principal.user.userId],
      ],
    });
    ctx.log.info({ code: 'ai.teacher_key_cleared', note: 'removed' });
    return noContent();
  });

  /* -------------------------------------------------------- trash */

  /**
   * What the teacher has thrown away, within the retention window.
   *
   * Through an RPC rather than four selects, and that is forced rather than
   * stylistic: migration 0030 puts `deleted_at is null` into the SELECT
   * policies, so a trashed row is invisible to its own owner through an
   * ordinary query. `app_trash_list` is `security definer` and re-asserts the
   * membership check inside its body, exactly as `app_shared_lesson` does --
   * the same pattern, for the same reason.
   *
   * It takes no parameters. There is no `?scope=`, no administrator path and
   * no way to read anybody else's: a trash is the most private thing in the
   * product, which is also why 0030 narrowed the Super Admin's widened read to
   * exclude it.
   */
  router.get('/api/trash', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const [rows, retentionDays] = await Promise.all([
      db.rpc<{ kind: string; id: string; title: string; deleted_at: string }[]>(
        'app_trash_list',
        {},
      ),
      /*
       * Read from the database, not retyped here as a literal.
       *
       * This used to be a hand-written `const retentionDays = 30`, a second
       * copy of the number `app_trash_retention_days()` already holds (0030,
       * then changed to 7 by 0031). Two copies of one number is exactly the
       * shape of bug this codebase keeps finding in review: nothing stopped
       * them disagreeing, and the day they did, this endpoint would have shown
       * a countdown that did not match when the purge actually ran. One
       * function, one caller, now.
       */
      db.rpc<number>('app_trash_retention_days', {}),
    ]);

    /*
     * The countdown is computed here rather than in SQL so the screen can say
     * "4 days left" instead of showing a date a teacher has to subtract from.
     */
    const items = (rows ?? []).map((row) => {
      const deletedAt = new Date(row.deleted_at);
      const elapsed = (Date.now() - deletedAt.getTime()) / 86_400_000;
      return {
        kind: row.kind,
        id: row.id,
        title: row.title,
        deletedAt: row.deleted_at,
        daysLeft: Math.max(0, Math.ceil(retentionDays - elapsed)),
      };
    });

    return json({ items, retentionDays });
  });

  /**
   * Put something back.
   *
   * Also an RPC, and for a sharper reason than the list: 0030's UPDATE policy
   * refuses a trashed row in its USING clause, so restore cannot be an
   * ordinary PATCH. That is deliberate -- it makes restore one audited path
   * rather than any client that can write a column.
   *
   * `app_restore_item` does not touch `status`, so a lesson that was archived
   * when it was thrown away comes back archived rather than as a draft.
   */
  router.post('/api/trash/restore', async (ctx) => {
    const input = await readJson(ctx.request, RestoreFromTrashSchema);
    const db = userClient(ctx.principal, ctx.env);

    const outcome = await db.rpc<string>('app_restore_item', {
      p_kind: input.kind,
      p_id: input.id,
    });

    /*
     * `slot_taken` is the one a teacher actually hits, and it needs its own
     * sentence. Trashing frees the period deliberately so a replacement can be
     * written; restoring then collides with that replacement. Without this the
     * teacher saw "That already exists." about a lesson they could not see,
     * with nothing to do about it.
     */
    if (outcome === 'slot_taken') {
      throw new ApiError('already_exists', {
        fields: {
          id:
            input.kind === 'topic'
              ? 'A topic with the same unit and title is back in your syllabus, so this one cannot be restored on top of it. Delete or rename that one first.'
              : 'You have written another lesson for that period since this one went to the trash. Move or delete that lesson first, and this one can come back.',
        },
      });
    }

    /*
     * `not_found` covers already restored, already purged, and never the
     * caller's. One answer for all three: distinguishing them would tell a
     * caller whether somebody else's id exists.
     */
    if (outcome !== 'restored') throw new ApiError('not_found');

    ctx.log.info({ code: 'trash.restored', note: input.kind });
    return json({ restored: true });
  });

  /**
   * Empty it early, for one item or for everything.
   *
   * This does NOT delete. It back-dates `deleted_at` past the retention window
   * so the ordinary scheduled purge collects the rows on its next tick --
   * including their storage objects, which no Postgres function can remove.
   * One code path owns destruction, so "empty now" can never become the route
   * that leaks files into a 1 GB bucket.
   *
   * The teacher is therefore told the truth: the items are gone from their
   * trash immediately, and the files follow shortly.
   */
  router.post('/api/trash/empty', async (ctx) => {
    const input = await readJson(ctx.request, EmptyTrashSchema);
    const db = userClient(ctx.principal, ctx.env);

    const emptied = await db.rpc<number>('app_empty_trash', {
      p_kind: input.kind,
      p_id: input.id,
    });

    ctx.log.info({ code: 'trash.emptied', count: emptied ?? 0 });
    return json({ emptied: emptied ?? 0 });
  });

  /* --------------------------------------------------------- push */

  router.post('/api/push/subscribe', async (ctx) => {
    if (!ctx.config.capabilities.push) throw new ApiError('feature_not_configured');
    const input = await readJson(ctx.request, PushSubscribeSchema);
    const db = userClient(ctx.principal, ctx.env);

    // Only a real push service endpoint is accepted, so the scheduled sender
    // cannot be pointed at an arbitrary host (security check 23).
    let endpoint: URL;
    try {
      endpoint = new URL(input.endpoint);
    } catch {
      throw new ApiError('validation_failed', { fields: { endpoint: 'Not a valid endpoint.' } });
    }
    if (endpoint.protocol !== 'https:') {
      throw new ApiError('validation_failed', { fields: { endpoint: 'Must be https.' } });
    }

    // Re-subscribing the same browser updates its row rather than adding one.
    const existing = await db.select<{ id: string }>('push_subscriptions', {
      select: 'id',
      filters: [['endpoint', 'eq', input.endpoint]],
      limit: 1,
    });

    if (existing.length > 0) {
      await db.update('push_subscriptions', {
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        reminder_time: input.reminderTime,
        enabled: true,
        failure_count: 0,
      }, {
        filters: [['id', 'eq', existing[0]!.id]],
        select: 'id',
      });
      return json({ subscribed: true, updated: true });
    }

    await db.insert('push_subscriptions', {
      workspace_id: ctx.principal.membership.workspaceId,
      user_id: ctx.principal.user.userId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      reminder_time: input.reminderTime,
    });
    return json({ subscribed: true, updated: false }, 201);
  });

  /**
   * Unsubscribes one device, or all of them.
   *
   * `?endpoint=` removes just the calling browser, which is what a teacher
   * turning reminders off on their phone means. Without it, every device the
   * teacher owns was silently unsubscribed.
   */
  router.delete('/api/push/subscribe', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const endpoint = ctx.url.searchParams.get('endpoint');

    const filters: [string, string, string | number | boolean | null][] = [
      ['user_id', 'eq', ctx.principal.user.userId],
    ];
    if (endpoint) {
      if (endpoint.length > 1000) throw new ApiError('invalid_request');
      filters.push(['endpoint', 'eq', endpoint]);
    }

    await db.delete('push_subscriptions', { filters });
    return noContent();
  });

  router.get('/api/push/status', async (ctx) => {
    if (!ctx.config.capabilities.push) {
      return json({ available: false, subscriptions: [] });
    }
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('push_subscriptions', {
      select: 'id,reminder_time,enabled,failure_count,last_success_at,created_at',
      filters: [['user_id', 'eq', ctx.principal.user.userId]],
      limit: 10,
    });
    return json({ available: true, subscriptions: rows });
  });

  /* ------------------------------------------------------------- quotes */

  router.get('/api/quotes', async (ctx) => {
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('quotes', {
      select: 'id,text_en,text_te,attribution',
      filters: [
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ['active', 'eq', true],
      ],
      limit: 100,
    });
    return json({ quotes: rows });
  });
}
