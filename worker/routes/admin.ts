/**
 * Super Admin surface: the roster, invitations, suspension, school settings and
 * AI limits.
 *
 * This is the only module that uses the service role for writes, because membership
 * has no RLS write policy at all (see 0006_rls.sql). Every handler therefore:
 *   1. calls requireSuperAdmin() first,
 *   2. scopes every query by the caller's OWN workspace id — never one from the
 *      request — so a Super Admin of one school cannot touch another,
 *   3. writes an audit event naming actor, action, target and outcome.
 *
 * Invitations: the brief requires the workflow to be verified against real email
 * quotas, and to have a documented owner-assisted fallback when delivery is not
 * available. Both paths exist here. `POST /api/admin/invites` always creates the
 * membership row; whether an email is sent depends on Supabase Auth being
 * configured to send one, and the response says which happened so the UI can show
 * the owner-assisted instructions instead of claiming an email is on its way.
 */

import { ApiError } from '../../shared/errors.js';
import {
  InviteTeacherSchema,
  SetMembershipStatusSchema,
  SetTeacherAiLimitSchema,
  UpdateSchoolSettingsSchema,
  CreateQuoteSchema,
  UpdateQuoteSchema,
} from '../../shared/api.js';
import { json, noContent, readJson, requireUuid, Router } from '../http.js';
import { serviceClient, userClient, viewAsClient } from '../supabase.js';
import { availableAiProviders } from '../env.js';
import { requirePrivileged, requireAdmin, requireSuperAdmin } from '../auth.js';
import { audit } from '../audit.js';
import type { AuthedContext } from '../context.js';
import type { Role } from '../../shared/constants.js';

interface MembershipRow {
  id: string;
  user_id: string | null;
  invited_email: string | null;
  /*
   * The full Role union, not `'super_admin' | 'teacher'`. A two-value type over
   * a three-value column typechecks only while every comparison happens to use
   * `!==`, and it invites the next `=== 'super_admin' ? ... : 'teacher'` --
   * which is exactly how an administrator came to be labelled "Teacher".
   */
  role: Role;
  status: 'invited' | 'active' | 'suspended';
  invited_at: string;
  activated_at: string | null;
  suspended_at: string | null;
  suspended_reason: string | null;
}

/*
 * Rate limiting is applied by the dispatcher in worker/index.ts, which routes
 * every /api/admin/ path to the `admin` bucket. Calling enforceRateLimit again
 * inside a handler consumed the same bucket twice and halved the real
 * allowance, so these handlers deliberately do not.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerAdminRoutes(router: Router<AuthedContext>): void {
  /* ---------------------------------------------------------------- roster */

  router.get('/api/admin/teachers', async (ctx) => {
    requireAdmin(ctx.principal);
    // Read with the caller's token: the `memberships_select_admin` policy already
    // scopes this correctly, so the service role is not needed for a read.
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select<MembershipRow>('memberships', {
      select:
        'id,user_id,invited_email,role,status,invited_at,activated_at,suspended_at,suspended_reason,ai_daily_limit',
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      order: 'invited_at.desc',
      limit: 200,
    });

    /*
     * Names, which this roster did not carry.
     *
     * `app_claim_invitation` (0008) NULLS `invited_email` the moment an
     * invitation is accepted, and `memberships` has no name column. So every
     * ACTIVE member -- exactly the ones an administrator needs to act on --
     * came back with nothing identifying at all, and the School timetable
     * screen rendered a picker of identical "unnamed member" entries. The
     * office would have been entering a week against a person it could not
     * name, which is the one thing that screen exists to prevent.
     *
     * `profiles` is read with the SERVICE client because `profiles_select` is
     * self-only: an administrator cannot read a colleague's row with their own
     * token. This is the same pattern view-as already uses below, and it
     * returns only `display_name` -- no email, no language, nothing else.
     */
    /*
     * `raw`, because the parenthesised list is the whole expression.
     *
     * The ids are re-checked against the uuid shape even though they come
     * straight out of our own `memberships` rows, because `raw` is the one
     * filter that is interpolated rather than encoded.
     */
    const ids = rows
      .map((r) => r.user_id)
      .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id));
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const service = serviceClient(ctx.env);
      const profiles = await service.select<{ id: string; display_name: string }>('profiles', {
        select: 'id,display_name',
        filters: [['id', 'raw', `in.(${ids.join(',')})`]],
        limit: 200,
      });
      for (const profile of profiles) {
        if (profile.display_name) names.set(profile.id, profile.display_name);
      }
    }

    return json({
      teachers: rows.map((row) => ({
        ...row,
        /*
         * Null rather than a placeholder: an invited member who has not
         * accepted yet genuinely has no name, and the client already falls
         * back to `invited_email` for that case. Inventing "Unnamed" here
         * would push a display decision into the API.
         */
        display_name: row.user_id ? names.get(row.user_id) ?? null : null,
      })),
    });
  });

  /* ------------------------------------------------------------- invitation */

  router.post('/api/admin/invites', async (ctx) => {
    requireAdmin(ctx.principal);

    const input = await readJson(ctx.request, InviteTeacherSchema);

    /*
     * Inviting a TEACHER is administration. Inviting an ADMINISTRATOR is
     * appointment, and that stays with the owner -- otherwise an administrator
     * could invite a colleague as an administrator, and the distinction between
     * owner and office staff would last exactly one request.
     *
     * `super_admin` is not an invitable role at all (INVITABLE_ROLES), so there
     * is no path here that creates a second owner.
     */
    if (input.role === 'admin') requireSuperAdmin(ctx.principal);
    if (input.role === 'admin') {
    /*
     * A privileged action: it appoints, suspends, or decides what the school
     * spends. If this account has enrolled MFA, the second factor must have
     * been used in this session. If it has not, nothing changes -- see
     * `requirePrivileged`, which explains why it cannot simply demand aal2.
     */
    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));
    }
    const workspaceId = ctx.principal.membership.workspaceId;
    const db = serviceClient(ctx.env);

    const existing = await db.select<MembershipRow>('memberships', {
      select: 'id,status,invited_email,user_id',
      filters: [
        ['workspace_id', 'eq', workspaceId],
        ['invited_email', 'eq', input.email],
      ],
      limit: 1,
    });
    if (existing.length > 0) throw new ApiError('already_exists');

    const [membership] = await db.insert<MembershipRow>(
      'memberships',
      {
        workspace_id: workspaceId,
        invited_email: input.email,
        role: input.role,
        status: 'invited',
      },
      { select: 'id,invited_email,role,status,invited_at' },
    );

    // Ask Supabase Auth to send the invitation. A free project has a low built-in
    // email quota and may have no custom SMTP, so this failing is expected and is
    // NOT treated as the invitation failing — the membership row is what matters.
    let emailSent = false;
    let emailProblem: string | null = null;
    try {
      const response = await fetch(`${ctx.env.SUPABASE_URL}/auth/v1/invite`, {
        method: 'POST',
        headers: {
          apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email: input.email,
          data: { display_name: input.displayName },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      emailSent = response.ok;
      if (!response.ok) emailProblem = `auth responded ${response.status}`;
    } catch (error) {
      emailProblem = `auth unreachable (${(error as Error).name})`;
    }

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'teacher.invite',
      targetType: 'membership',
      targetId: membership?.id ?? null,
      outcome: 'ok',
      // The email address itself is NOT recorded in metadata; the membership row
      // holds it and the audit entry points at that row (security check 35).
      metadata: { role: input.role, status: emailSent ? 'email_sent' : 'email_unavailable' },
    });

    if (!emailSent) ctx.log.warn({ code: 'invite.email_unavailable', note: emailProblem ?? '' });

    return json(
      {
        invite: membership,
        emailSent,
        // Honest status, so the UI shows the owner-assisted path rather than
        // telling the admin an email is on its way when it is not.
        nextStep: emailSent
          ? 'An invitation email has been sent.'
          : 'Email delivery is not available. Share the sign-in link with the teacher yourself; see docs/TEACHER_ONBOARDING.md.',
      },
      201,
    );
  });

  router.delete('/api/admin/invites/:id', async (ctx, params) => {
    requireAdmin(ctx.principal);
    const id = requireUuid(params, 'id');
    const db = serviceClient(ctx.env);

    // Only an UNCLAIMED invitation can be revoked this way; an active teacher is
    // suspended instead, which is a different, reversible action.
    const rows = await db.select<MembershipRow>('memberships', {
      select: 'id,role,status,user_id',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    const row = rows[0];
    if (!row) throw new ApiError('not_found');
    /*
     * Revoking a pending ADMINISTRATOR invitation is appointment-adjacent: it
     * undoes something only the owner could issue. An administrator may revoke
     * a teacher's invitation, which is ordinary administration.
     */
    if (row.role !== 'teacher') requireSuperAdmin(ctx.principal);

    if (row.status !== 'invited') {
      throw new ApiError('conflict', { detail: 'only an outstanding invite can be revoked' });
    }

    await db.delete('memberships', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'teacher.invite_revoke',
      targetType: 'membership',
      targetId: id,
    });
    return json({ revoked: true });
  });

  /* ------------------------------------------------- one teacher's AI limit */

  /**
   * Give one teacher a different daily allowance.
   *
   * The OWNER only. This decides what the school spends, which is the same
   * line drawn for the provider and the school-wide ceilings — an
   * administrator may read it, because the roster shows it, but not set it.
   * The database enforces that too (`app_guard_membership_identity`), because
   * a route check alone is optional: the browser holds the public anon key and
   * can PATCH PostgREST directly.
   */
  router.patch('/api/admin/teachers/:id/ai-limit', async (ctx, params) => {
    requireSuperAdmin(ctx.principal);

    /*
     * A privileged action: it appoints, suspends, or decides what the school
     * spends. If this account has enrolled MFA, the second factor must have
     * been used in this session. If it has not, nothing changes -- see
     * `requirePrivileged`, which explains why it cannot simply demand aal2.
     */
    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));

    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, SetTeacherAiLimitSchema);
    const workspaceId = ctx.principal.membership.workspaceId;
    const db = serviceClient(ctx.env);

    const [target] = await db.select<MembershipRow>('memberships', {
      select: 'id,user_id,role,status',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', workspaceId],
      ],
      limit: 1,
    });
    if (!target) throw new ApiError('not_found');

    const [row] = await db.update('memberships', { ai_daily_limit: input.dailyLimit }, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', workspaceId],
      ],
      select: 'id,ai_daily_limit',
    });

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'school.ai_limits_update',
      targetType: 'membership',
      targetId: id,
      // The number itself, so the owner's log says what was granted.
      metadata: { count: input.dailyLimit ?? -1 },
    });

    return json({ membership: row });
  });

  /* ------------------------------------------------------------- view as */

  /**
   * What one teacher's own screens would show, read-only.
   *
   * The owner asked for an icon beside each account that opens it. They were
   * offered full login and chose read-only after seeing the trade: in a
   * full-login session a teacher's lesson history would record the TEACHER as
   * having made the edit, so on the day there is a disagreement about a pupil's
   * mark the data could not answer the question.
   *
   * So this returns data and nothing else. There is no session, no token, and
   * no write path -- `viewAsClient` throws on insert, update, delete and rpc,
   * so a view-as session cannot edit a lesson, spend the teacher's AI quota, or
   * record a result in their name.
   *
   * Every call is audited. An administrator reading a colleague's work is a
   * legitimate thing that should nonetheless leave a trace, because the person
   * being read cannot see it happening.
   */
  router.get('/api/admin/view-as/:id', async (ctx, params) => {
    /*
     * SUPER ADMIN only, not `requireAdmin`.
     *
     * This route returns a teacher's lesson titles, statuses and dates, while
     * `ROLE_DESCRIPTIONS.admin` has always told administrators they "cannot
     * ... see a teacher's lessons". Those two could not both be true, and the
     * school owner has decided which one is: the office runs the timetable,
     * invitations, settings and the audit log; reading a teacher's work is the
     * owner's. 0028 draws the same line in the database.
     */
    requireSuperAdmin(ctx.principal);

    const targetUserId = requireUuid(params, 'id');
    const workspaceId = ctx.principal.membership.workspaceId;
    const service = serviceClient(ctx.env);

    /*
     * The target must be an ACTIVE member of this workspace. Checked against
     * memberships rather than trusted from the path, so a uuid from anywhere
     * cannot be used to read a stranger's rows.
     */
    const [membership] = await service.select<MembershipRow & { invited_email: string | null }>(
      'memberships',
      {
        select: 'id,user_id,role,status,invited_email',
        filters: [
          ['workspace_id', 'eq', workspaceId],
          ['user_id', 'eq', targetUserId],
        ],
        limit: 1,
      },
    );
    if (!membership || membership.status !== 'active') throw new ApiError('not_found');

    /*
     * An administrator may view a TEACHER. Viewing the owner, or another
     * administrator, is the owner's own business -- the same line drawn for
     * suspension, for the same reason: a colleague of equal rank should not be
     * able to read your work without your knowing.
     */
    if (membership.role !== 'teacher') requireSuperAdmin(ctx.principal);

    // Reading your own account through this route is pointless and would make
    // the audit trail misleading.
    if (targetUserId === ctx.principal.user.userId) {
      throw new ApiError('invalid_request', { detail: 'that is your own account' });
    }

    const db = viewAsClient(targetUserId, ctx.env);
    const ws: [string, string, string] = ['workspace_id', 'eq', workspaceId];

    const [profile] = await service.select<{ display_name: string }>('profiles', {
      select: 'display_name',
      filters: [['id', 'eq', targetUserId]],
      limit: 1,
    });

    /*
     * THE TRASH FILTERS BELOW ARE LOAD-BEARING. DO NOT REMOVE THEM AS
     * REDUNDANT -- THEY ARE NOT.
     *
     * Migration 0030 hides a trashed row by adding `deleted_at is null` to the
     * SELECT policies, which is why no other reader in the Worker needed
     * touching. That argument does not reach this block. `viewAsClient` is
     * built on `serviceClient`, and the service role BYPASSES ROW-LEVEL
     * SECURITY ENTIRELY: not "has a wider policy" -- the policies are not
     * consulted at all. So `lessons_select_own`, `lessons_select_super_admin`
     * and `syllabus_topics_select_own` do nothing here, and without the two
     * filters below a lesson the teacher threw away last week would appear in
     * this payload, on an administrator's screen, under the heading of the
     * teacher's current work. 0030's own header says these two reads are
     * filtered by hand because nothing in the database can do it for them.
     *
     * `lessons` and `syllabus_topics` are the only tables read here that have
     * a `deleted_at`. `quizzes` and `resources` do too, but this endpoint does
     * not read them; `schedule_slots`, `tasks` and `quiz_results` have no
     * trash. Anything added to this list later must be checked against the
     * four trashable tables in 0030 by hand -- there is no policy to fall back
     * on, and that is the whole hazard of reading through the service role.
     *
     * `['deleted_at', 'is', null]` follows the IS NULL precedent in
     * worker/routes/work.ts; `encodeFilterValue` turns the null into the
     * literal `is.null` that PostgREST expects.
     */
    const live: [string, string, null] = ['deleted_at', 'is', null];

    const [lessons, slots, topics, tasks, results] = await Promise.all([
      db.select<Record<string, unknown>>('lessons', {
        select: 'id,title,status,period_date,subject_id,class_id,updated_at',
        filters: [ws, live],
        order: 'updated_at.desc',
        limit: 25,
      }),
      db.select<Record<string, unknown>>('schedule_slots', {
        select: 'id,weekday,start_time,end_time,subject_id,class_id,period_label,room',
        filters: [ws],
        order: 'weekday.asc,start_time.asc',
        limit: 60,
      }),
      db.select<Record<string, unknown>>('syllabus_topics', {
        select: 'id,title,unit,status,subject_id,class_id,sequence',
        // Load-bearing; see the note above the Promise.all.
        filters: [ws, live],
        order: 'sequence.asc',
        limit: 100,
      }),
      db.select<Record<string, unknown>>('tasks', {
        // `completed boolean`, NOT `status`. Naming a column that does not
        // exist makes PostgREST return 42703, which surfaces as a 500 and took
        // the whole endpoint down -- see the comment on quiz_results below.
        select: 'id,title,due_date,completed',
        filters: [ws],
        order: 'due_date.asc',
        limit: 25,
      }),
      db.select<Record<string, unknown>>('quiz_results', {
        /*
         * `taken_on`, NOT `recorded_on`.
         *
         * These two wrong column names shipped and broke view-as completely:
         * every call 500'd, so an administrator only ever saw "Could not open
         * that account". My own live checks passed because they exercised the
         * REFUSAL paths -- own account, unknown uuid, non-uuid -- and never the
         * success path, since the workspace has only one member. Verifying that
         * something is correctly refused is not verifying that it works.
         */
        select: 'id,quiz_id,class_id,present_count,average_percent,taken_on',
        filters: [ws],
        order: 'taken_on.desc',
        limit: 25,
      }),
    ]);

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'teacher.view_as',
      targetType: 'membership',
      targetId: membership.id,
      metadata: { readOnly: true },
    });

    return json({
      teacher: {
        userId: targetUserId,
        displayName: profile?.display_name ?? '',
        email: membership.invited_email,
        role: membership.role,
      },
      readOnly: true,
      lessons,
      slots,
      topics,
      tasks,
      results,
    });
  });

  /* -------------------------------------------------------- impersonation */

  /**
   * A real, working session as the teacher — the option view-as's own
   * comment says the owner was offered once and declined, for a real reason:
   * everything done in it is recorded as the TEACHER's own action, not the
   * administrator's. Requested explicitly and knowingly; built as safely as
   * that choice allows, not as a smaller version of it.
   *
   * MECHANISM. There is no "log in as" primitive in Supabase Auth. This asks
   * GoTrue's admin API for a magic-link token the same way a sign-in email
   * would carry one (`/auth/v1/admin/generate_link`), but returns the token
   * to the caller directly instead of emailing it — the teacher is not
   * notified and no inbox is involved. The browser then redeems it with
   * `supabase.auth.verifyOtp`, which is a real, ordinary sign-in: the
   * resulting session can do anything the teacher's own password could,
   * because it is not pretending to be one, it is one.
   *
   * SAFEGUARDS THAT SURVIVE THAT TRADE-OFF:
   *   - Super Admin only, never `requireAdmin` — the same line view-as draws,
   *     for the same reason.
   *   - `requirePrivileged`: the single most powerful action in this product,
   *     so it is gated at least as strictly as appointing an administrator.
   *   - Only a `teacher` may be targeted. Impersonating a colleague of equal
   *     or higher rank has no legitimate use here and is refused outright.
   *   - Suspended is refused like every other path into a suspended account.
   *   - Audited on START. It cannot also audit STOP or anything done inside
   *     the session with the administrator named as actor, because by design
   *     those requests arrive carrying the TEACHER's own token — there is no
   *     principal left here that says "an administrator is behind this". The
   *     start event is the one honest trace this feature can leave; treat an
   *     impersonation window as a period the usual per-action trail cannot be
   *     trusted for.
   */
  router.post('/api/admin/teachers/:id/impersonate', async (ctx, params) => {
    requireSuperAdmin(ctx.principal);

    const targetUserId = requireUuid(params, 'id');
    const workspaceId = ctx.principal.membership.workspaceId;
    if (targetUserId === ctx.principal.user.userId) {
      throw new ApiError('invalid_request', { detail: 'that is your own account' });
    }
    const service = serviceClient(ctx.env);

    const [membership] = await service.select<MembershipRow>('memberships', {
      select: 'id,user_id,role,status',
      filters: [
        ['workspace_id', 'eq', workspaceId],
        ['user_id', 'eq', targetUserId],
      ],
      limit: 1,
    });
    if (!membership || membership.status !== 'active') throw new ApiError('not_found');
    if (membership.role !== 'teacher') throw new ApiError('forbidden');

    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));

    // Same reasoning and the same source as the reset-password route above:
    // memberships holds no email once claimed, so it comes from auth.users,
    // which only the service role may read.
    let email: string | null = null;
    try {
      const lookup = await fetch(`${ctx.env.SUPABASE_URL}/auth/v1/admin/users/${targetUserId}`, {
        headers: {
          apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
          authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (lookup.ok) email = (await lookup.json<{ email?: string }>()).email ?? null;
    } catch {
      email = null;
    }
    if (!email) throw new ApiError('internal_error', { detail: 'could not resolve teacher email' });

    const response = await fetch(`${ctx.env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
      method: 'POST',
      headers: {
        apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
        authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'magiclink', email }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new ApiError('upstream_unavailable', { detail: 'could not start that session' });
    }
    const body = await response.json<{ hashed_token?: string }>();
    if (!body.hashed_token) {
      throw new ApiError('upstream_unavailable', { detail: 'could not start that session' });
    }

    const [profile] = await service.select<{ display_name: string }>('profiles', {
      select: 'display_name',
      filters: [['id', 'eq', targetUserId]],
      limit: 1,
    });

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'teacher.impersonate_start',
      targetType: 'membership',
      targetId: membership.id,
    });

    return json({
      tokenHash: body.hashed_token,
      email,
      teacher: { userId: targetUserId, displayName: profile?.display_name ?? '' },
    });
  });

  /* ------------------------------------------------- suspend / reactivate */

  router.patch('/api/admin/teachers/:id/status', async (ctx, params) => {
    requireAdmin(ctx.principal);

    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, SetMembershipStatusSchema);
    const workspaceId = ctx.principal.membership.workspaceId;
    const db = serviceClient(ctx.env);

    const [target] = await db.select<MembershipRow>('memberships', {
      select: 'id,user_id,role,status',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', workspaceId],
      ],
      limit: 1,
    });
    if (!target) throw new ApiError('not_found');

    // An admin must not lock themselves out, which on a single-admin workspace
    // would leave nobody able to manage the school.
    if (target.user_id === ctx.principal.user.userId && input.status !== 'active') {
      throw new ApiError('forbidden', { detail: 'cannot suspend your own account' });
    }

    /*
     * An administrator may suspend TEACHERS. Suspending the owner, or another
     * administrator, is the owner's decision.
     *
     * Without this, the role separation is decorative: a newly invited
     * administrator could suspend the owner on their first afternoon and take
     * the school with them. `requireAdmin` above admits the request; this is
     * what makes the role a rung rather than a synonym.
     */
    if (target.role !== 'teacher') requireSuperAdmin(ctx.principal);
    /*
     * A privileged action: it appoints, suspends, or decides what the school
     * spends. If this account has enrolled MFA, the second factor must have
     * been used in this session. If it has not, nothing changes -- see
     * `requirePrivileged`, which explains why it cannot simply demand aal2.
     */
    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));
    if (target.role === 'super_admin' && input.status === 'suspended') {
      const admins = await db.select<{ id: string }>('memberships', {
        select: 'id',
        filters: [
          ['workspace_id', 'eq', workspaceId],
          ['role', 'eq', 'super_admin'],
          ['status', 'eq', 'active'],
        ],
        limit: 5,
      });
      if (admins.length <= 1) {
        throw new ApiError('forbidden', { detail: 'the last super admin cannot be suspended' });
      }
    }

    const patch: Record<string, unknown> = { status: input.status };
    if (input.status === 'suspended') {
      patch.suspended_at = new Date().toISOString();
      patch.suspended_reason = input.reason || null;
    } else {
      patch.suspended_at = null;
      patch.suspended_reason = null;
      if (input.status === 'active') patch.activated_at = new Date().toISOString();
    }

    const [updated] = await db.update<MembershipRow>('memberships', patch, {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', workspaceId],
      ],
      select: 'id,user_id,role,status,suspended_at',
    });

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: input.status === 'suspended' ? 'teacher.suspend' : 'teacher.reactivate',
      targetType: 'membership',
      targetId: id,
      metadata: { from: target.status, to: input.status, reason: input.reason },
    });

    // The effect is immediate: RLS re-evaluates membership on the suspended user's
    // very next request, so no session invalidation step is required.
    return json({ teacher: updated });
  });

  /**
   * Sends a password-reset email to a teacher who is locked out entirely --
   * forgotten password, no active session on any device, nobody to ask but
   * the office.
   *
   * WHY THE OFFICE AND NOT ONLY THE TEACHER. Settings already lets a signed-in
   * teacher email themselves a reset link (`sendPasswordResetEmail`). This is
   * the other half: the teacher who is NOT signed in anywhere has no Settings
   * screen to open. Without this the only paths are "ask the owner to edit
   * Supabase directly" or "the teacher cannot sign in until they happen to
   * remember", neither of which this office exists to require.
   *
   * `requireAdmin`, not `requireSuperAdmin`: resetting a teacher's password is
   * the same shape of help-desk action as inviting one, not an appointment.
   * An administrator may not do this to another administrator or to the
   * owner, for the same reason they may not suspend one -- see the role check
   * on the status route above, which this mirrors.
   */
  router.post('/api/admin/teachers/:id/reset-password', async (ctx, params) => {
    requireAdmin(ctx.principal);

    const id = requireUuid(params, 'id');
    const workspaceId = ctx.principal.membership.workspaceId;
    const db = serviceClient(ctx.env);

    const [target] = await db.select<MembershipRow>('memberships', {
      select: 'id,user_id,role,status',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', workspaceId],
      ],
      limit: 1,
    });
    if (!target) throw new ApiError('not_found');
    if (!target.user_id) {
      // Invited but never confirmed: the office revokes and invites again.
      throw new ApiError('invalid_request', { detail: 'invitation not yet accepted' });
    }
    if (target.role !== 'teacher') requireSuperAdmin(ctx.principal);

    /*
     * A privileged action, same reasoning as suspension: it reaches into
     * somebody else's account.
     */
    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));

    /*
     * `memberships` holds no email once an invitation is accepted
     * (`app_claim_invitation`, migration 0008, nulls `invited_email` on
     * acceptance) -- deliberately, so a roster leak cannot hand out staff
     * addresses. The address has to come from auth.users, which only the
     * service role may read, via GoTrue's admin endpoint.
     */
    let email: string | null = null;
    try {
      const lookup = await fetch(
        `${ctx.env.SUPABASE_URL}/auth/v1/admin/users/${target.user_id}`,
        {
          headers: {
            apikey: ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
            authorization: `Bearer ${ctx.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
          },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (lookup.ok) {
        const body = await lookup.json<{ email?: string }>();
        email = body.email ?? null;
      }
    } catch {
      email = null;
    }
    if (!email) throw new ApiError('internal_error', { detail: 'could not resolve teacher email' });

    // Same honesty as the invite route: a free project's email quota or a
    // missing SMTP config is expected, and is reported rather than hidden.
    let emailSent = false;
    let emailProblem: string | null = null;
    try {
      const response = await fetch(`${ctx.env.SUPABASE_URL}/auth/v1/recover`, {
        method: 'POST',
        headers: {
          apikey: ctx.env.SUPABASE_ANON_KEY ?? '',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email }),
        signal: AbortSignal.timeout(10_000),
      });
      emailSent = response.ok;
      if (!response.ok) emailProblem = `auth responded ${response.status}`;
    } catch (error) {
      emailProblem = `auth unreachable (${(error as Error).name})`;
    }

    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'teacher.reset_password',
      targetType: 'membership',
      targetId: id,
      outcome: emailSent ? 'ok' : 'failed',
      // The email address is not recorded, as in the invite route — the
      // audit entry points at the membership row, which holds the account.
      metadata: {},
    });

    if (!emailSent) ctx.log.warn({ code: 'admin.reset_password.email_unavailable', note: emailProblem ?? '' });

    return json({
      emailSent,
      nextStep: emailSent
        ? 'A reset link has been sent to their email address.'
        : 'Email delivery is not available right now. Try again shortly, or ask the teacher to use "Email me a reset link" in their own Settings once they can sign in.',
    });
  });

  /* ------------------------------------------------------- school settings */

  router.get('/api/admin/settings', async (ctx) => {
    requireAdmin(ctx.principal);
    const db = userClient(ctx.principal, ctx.env);
    const [row] = await db.select('workspaces', {
      select:
        'id,name,timezone,teaching_days,default_language,ai_per_teacher_per_day,ai_per_workspace_per_day,ai_provider,ai_model,ai_reasoning_effort,ai_fallback_provider,latitude,longitude,location_label',
      filters: [['id', 'eq', ctx.principal.membership.workspaceId]],
      limit: 1,
    });
    if (!row) throw new ApiError('not_found');
    /*
     * `availableProviders` is what the deployment can actually serve, so the
     * admin screen can grey out a choice instead of offering one that fails on
     * first use. Names only -- never a key, and never whether a key "looks"
     * valid, because that would turn this endpoint into an oracle.
     */
    return json({ settings: row, availableProviders: availableAiProviders(ctx.env) });
  });

  router.patch('/api/admin/settings', async (ctx) => {
    requireAdmin(ctx.principal);

    const input = await readJson(ctx.request, UpdateSchoolSettingsSchema);
    const workspaceId = ctx.principal.membership.workspaceId;

    /*
     * An administrator may edit the school's settings, but not the ones that
     * decide what it SPENDS. The AI provider and its ceilings are the owner's:
     * a free-tier provider and a daily limit are the whole of this product's
     * cost control, and an administrator raising them -- or switching to a
     * provider the owner has not agreed to pay for -- is a financial decision,
     * not an administrative one.
     */
    const spendFields =
      input.aiProvider !== undefined ||
      input.aiModel !== undefined ||
      input.aiReasoningEffort !== undefined ||
      input.aiFallbackProvider !== undefined ||
      input.aiPerTeacherPerDay !== undefined ||
      input.aiPerWorkspacePerDay !== undefined;
    if (spendFields) requireSuperAdmin(ctx.principal);
    if (spendFields) {
    /*
     * A privileged action: it appoints, suspends, or decides what the school
     * spends. If this account has enrolled MFA, the second factor must have
     * been used in this session. If it has not, nothing changes -- see
     * `requirePrivileged`, which explains why it cannot simply demand aal2.
     */
    await requirePrivileged(ctx.principal, userClient(ctx.principal, ctx.env));
    }
    const db = userClient(ctx.principal, ctx.env);

    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.timezone !== undefined) {
      // An invalid zone would make every date calculation wrong, so it is proven
      // to work before being stored rather than trusted from a text field.
      try {
        new Intl.DateTimeFormat('en', { timeZone: input.timezone });
      } catch {
        throw new ApiError('validation_failed', {
          fields: { timezone: 'Not a recognised timezone name.' },
        });
      }
      patch.timezone = input.timezone;
    }
    if (input.teachingDays !== undefined) patch.teaching_days = input.teachingDays;
    if (input.latitude !== undefined) patch.latitude = input.latitude;
    if (input.longitude !== undefined) patch.longitude = input.longitude;
    if (input.locationLabel !== undefined) patch.location_label = input.locationLabel;
    if (input.defaultLanguage !== undefined) patch.default_language = input.defaultLanguage;
    if (input.aiPerTeacherPerDay !== undefined) patch.ai_per_teacher_per_day = input.aiPerTeacherPerDay;
    if (input.aiPerWorkspacePerDay !== undefined) {
      patch.ai_per_workspace_per_day = input.aiPerWorkspacePerDay;
    }
    if (input.aiProvider !== undefined) {
      /*
       * Refused here rather than at generation time. Storing a provider whose
       * key is absent would turn the assistant off for the whole school the
       * next time a teacher pressed the button, with the cause sitting in a
       * settings row nobody is looking at. Failing the save puts the message in
       * front of the person who can fix it, while they are looking at it.
       *
       * `.strict()` and `z.enum(AI_PROVIDERS)` already rejected anything that
       * is not an implemented adapter; this is the second half -- implemented
       * AND configured.
       */
      if (!availableAiProviders(ctx.env).includes(input.aiProvider)) {
        throw new ApiError('validation_failed', {
          fields: {
            aiProvider:
              'No API key is configured for that provider on this deployment. ' +
              'Set it as a Worker secret first.',
          },
        });
      }
      patch.ai_provider = input.aiProvider;
    }
    // null clears the pin and returns to the Worker default for the provider.
    if (input.aiModel !== undefined) patch.ai_model = input.aiModel;
    if (input.aiReasoningEffort !== undefined) {
      patch.ai_reasoning_effort = input.aiReasoningEffort;
    }
    if (input.aiFallbackProvider !== undefined) {
      if (input.aiFallbackProvider !== null) {
        if (!availableAiProviders(ctx.env).includes(input.aiFallbackProvider)) {
          throw new ApiError('validation_failed', {
            fields: {
              aiFallbackProvider:
                'No API key is configured for that provider on this deployment. ' +
                'Set it as a Worker secret first.',
            },
          });
        }
        /*
         * A fallback identical to the primary is refused rather than silently
         * ignored. Saving it would read as working failover on a settings page
         * while doing nothing at all — and the school would only find out on
         * the day the provider went down.
         */
        /*
         * The primary may be changing in this same request, so the one being
         * saved takes precedence over the one already stored. Comparing only
         * against the stored value would let a single save set both providers
         * to the same thing.
         */
        let primary: string | undefined = patch.ai_provider as string | undefined;
        if (primary === undefined) {
          const [current] = await db.select<{ ai_provider: string }>('workspaces', {
            select: 'ai_provider',
            filters: [['id', 'eq', workspaceId]],
            limit: 1,
          });
          primary = current?.ai_provider;
        }
        if (primary && input.aiFallbackProvider === primary) {
          throw new ApiError('validation_failed', {
            fields: {
              aiFallbackProvider:
                'The fallback must be a different provider from the main one.',
            },
          });
        }
      }
      patch.ai_fallback_provider = input.aiFallbackProvider;
    }
    if (Object.keys(patch).length === 0) throw new ApiError('invalid_request');

    const [row] = await db.update('workspaces', patch, {
      filters: [['id', 'eq', workspaceId]],
      select:
        'id,name,timezone,teaching_days,default_language,ai_per_teacher_per_day,ai_per_workspace_per_day,ai_provider,ai_model,ai_reasoning_effort,ai_fallback_provider,latitude,longitude,location_label',
    });

    const aiChanged =
      input.aiPerTeacherPerDay !== undefined ||
      input.aiPerWorkspacePerDay !== undefined ||
      input.aiProvider !== undefined ||
      input.aiModel !== undefined ||
      input.aiReasoningEffort !== undefined;
    await audit(ctx.env, ctx.log, {
      workspaceId,
      actorId: ctx.principal.user.userId,
      action: aiChanged ? 'school.ai_limits_update' : 'school.settings_update',
      targetType: 'workspace',
      targetId: workspaceId,
      metadata: { field: Object.keys(patch).join(','), count: Object.keys(patch).length },
    });

    return json({ settings: row });
  });

  /* ------------------------------------------------------------ audit log */

  router.get('/api/admin/audit', async (ctx) => {
    requireAdmin(ctx.principal);
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('audit_events', {
      select: 'id,actor_id,action,target_type,target_id,outcome,metadata,created_at',
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      order: 'created_at.desc',
      limit: 200,
    });
    return json({ events: rows });
  });

  /* --------------------------------------------------------- usage summary */

  router.get('/api/admin/usage', async (ctx) => {
    requireAdmin(ctx.principal);
    const db = userClient(ctx.principal, ctx.env);
    // Aggregate AI usage for the last 30 days. Per-teacher counts, no content.
    const rows = await db.select<{ user_id: string; used_on: string; status: string }>('ai_usage', {
      select: 'user_id,used_on,status',
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      order: 'used_on.desc',
      limit: 2000,
    });

    const byDay = new Map<string, number>();
    const byTeacher = new Map<string, number>();
    for (const row of rows) {
      byDay.set(row.used_on, (byDay.get(row.used_on) ?? 0) + 1);
      byTeacher.set(row.user_id, (byTeacher.get(row.user_id) ?? 0) + 1);
    }

    return json({
      totalCalls: rows.length,
      byDay: [...byDay.entries()].map(([date, count]) => ({ date, count })),
      byTeacher: [...byTeacher.entries()].map(([userId, count]) => ({ userId, count })),
    });
  });

  /* ---------------------------------------------------------------- quotes */
  //
  // `GET /api/quotes` (worker/routes/core.ts) is Today's own read: active
  // quotes only, the three display fields only, open to any active member.
  // These are the owner's write surface, so they return every quote
  // (including a retired one, so it can be reactivated rather than retyped)
  // and are gated the same way the database already gates a write to this
  // table: `quotes_admin_write` (0006) checks `app_is_super_admin`, not
  // `app_is_admin` -- 0017 deliberately left this policy alone, reasoning
  // that widening it would be surface no route yet exercised. These routes
  // are that route, so they are `requireSuperAdmin`, matching the policy
  // exactly rather than letting an ordinary administrator hit a route that
  // compiles and then fails at the database with no clear reason why.

  router.get('/api/admin/quotes', async (ctx) => {
    requireSuperAdmin(ctx.principal);
    const db = userClient(ctx.principal, ctx.env);
    const rows = await db.select('quotes', {
      select: 'id,text_en,text_te,attribution,active,created_at',
      filters: [['workspace_id', 'eq', ctx.principal.membership.workspaceId]],
      order: 'created_at.desc',
      limit: 200,
    });
    return json({ quotes: rows });
  });

  router.post('/api/admin/quotes', async (ctx) => {
    requireSuperAdmin(ctx.principal);
    const input = await readJson(ctx.request, CreateQuoteSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.insert(
      'quotes',
      {
        workspace_id: ctx.principal.membership.workspaceId,
        text_en: input.textEn,
        text_te: input.textTe,
        attribution: input.attribution,
        active: input.active,
      },
      { select: 'id,text_en,text_te,attribution,active,created_at' },
    );

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.quote_update',
      targetType: 'quote',
      targetId: (row as { id?: string } | undefined)?.id ?? null,
    });
    return json({ quote: row }, 201);
  });

  router.patch('/api/admin/quotes/:id', async (ctx, params) => {
    requireSuperAdmin(ctx.principal);
    const id = requireUuid(params, 'id');
    const input = await readJson(ctx.request, UpdateQuoteSchema);
    const db = userClient(ctx.principal, ctx.env);

    const [row] = await db.update(
      'quotes',
      {
        text_en: input.textEn,
        text_te: input.textTe,
        attribution: input.attribution,
        active: input.active,
      },
      {
        filters: [
          ['id', 'eq', id],
          ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
        ],
        select: 'id,text_en,text_te,attribution,active,created_at',
      },
    );
    if (!row) throw new ApiError('not_found');

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.quote_update',
      targetType: 'quote',
      targetId: id,
    });
    return json({ quote: row });
  });

  router.delete('/api/admin/quotes/:id', async (ctx, params) => {
    requireSuperAdmin(ctx.principal);
    const id = requireUuid(params, 'id');
    const db = userClient(ctx.principal, ctx.env);

    const [existing] = await db.select<{ id: string }>('quotes', {
      select: 'id',
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
      limit: 1,
    });
    if (!existing) throw new ApiError('not_found');

    await db.delete('quotes', {
      filters: [
        ['id', 'eq', id],
        ['workspace_id', 'eq', ctx.principal.membership.workspaceId],
      ],
    });

    await audit(ctx.env, ctx.log, {
      workspaceId: ctx.principal.membership.workspaceId,
      actorId: ctx.principal.user.userId,
      action: 'catalog.quote_update',
      targetType: 'quote',
      targetId: id,
      metadata: { status: 'deleted' },
    });
    return noContent();
  });
}
