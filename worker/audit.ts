/**
 * The administrative audit trail.
 *
 * The brief requires actor, action, target and timestamp for invites, suspension,
 * reactivation, school settings, shared-content administration and AI limit
 * changes, with "secrets and private content out of logs" (security check 42).
 *
 * Two properties are enforced here rather than left to call sites:
 *   - Writes go through the service role. No user token can insert into
 *     `audit_events`, so an actor cannot forge or suppress their own entry.
 *   - `metadata` is filtered through an allowlist of small, non-sensitive keys.
 *     A caller that passes a lesson body or an email gets it dropped, not stored.
 */

import type { Env } from './env.js';
import type { Logger } from './log.js';
import { serviceClient } from './supabase.js';

export type AuditAction =
  | 'teacher.invite'
  | 'teacher.invite_revoke'
  | 'teacher.suspend'
  | 'teacher.reactivate'
  | 'teacher.role_change'
  | 'teacher.reset_password'
  /**
   * An administrator read a teacher's own screens, read-only.
   *
   * Recorded because the person being read cannot see it happening. This is the
   * one deliberate exception to teacher isolation, so it leaves a trace by
   * construction rather than by anyone remembering to add one.
   */
  | 'teacher.view_as'
  | 'teacher.impersonate_start'
  | 'school.settings_update'
  | 'school.ai_limits_update'
  | 'catalog.subject_create'
  | 'catalog.subject_update'
  | 'catalog.subject_archive'
  | 'catalog.term_update'
  | 'catalog.term_delete'
  | 'catalog.calendar_update'
  | 'catalog.quote_update'
  | 'resource.share'
  | 'resource.unshare'
  | 'admin.bootstrap'
  | 'system.reminder_sweep';

/** Keys permitted in `metadata`. Anything else is discarded. */
const ALLOWED_METADATA_KEYS = new Set([
  'from',
  'to',
  'status',
  'role',
  'field',
  'count',
  'reason',
  'kind',
  'code',
  'sent',
  'skipped',
  'failed',
  'readOnly',
]);

function sanitise(metadata: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) continue;
    // Only primitives, and strings are capped: an audit entry is a fact, not a blob.
    if (typeof value === 'string') out[key] = value.slice(0, 200);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

export interface AuditEntry {
  readonly workspaceId: string;
  readonly actorId: string | null;
  readonly action: AuditAction;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly outcome?: 'ok' | 'denied' | 'failed';
  readonly metadata?: Record<string, unknown>;
}

/**
 * Writes an audit event. Never throws: a failure to audit must not roll back or
 * mask the administrative action the user asked for, but it is logged loudly so the
 * gap is visible in the Worker's own logs.
 */
export async function audit(env: Env, log: Logger, entry: AuditEntry): Promise<void> {
  try {
    const db = serviceClient(env);
    await db.insert('audit_events', {
      workspace_id: entry.workspaceId,
      actor_id: entry.actorId,
      action: entry.action,
      target_type: entry.targetType,
      target_id: entry.targetId ?? null,
      outcome: entry.outcome ?? 'ok',
      metadata: sanitise(entry.metadata ?? {}),
    });
  } catch (error) {
    log.exception({ code: entry.action, note: 'audit write failed' }, error);
  }
}
