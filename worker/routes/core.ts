/**
 * Health, the signed-in teacher's own profile, onboarding, and push subscriptions.
 */

import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import { PushSubscribeSchema } from '../../shared/api.js';
import { LANGUAGES } from '../../shared/constants.js';
import { json, noContent, readJson, Router } from '../http.js';
import { userClient, preMembershipClient } from '../supabase.js';
import { authenticate } from '../auth.js';
import { enforceRateLimit } from '../ratelimit.js';
import type { AuthedContext, PublicContext } from '../context.js';
import { configProblems } from '../env.js';

const UpdateProfileSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    preferredLanguage: z.enum(LANGUAGES).optional(),
    onboarded: z.boolean().optional(),
  })
  .strict();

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
