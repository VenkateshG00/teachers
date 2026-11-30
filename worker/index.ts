/**
 * The Worker entry point.
 *
 * It serves two things from one origin: the built PWA (through the ASSETS binding)
 * and the `/api` surface. One origin removes CORS entirely (security check 27 — the
 * app has no CORS configuration because it needs none) and gives the eventual
 * Trusted Web Activity a single host to verify against.
 *
 * Request flow:
 *   /api/*  -> security headers -> public router -> authenticate + authorize
 *              -> rate limit -> authenticated router -> handler
 *   /*      -> security headers -> static assets (SPA fallback)
 *
 * Authentication is resolved by THIS file, before dispatch, so a route handler
 * cannot be written that forgets to check it.
 */

import { ApiError } from '../shared/errors.js';
import { readConfig } from './env.js';
import type { Env } from './env.js';
import { createLogger, actorRef } from './log.js';
import { requirePrincipal } from './auth.js';
import { Router, errorResponse, securityHeaders, withHeaders } from './http.js';
import type { AuthedContext, PublicContext } from './context.js';
import { enforceRateLimit, clientIp } from './ratelimit.js';
import { registerPublicRoutes, registerMeRoutes } from './routes/core.js';
import { registerCurriculumRoutes } from './routes/curriculum.js';
import { registerScheduleRoutes } from './routes/schedule.js';
import { registerLessonRoutes } from './routes/lessons.js';
import { registerQuizRoutes } from './routes/quizzes.js';
import { registerWorkRoutes } from './routes/work.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerResourceRoutes } from './routes/resources.js';
import { registerDikshaRoutes } from './routes/diksha.js';
import { registerSyllabusImportRoutes } from './routes/syllabus-import.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerImportRoutes } from './routes/imports.js';
import { runReminderSweep } from './scheduled.js';

const publicRouter = new Router<PublicContext>();
registerPublicRoutes(publicRouter);

const authedRouter = new Router<AuthedContext>();
registerMeRoutes(authedRouter);
registerCurriculumRoutes(authedRouter);
registerScheduleRoutes(authedRouter);
registerLessonRoutes(authedRouter);
registerQuizRoutes(authedRouter);
registerWorkRoutes(authedRouter);
registerAiRoutes(authedRouter);
registerResourceRoutes(authedRouter);
registerDikshaRoutes(authedRouter);
registerSyllabusImportRoutes(authedRouter);
registerAdminRoutes(authedRouter);
registerImportRoutes(authedRouter);

/** Writes are rate limited more tightly than reads. */
function limitFor(method: string, pathname: string): 'api' | 'write' | 'admin' {
  if (pathname.startsWith('/api/admin/')) return 'admin';
  return method === 'GET' ? 'api' : 'write';
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = readConfig(env);
    const headers = securityHeaders(env.SUPABASE_URL, config.isProduction);
    const url = new URL(request.url);

    if (!url.pathname.startsWith('/api/')) {
      // Static assets. The SPA fallback is configured in wrangler.jsonc, so a deep
      // link such as /planner/2026-01-12 returns index.html and the client routes it.
      const response = await env.ASSETS.fetch(request);
      return withHeaders(response, headers);
    }

    const requestId = crypto.randomUUID();
    const log = createLogger(requestId, config.isProduction);
    const started = Date.now();

    const publicCtx: PublicContext = {
      request,
      url,
      env,
      config,
      log,
      requestId,
      waitUntil: (promise) => ctx.waitUntil(promise),
    };

    try {
      // Only the methods the API actually uses. HEAD and OPTIONS are not needed:
      // same-origin requests never preflight.
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) {
        return withHeaders(
          errorResponse(new ApiError('invalid_request'), requestId),
          { ...headers, allow: 'GET, POST, PATCH, DELETE' },
        );
      }

      // 1. Public routes: health and the pre-sign-in configuration.
      const publicMatch = publicRouter.match(request.method, url.pathname);
      if (publicMatch) {
        const response = await publicMatch.handler(publicCtx, publicMatch.params);
        log.info({
          method: request.method,
          route: publicMatch.pattern,
          status: response.status,
          durationMs: Date.now() - started,
        });
        return withHeaders(response, headers);
      }

      // 2. Everything else requires a verified session AND a current, active
      //    membership. Both are resolved here, before any handler runs.
      const authedMatch = authedRouter.match(request.method, url.pathname);
      if (!authedMatch) {
        const allowed = authedRouter.allowedMethods(url.pathname);
        if (allowed.length > 0) {
          return withHeaders(errorResponse(new ApiError('invalid_request'), requestId), {
            ...headers,
            allow: allowed.join(', '),
          });
        }
        return withHeaders(errorResponse(new ApiError('not_found'), requestId), headers);
      }

      if (!config.capabilities.database) {
        throw new ApiError('feature_not_configured', { detail: 'supabase not configured' });
      }

      // An unauthenticated flood is limited by IP before any token work is done,
      // so signature verification cannot itself be used as a cost amplifier.
      await enforceRateLimit(env, log, 'api', `ip:${clientIp(request)}`);

      const principal = await requirePrincipal(request, env);
      await enforceRateLimit(
        env,
        log,
        limitFor(request.method, url.pathname),
        principal.user.userId,
      );

      const authedCtx: AuthedContext = { ...publicCtx, principal };
      const response = await authedMatch.handler(authedCtx, authedMatch.params);

      log.info({
        method: request.method,
        route: authedMatch.pattern,
        status: response.status,
        durationMs: Date.now() - started,
        actor: await actorRef(principal.user.userId),
        role: principal.membership.role,
      });

      return withHeaders(response, headers);
    } catch (error) {
      if (error instanceof ApiError) {
        // The detail is for us; the body the client receives never carries it.
        log.warn({
          method: request.method,
          route: url.pathname.startsWith('/api/') ? 'api' : 'asset',
          status: error.status,
          code: error.code,
          durationMs: Date.now() - started,
          note: error.detail ?? '',
        });
        return withHeaders(errorResponse(error, requestId), headers);
      }

      log.exception(
        { method: request.method, status: 500, durationMs: Date.now() - started },
        error,
      );
      return withHeaders(
        errorResponse(new ApiError('internal_error'), requestId),
        headers,
      );
    }
  },

  /**
   * The scheduled handler. Runs every 15 minutes and decides, per workspace and in
   * that workspace's own timezone, whether a morning reminder is due. Overlapping
   * invocations are harmless: `app_claim_reminder` lets exactly one of them claim
   * each subscription for each date.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const config = readConfig(env);
    const log = createLogger(`cron-${event.scheduledTime}`, config.isProduction);
    ctx.waitUntil(runReminderSweep(env, config, log));
  },
};
