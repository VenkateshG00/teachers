/**
 * The Super Admin area: the teacher roster, invitations, suspension, school
 * settings, AI limits and the audit log.
 *
 * Hiding this screen from a teacher is a convenience, not a control — every
 * endpoint it calls checks the role on the server (security check 09).
 *
 * The invitation flow reports honestly whether an email was actually sent. On a
 * free Supabase project the built-in email quota is small and may be exhausted or
 * unconfigured, so the screen shows the owner-assisted path instead of claiming a
 * message is on its way.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { OFFICE_PREFIX } from '../lib/door.js';
import { SetTeacherAiLimitSchema } from '../../shared/api.js';
import { LocationPicker } from '../components/LocationPicker.js';
import { Link } from '../lib/router.js';
import { HolidayDialog } from '../components/HolidayDialog.js';
import {
  Badge, Button, Callout, Card, Dialog, Form, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import {
  AI_PROVIDER_LABELS,
  AI_PROVIDERS,
  AI_REASONING_EFFORTS,
  INVITABLE_ROLES,
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  LANGUAGES,
  LANGUAGE_LABELS,
  WEEKDAYS,
  WEEKDAY_LABELS,
} from '../../shared/constants.js';
import type {
  AiProviderName,
  AiReasoningEffort,
  InvitableRole,
  Language,
  Role,
} from '../../shared/constants.js';

interface Teacher {
  id: string;
  user_id: string | null;
  invited_email: string | null;
  display_name: string | null;
  role: Role;
  status: 'invited' | 'active' | 'suspended';
  invited_at: string;
  suspended_reason: string | null;
  /** Null means this teacher follows the school's daily limit. */
  ai_daily_limit: number | null;
}

const STAFF_STATUS = {
  active: { label: 'Active', tone: 'success' },
  invited: { label: 'Invited', tone: 'warning' },
  suspended: { label: 'Suspended', tone: 'danger' },
} as const;

const ADMIN_SECTIONS = [
  { key: 'teachers', label: 'Teachers' },
  { key: 'settings', label: 'School settings' },
  { key: 'terms', label: 'Terms' },
  { key: 'usage', label: 'AI usage' },
  { key: 'audit', label: 'Audit log' },
] as const;

function staffName(teacher: Teacher): string {
  return teacher.display_name?.trim() || teacher.invited_email || 'Name unavailable';
}

/** As the server returns it: snake_case, straight from the workspaces row. */
interface Settings {
  id: string;
  name: string;
  timezone: string;
  teaching_days: string[];
  default_language: Language;
  ai_per_teacher_per_day: number | null;
  ai_per_workspace_per_day: number | null;
  ai_provider: AiProviderName;
  ai_model: string | null;
  ai_reasoning_effort: AiReasoningEffort | null;
  ai_fallback_provider: AiProviderName | null;
  latitude: number | null;
  longitude: number | null;
  location_label: string;
}

/**
 * As the server ACCEPTS it: camelCase, mirroring `UpdateSchoolSettingsSchema`.
 *
 * This type exists because its absence was a real bug. The panel used to send
 * `Partial<Settings>` -- the snake_case read shape -- and the request schema is
 * `.strict()`, so every save was rejected with "Unrecognized keys" and both
 * Save buttons silently did nothing. The read shape and the write shape are
 * different shapes; naming them separately is what stops them being confused
 * again.
 */
interface SettingsPatch {
  name?: string;
  timezone?: string;
  teachingDays?: string[];
  defaultLanguage?: Language;
  aiPerTeacherPerDay?: number | null;
  aiPerWorkspacePerDay?: number | null;
  aiProvider?: AiProviderName;
  aiModel?: string | null;
  aiReasoningEffort?: AiReasoningEffort | null;
  aiFallbackProvider?: AiProviderName | null;
  latitude?: number | null;
  longitude?: number | null;
  locationLabel?: string;
}

/** What `GET /api/admin/view-as/:id` returns. Read-only by construction. */
interface ViewAsResponse {
  teacher: { userId: string; displayName: string; email: string | null; role: Role };
  readOnly: boolean;
  lessons: { id: string; title: string; status: string; period_date: string | null }[];
  slots: { id: string; weekday: string; start_time: string; period_label: string }[];
  topics: { id: string; title: string; unit: string; status: string }[];
  tasks: { id: string; title: string; due_date: string | null; completed: boolean }[];
  results: { id: string; present_count: number; average_percent: number | null; taken_on: string }[];
}

interface AuditEvent {
  id: number;
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  outcome: string;
  created_at: string;
}

export function AdminScreen(): ReactNode {
  const [tab, setTab] = useState<(typeof ADMIN_SECTIONS)[number]['key']>('teachers');

  return (
    <div className="stack office-overview">
      <header className="office-heading">
        <h1>Teachers and school settings</h1>
        <nav className="office-shortcuts" aria-label="School shortcuts">
          <Link to={`${OFFICE_PREFIX}/timetable`}>
            <span className="office-shortcut-icon" aria-hidden="true">▦</span>
            <span>School timetable</span>
          </Link>
          <Link to={`${OFFICE_PREFIX}/substitute`}>
            <span className="office-shortcut-icon" aria-hidden="true">⇄</span>
            <span>Arrange cover</span>
          </Link>
        </nav>
      </header>

      <div className="row-wrap office-sections" role="group" aria-label="Administration sections">
        {ADMIN_SECTIONS.map(({ key, label }) => (
          <Button
            key={key}
            size="sm"
            variant="ghost"
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
          >
            {label}
          </Button>
        ))}
      </div>

      {tab === 'teachers' ? <TeachersPanel /> : null}
      {tab === 'settings' ? <SettingsPanel /> : null}
      {tab === 'terms' ? (
        <>
          <TermsPanel />
          {/* Holidays belong with the school year: both are dates that decide
              whether a day has periods. */}
          <SchoolCalendarPanel />
          {/* Owner-only (see the panel's own doc comment); renders nothing
              for an Administrator. */}
          <QuotesPanel />
        </>
      ) : null}
      {tab === 'usage' ? <UsagePanel /> : null}
      {tab === 'audit' ? <AuditPanel /> : null}
    </div>
  );
}

function TeachersPanel(): ReactNode {
  const { me, beginImpersonating } = useAppState();
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [inviteRole, setInviteRole] = useState<InvitableRole>('teacher');
  const [busy, setBusy] = useState(false);
  const [suspendTarget, setSuspendTarget] = useState<Teacher | null>(null);
  const [limitTarget, setLimitTarget] = useState<Teacher | null>(null);
  const [limitInput, setLimitInput] = useState('');
  const [limitError, setLimitError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [viewed, setViewed] = useState<ViewAsResponse | null>(null);
  const [reason, setReason] = useState('');
  const isOwner = me?.membership.role === 'super_admin';

  const [impersonateTarget, setImpersonateTarget] = useState<Teacher | null>(null);
  const [impersonateBusy, setImpersonateBusy] = useState(false);
  const [impersonateError, setImpersonateError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await api.get<{ teachers: Teacher[] }>('/api/admin/teachers');
      setTeachers(response.teachers);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the roster.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const invite = async (): Promise<void> => {
    setBusy(true);
    try {
      const response = await api.post<{ emailSent: boolean; nextStep: string }>(
        '/api/admin/invites',
        {
          email: email.trim().toLowerCase(),
          displayName: displayName.trim(),
          role: inviteRole,
        },
      );
      setNotice(response.nextStep);
      setInviteOpen(false);
      setEmail('');
      setDisplayName('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create the invitation.');
    } finally {
      setBusy(false);
    }
  };

  const openViewAs = async (teacher: Teacher): Promise<void> => {
    if (!teacher.user_id) return;
    setViewing(teacher.user_id);
    setError(null);

    try {
      setViewed(await api.get<ViewAsResponse>(`/api/admin/view-as/${teacher.user_id}`));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not open that account.');
    } finally {
      setViewing(null);
    }
  };

  const confirmImpersonate = async (): Promise<void> => {
    if (!impersonateTarget?.user_id) return;
    setImpersonateBusy(true);
    setImpersonateError(null);
    try {
      const response = await api.post<{
        tokenHash: string;
        teacher: { userId: string; displayName: string };
      }>(`/api/admin/teachers/${impersonateTarget.user_id}/impersonate`);
      await beginImpersonating(
        response.tokenHash,
        response.teacher.userId,
        response.teacher.displayName || staffName(impersonateTarget),
      );
      setImpersonateTarget(null);
    } catch (caught) {
      setImpersonateError(
        caught instanceof Error ? caught.message : 'Could not start that session.',
      );
    } finally {
      setImpersonateBusy(false);
    }
  };

  const saveAiLimit = async (): Promise<void> => {
    if (!limitTarget || busy) return;
    const value = limitInput.trim();
    const limit = SetTeacherAiLimitSchema.safeParse({
      dailyLimit: value === '' ? null : Number(value),
    });
    if (!limit.success) {
      setLimitError('Enter a whole number from 0 to 500, or leave the field blank.');
      return;
    }

    setBusy(true);
    setLimitError(null);
    try {
      const { membership } = await api.patch<{
        membership: { id: string; ai_daily_limit: number | null };
      }>(`/api/admin/teachers/${limitTarget.id}/ai-limit`, limit.data);
      setTeachers((current) =>
        current.map((teacher) =>
          teacher.id === membership.id
            ? { ...teacher, ai_daily_limit: membership.ai_daily_limit }
            : teacher,
        ),
      );
      setNotice(`AI allowance updated for ${staffName(limitTarget)}.`);
      setLimitTarget(null);
    } catch (caught) {
      setLimitError(caught instanceof Error ? caught.message : 'Could not change that limit.');
    } finally {
      setBusy(false);
    }
  };

  /**
   * For the teacher who is locked out entirely -- forgotten password, no
   * session anywhere, nobody to ask but the office. Settings already lets a
   * SIGNED-IN teacher email themselves a reset link; this is the path for one
   * who cannot sign in to reach Settings at all.
   */
  const [resetting, setResetting] = useState<string | null>(null);

  const resetPassword = async (teacher: Teacher): Promise<void> => {
    setResetting(teacher.id);
    setError(null);
    try {
      const response = await api.post<{ emailSent: boolean; nextStep: string }>(
        `/api/admin/teachers/${teacher.id}/reset-password`,
        {},
      );
      setNotice(`${staffName(teacher)}: ${response.nextStep}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not send a reset link.');
    } finally {
      setResetting(null);
    }
  };

  const setStatus = async (teacher: Teacher, status: 'active' | 'suspended'): Promise<void> => {
    setBusy(true);
    try {
      await api.patch(`/api/admin/teachers/${teacher.id}/status`, {
        status,
        reason: status === 'suspended' ? reason.trim() : '',
      });
      setNotice(
        status === 'suspended'
          ? 'Suspended. Their access stops on their very next request, even if they are already signed in.'
          : 'Reactivated. Access is restored immediately.',
      );
      setSuspendTarget(null);
      setReason('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not change the status.');
    } finally {
      setBusy(false);
    }
  };

  const staffTotals = { active: 0, invited: 0, suspended: 0 };
  for (const teacher of teachers) staffTotals[teacher.status] += 1;

  return (
    <div className="stack">
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="info">{notice}</Callout> : null}

      <Card
        title="Staff roster"
        className="staff-card"
        action={
          <Button variant="primary" onClick={() => setInviteOpen(true)}>
            Invite staff
          </Button>
        }
      >
        {loading ? (
          <SkeletonLines count={3} />
        ) : teachers.length > 0 ? (
          <div className="staff-roster">
            <dl className="staff-summary">
              {(['active', 'invited', 'suspended'] as const).map((status) => (
                <div key={status}>
                  <dt>{STAFF_STATUS[status].label}</dt>
                  <dd>{staffTotals[status]}</dd>
                </div>
              ))}
            </dl>
            <div className="staff-roster-head" aria-hidden="true">
              <span>Member</span>
              <span>Role</span>
              <span>Status</span>
              <span>AI allowance</span>
              <span>Actions</span>
            </div>
            <ul className="staff-roster-list" role="list" aria-label="Staff members">
              {teachers.map((teacher) => {
                const name = staffName(teacher);
                const status = STAFF_STATUS[teacher.status];
                const isOwnAccount = teacher.user_id === me?.user.id;
                // The Worker enforces these checks. The roster only offers actions the signed-in role can use.
                const canChangeAccess = !isOwnAccount && (isOwner || teacher.role === 'teacher');
                const canView =
                  isOwner && !isOwnAccount && teacher.status === 'active' && teacher.user_id;
                // Narrower than `canView`: the owner may VIEW another
                // administrator's work, but impersonation is refused outright
                // for anyone but a teacher, by the server as well as here.
                const canImpersonate = canView && teacher.role === 'teacher';
                const canSetLimit = isOwner && teacher.status === 'active';
                const canAct = canView || canChangeAccess;

                return (
                  <li className="staff-row" key={teacher.id}>
                    <div className="staff-name">
                      <span className="staff-avatar" aria-hidden="true">
                        {Array.from(name)[0]?.toLocaleUpperCase()}
                      </span>
                      <div>
                        <strong>{name}</strong>
                        {isOwnAccount ? <span className="staff-meta">Your account</span> : null}
                        {teacher.invited_email && teacher.invited_email !== name ? (
                          <span className="staff-meta">{teacher.invited_email}</span>
                        ) : null}
                        <span className="staff-meta">
                          Invited{' '}
                          <time dateTime={teacher.invited_at}>{teacher.invited_at.slice(0, 10)}</time>
                        </span>
                      </div>
                    </div>
                    <div className="staff-role">
                      <span className="staff-field-label" aria-hidden="true">
                        Role
                      </span>
                      {ROLE_LABELS[teacher.role]}
                    </div>
                    <div className="staff-status">
                      <span className="staff-field-label" aria-hidden="true">
                        Status
                      </span>
                      <Badge tone={status.tone}>{status.label}</Badge>
                      {teacher.suspended_reason ? (
                        <p className="staff-meta">{teacher.suspended_reason}</p>
                      ) : null}
                    </div>
                    <div className="staff-allowance">
                      <span className="staff-field-label" aria-hidden="true">
                        AI allowance
                      </span>
                      <span>
                        {teacher.ai_daily_limit === null
                          ? 'School default'
                          : `${teacher.ai_daily_limit} per day`}
                      </span>
                      {canSetLimit ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Edit limit for ${name}`}
                          onClick={() => {
                            setLimitTarget(teacher);
                            setLimitInput(teacher.ai_daily_limit?.toString() ?? '');
                            setLimitError(null);
                          }}
                        >
                          Edit limit
                        </Button>
                      ) : null}
                    </div>
                    {canAct ? (
                      <div className="staff-actions">
                        {canView ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={viewing === teacher.user_id}
                            aria-label={`View as ${name}`}
                            onClick={() => void openViewAs(teacher)}
                          >
                            View as
                          </Button>
                        ) : null}
                        {canImpersonate ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Sign in as ${name}`}
                            onClick={() => {
                              setImpersonateTarget(teacher);
                              setImpersonateError(null);
                            }}
                          >
                            Sign in as
                          </Button>
                        ) : null}
                        {canChangeAccess && teacher.status === 'active' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={resetting === teacher.id}
                            aria-label={`Reset password for ${name}`}
                            onClick={() => void resetPassword(teacher)}
                          >
                            Reset password
                          </Button>
                        ) : null}
                        {canChangeAccess && teacher.status === 'active' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Suspend ${name}`}
                            onClick={() => {
                              setReason('');
                              setSuspendTarget(teacher);
                            }}
                          >
                            Suspend
                          </Button>
                        ) : null}
                        {canChangeAccess && teacher.status === 'suspended' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={busy}
                            aria-label={`Reactivate ${name}`}
                            onClick={() => void setStatus(teacher, 'active')}
                          >
                            Reactivate
                          </Button>
                        ) : null}
                        {canChangeAccess && teacher.status === 'invited' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Revoke invite for ${name}`}
                            onClick={() => {
                              void api
                                .delete(`/api/admin/invites/${teacher.id}`)
                                .then(() => load())
                                .catch(() => setError('Could not revoke that invitation.'));
                            }}
                          >
                            Revoke invite
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : !error ? (
          <Callout tone="info">Invited and active staff will appear here.</Callout>
        ) : null}
      </Card>

      <Dialog
        title={limitTarget ? `AI allowance for ${staffName(limitTarget)}` : 'AI allowance'}
        open={limitTarget !== null}
        onClose={() => {
          if (!busy) setLimitTarget(null);
        }}
      >
        <Form onSubmit={() => void saveAiLimit()}>
          <TextField
            label="Daily AI requests"
            type="number"
            value={limitInput}
            onChange={(value) => {
              setLimitInput(value);
              setLimitError(null);
            }}
            hint="Leave blank to use the school default."
            error={limitError ?? undefined}
            disabled={busy}
          />
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setLimitTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy}>
              Save limit
            </Button>
          </div>
        </Form>
      </Dialog>

      <ViewAsDialog data={viewed} onClose={() => setViewed(null)} />

      <Dialog
        title={impersonateTarget ? `Sign in as ${staffName(impersonateTarget)}?` : 'Sign in as'}
        open={impersonateTarget !== null}
        onClose={() => {
          if (!impersonateBusy) setImpersonateTarget(null);
        }}
      >
        <div className="stack">
          <Callout tone="danger">
            This opens a real, working session as {impersonateTarget ? staffName(impersonateTarget) : 'them'} on
            this device — not a read-only preview. Anything you do (editing a lesson, saving a
            result, changing a setting) is recorded as <strong>their</strong> own action, not
            yours; there is no way to tell the two apart afterwards. Use &ldquo;View as&rdquo;
            instead when a read-only look is enough.
          </Callout>
          <p className="text-muted">
            You will see &ldquo;Impersonating {impersonateTarget ? staffName(impersonateTarget) : ''}&rdquo; on
            every screen until you choose <strong>Stop impersonating</strong>, which returns you to
            your own account on this device.
          </p>
          {impersonateError ? <Callout tone="danger">{impersonateError}</Callout> : null}
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={impersonateBusy} onClick={() => setImpersonateTarget(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={impersonateBusy} onClick={() => void confirmImpersonate()}>
              Sign in as them
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        title="Invite staff"
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setInviteOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={() => void invite()}
              disabled={!email.trim() || !displayName.trim()}
            >
              Send invitation
            </Button>
          </>
        }
      >
        <TextField label="Email address" type="email" value={email} onChange={setEmail} required />
        <TextField label="Their name" value={displayName} onChange={setDisplayName} required />

        {/*
          Only the owner may appoint an administrator, and the server enforces
          it (`requireSuperAdmin` on the admin branch of POST
          /api/admin/invites). Hiding the control for an administrator avoids
          offering a choice that would be refused; it is not what protects it.
        */}
        {me?.membership.role === 'super_admin' ? (
          <SelectField
            label="They will be"
            value={inviteRole}
            options={INVITABLE_ROLES.map((role) => ({
              value: role,
              label: ROLE_LABELS[role],
            }))}
            onChange={(value) => setInviteRole(value as InvitableRole)}
            hint={ROLE_DESCRIPTIONS[inviteRole]}
          />
        ) : null}
        <Callout tone="info">
          A membership is created either way. If email delivery is not available on this project,
          LessonWell will tell you so and you can send the sign-in link yourself.
        </Callout>
      </Dialog>

      <Dialog
        title={suspendTarget ? `Suspend ${staffName(suspendTarget)}?` : 'Suspend account?'}
        open={suspendTarget !== null}
        onClose={() => setSuspendTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSuspendTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={() => suspendTarget && void setStatus(suspendTarget, 'suspended')}
            >
              Suspend
            </Button>
          </>
        }
      >
        <p>
          They lose access immediately, including any session they already have open. Their lessons
          and notes are kept and return if you reactivate them.
        </p>
        <TextField label="Reason (recorded in the audit log)" value={reason} onChange={setReason} />
      </Dialog>
    </div>
  );
}

function SettingsPanel(): ReactNode {
  const [settings, setSettings] = useState<Settings | null>(null);
  // Which providers this deployment can actually serve. A provider with no key
  // is shown but not selectable, so the reason is visible rather than guessed.
  const [available, setAvailable] = useState<AiProviderName[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api
      .get<{ settings: Settings; availableProviders?: AiProviderName[] }>('/api/admin/settings')
      .then((r) => {
        setSettings(r.settings);
        setAvailable(r.availableProviders ?? []);
      })
      .catch(() => setError('Could not load school settings.'))
      .finally(() => setLoading(false));
  }, []);

  /**
   * Returns whether it actually saved, so a caller that optimistically
   * updates something ELSE on success (`LocationCard`'s pick/clear) can skip
   * that update on failure instead of showing a place as set when the
   * request never reached the database -- a real instance of this masked a
   * genuine failure once, which is why this returns a result at all rather
   * than only setting `error` for the banner at the top of the screen.
   */
  const save = async (patch: SettingsPatch): Promise<boolean> => {
    setBusy(true);
    setNotice(null);
    try {
      const response = await api.patch<{
        settings: Settings;
        availableProviders?: AiProviderName[];
      }>('/api/admin/settings', patch);
      setSettings(response.settings);
      if (response.availableProviders) setAvailable(response.availableProviders);
      setNotice('Saved.');
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Card><SkeletonLines count={4} /></Card>;
  if (!settings) return <Callout tone="danger">{error ?? 'Settings unavailable.'}</Callout>;

  return (
    <div className="stack">
      {notice ? <Callout tone="success">{notice}</Callout> : null}
      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Card title="School">
        <TextField
          label="School name"
          value={settings.name}
          onChange={(value) => setSettings({ ...settings, name: value })}
        />
        <TextField
          label="Timezone"
          value={settings.timezone}
          onChange={(value) => setSettings({ ...settings, timezone: value })}
          hint="An IANA name such as Asia/Kolkata. Everything about dates and reminders follows this."
        />
        <SelectField
          label="Default language for new lessons"
          value={settings.default_language}
          onChange={(value) => setSettings({ ...settings, default_language: value as Language })}
          options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
        />

        <fieldset style={{ border: 'none', padding: 0, margin: '0 0 var(--space-4)' }}>
          <legend className="field-label">Teaching days</legend>
          <div className="row-wrap">
            {WEEKDAYS.map((day) => (
              <label key={day} className="row" style={{ gap: 'var(--space-1)' }}>
                <input
                  type="checkbox"
                  checked={settings.teaching_days.includes(day)}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      teaching_days: event.target.checked
                        ? [...settings.teaching_days, day]
                        : settings.teaching_days.filter((d) => d !== day),
                    })
                  }
                />
                {WEEKDAY_LABELS[day]}
              </label>
            ))}
          </div>
        </fieldset>

        <Button
          variant="primary"
          loading={busy}
          onClick={() =>
            void save({
              name: settings.name,
              timezone: settings.timezone,
              defaultLanguage: settings.default_language,
              teachingDays: settings.teaching_days,
            })
          }
        >
          Save school settings
        </Button>
      </Card>

      <LocationCard settings={settings} save={save} busy={busy} />

      <Card title="Which AI to use">
        <Callout tone="info">
          The assistant is drafted by whichever provider you choose here. The change takes effect
          on the next request — there is nothing to redeploy. API keys are not set here and are
          never shown: they are held by the server, so a key cannot reach this page or anyone
          reading it.
        </Callout>

        <SelectField
          label="AI provider"
          value={settings.ai_provider}
          options={AI_PROVIDERS.map((name) => ({
            value: name,
            label:
              AI_PROVIDER_LABELS[name] +
              (available.includes(name) ? '' : ' — no key configured on the server'),
            disabled: !available.includes(name),
          }))}
          onChange={(value) =>
            setSettings({
              ...settings,
              ai_provider: value as AiProviderName,
              // A pinned model belongs to the provider it was pinned under.
              // Carrying it across would send one provider's model name to
              // another and fail every request with an unhelpful 404.
              ai_model: null,
            })
          }
          hint="Groq is GroqCloud (console.groq.com), which has a free tier. It is not xAI's Grok — different company, no free tier."
        />

        <TextField
          label="Model (optional)"
          value={settings.ai_model ?? ''}
          onChange={(value) => setSettings({ ...settings, ai_model: value.trim() || null })}
          hint="Leave empty to use the recommended model for the chosen provider. Set one only if you have a reason to pin it."
        />

        {settings.ai_provider === 'groq' ? (
          <SelectField
            label="Reasoning effort"
            value={settings.ai_reasoning_effort ?? ''}
            options={[
              { value: '', label: 'Provider default' },
              ...AI_REASONING_EFFORTS.map((effort) => ({ value: effort, label: effort })),
            ]}
            onChange={(value) =>
              setSettings({
                ...settings,
                ai_reasoning_effort: (value || null) as AiReasoningEffort | null,
              })
            }
            hint="Groq's models think before answering, and the thinking counts against the same per-minute token allowance as the answer. 'low' fits roughly twice as many requests into a minute; higher settings may produce better lessons."
          />
        ) : null}

        <SelectField
          label="If that provider is unavailable, try"
          value={settings.ai_fallback_provider ?? ''}
          options={[
            { value: '', label: 'Nothing — show “limit reached” instead' },
            ...AI_PROVIDERS.filter((name) => name !== settings.ai_provider).map((name) => ({
              value: name,
              label:
                AI_PROVIDER_LABELS[name] +
                (available.includes(name) ? '' : ' — no key configured on the server'),
              disabled: !available.includes(name),
            })),
          ]}
          onChange={(value) =>
            setSettings({
              ...settings,
              ai_fallback_provider: (value || null) as AiProviderName | null,
            })
          }
          hint="Tried once, for that one request, when the main provider has reached its limit or refuses the call. It does not spend a second request from your school's daily allowance."
        />

        <Callout tone="info">
          A second provider, not a second key. Every API key in one Groq account
          draws on the same organisation-wide limit, so extra keys there would not
          raise it — Groq&apos;s documentation says limits &ldquo;apply at the
          organization level&rdquo;. Two different companies&apos; free tiers are
          independent, which is why this list offers providers rather than keys.
        </Callout>

        <Button
          variant="primary"
          loading={busy}
          onClick={() =>
            void save({
              aiProvider: settings.ai_provider,
              aiModel: settings.ai_model,
              aiReasoningEffort: settings.ai_reasoning_effort,
              aiFallbackProvider: settings.ai_fallback_provider,
            })
          }
        >
          Save AI provider
        </Button>
      </Card>

      <Card title="AI limits">
        <Callout tone="info">
          Daily caps are optional. Leave a field blank for no LessonWell cap, or enter 0 to
          pause AI for that scope. Your provider’s free usage limits still apply.
        </Callout>
        <TextField
          label="Requests per teacher per day"
          type="number"
          value={settings.ai_per_teacher_per_day?.toString() ?? ''}
          placeholder="No daily cap"
          onChange={(value) =>
            setSettings({ ...settings, ai_per_teacher_per_day: value === '' ? null : Number(value) })
          }
        />
        <TextField
          label="Requests across the school per day"
          type="number"
          value={settings.ai_per_workspace_per_day?.toString() ?? ''}
          placeholder="No daily cap"
          onChange={(value) =>
            setSettings({ ...settings, ai_per_workspace_per_day: value === '' ? null : Number(value) })
          }
        />
        <Button
          variant="primary"
          loading={busy}
          onClick={() =>
            void save({
              aiPerTeacherPerDay: settings.ai_per_teacher_per_day,
              aiPerWorkspacePerDay: settings.ai_per_workspace_per_day,
            })
          }
        >
          Save AI limits
        </Button>
      </Card>
    </div>
  );
}

/**
 * The school's location: two numbers, for the weather shown beside the
 * teacher header's greeting (`currentWeather`, src/lib/weather.ts).
 *
 * The search is Open-Meteo's free geocoding API, called straight from this
 * screen -- needs no key, so there is nothing to keep behind the Worker. What
 * is actually SAVED is the two numbers the administrator picked from a real
 * result, never free text: a typed place name on its own could not be told
 * apart from a typo, and the weather lookup only ever uses the coordinates.
 */
function LocationCard({
  settings,
  save,
  busy,
}: {
  settings: Settings;
  save: (patch: SettingsPatch) => Promise<boolean>;
  busy: boolean;
}): ReactNode {
  return (
    <Card title="School location">
      <p className="text-muted">
        Shown as the weather beside a teacher&rsquo;s greeting. Optional — with nothing set here,
        the greeting shows with no weather. Each teacher can also set their own home location in
        their own Settings; the header shows both when both exist. Picking a place here saves it
        at once — there is no separate Save button to remember.
      </p>

      {/*
        No local optimistic update here on purpose: `save` already applies
        the SERVER's response to `settings` on success, which is what this
        card reads. Updating it here too, unconditionally, once showed a
        picked place as "set" even when the save had silently failed -- the
        exact failure this screen most needs to surface, not hide.
      */}
      <LocationPicker
        latitude={settings.latitude}
        longitude={settings.longitude}
        locationLabel={settings.location_label}
        busy={busy}
        onPick={(latitude, longitude, label) =>
          void save({ latitude, longitude, locationLabel: label })
        }
        onClear={() => void save({ latitude: null, longitude: null, locationLabel: '' })}
      />
    </Card>
  );
}

function UsagePanel(): ReactNode {
  const [usage, setUsage] = useState<{
    totalCalls: number;
    byDay: { date: string; count: number }[];
    byTeacher: { userId: string; count: number }[];
  } | null>(null);

  const [failed, setFailed] = useState(false);

  useEffect(() => {
    void api
      .get<typeof usage>('/api/admin/usage')
      .then((u) => {
        setUsage(u);
        setFailed(false);
      })
      // Previously this set usage to null and the render below showed a
      // skeleton, so a failed request was an infinite loading state with no
      // message and no way to retry.
      .catch(() => setFailed(true));
  }, []);

  if (failed) {
    return (
      <Card title="AI usage">
        <Callout tone="danger">Could not load usage figures. Reload the page to try again.</Callout>
      </Card>
    );
  }
  if (!usage) return <Card><SkeletonLines count={3} /></Card>;

  return (
    <Card title="AI usage">
      <p className="text-muted">{usage.totalCalls} requests recorded in the last 30 days.</p>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Requests</th>
          </tr>
        </thead>
        <tbody>
          {usage.byDay.slice(0, 30).map((row) => (
            <tr key={row.date}>
              <td>{row.date}</td>
              <td>{row.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function AuditPanel(): ReactNode {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void api
      .get<{ events: AuditEvent[] }>('/api/admin/audit')
      .then((r) => setEvents(r.events))
      .catch(() => setEvents([]))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <Card><SkeletonLines count={5} /></Card>;

  return (
    <Card title="Audit log">
      <p className="text-muted">
        Every administrative change, with who did it and when. Entries cannot be edited or removed
        from inside the app.
      </p>
      {events.length === 0 ? (
        <p className="text-muted">No administrative actions recorded yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Action</th>
                <th scope="col">Target</th>
                <th scope="col">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td>{event.created_at.replace('T', ' ').slice(0, 16)}</td>
                  <td>{event.action}</td>
                  <td>{event.target_type}</td>
                  <td>
                    <Badge tone={event.outcome === 'ok' ? 'success' : 'danger'}>
                      {event.outcome}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/**
 * A teacher's own screens, read-only.
 *
 * Every surface says so, in three places: the title, a banner, and the absence
 * of a single action. That repetition is deliberate — an administrator who
 * forgets this is read-only will try to fix something, and the honest moment to
 * tell them is before they try, not after a 403.
 *
 * The owner chose read-only over full login after being shown the trade: in a
 * full-login session a lesson's history would record the TEACHER as having made
 * the edit, so on the day there is a disagreement about a pupil's mark the data
 * could not answer. Nothing here can write, and the server enforces that in
 * `viewAsClient` rather than trusting this component.
 */
function ViewAsDialog({
  data,
  onClose,
}: {
  readonly data: ViewAsResponse | null;
  readonly onClose: () => void;
}): ReactNode {
  if (!data) return null;

  const who = data.teacher.displayName || data.teacher.email || 'this teacher';

  return (
    <Dialog title={`Viewing as ${who} — read only`} open onClose={onClose}>
      <Callout tone="warning">
        You are looking at {who}&rsquo;s work. You cannot change anything from here, and nothing
        you do is recorded as theirs. They are not notified, but this view is written to the audit
        log.
      </Callout>

      <Card title={`Timetable · ${data.slots.length} periods a week`}>
        {data.slots.length === 0 ? (
          <p className="text-muted">No periods set up.</p>
        ) : (
          <ul className="plain-list">
            {data.slots.slice(0, 12).map((slot) => (
              <li key={slot.id}>
                {slot.weekday} {slot.start_time?.slice(0, 5)}{' '}
                <span className="text-muted">{slot.period_label}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={`Lessons · ${data.lessons.length} most recent`}>
        {data.lessons.length === 0 ? (
          <p className="text-muted">No lessons written yet.</p>
        ) : (
          <ul className="plain-list">
            {data.lessons.map((lesson) => (
              <li key={lesson.id}>
                {lesson.title}{' '}
                <Badge tone={lesson.status === 'approved' ? 'success' : 'warning'}>
                  {lesson.status}
                </Badge>{' '}
                <span className="text-sm text-muted">{lesson.period_date ?? 'no date'}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={`Syllabus · ${data.topics.filter((t) => t.status === 'taught').length} of ${data.topics.length} taught`}>
        {data.topics.length === 0 ? (
          <p className="text-muted">No topics added.</p>
        ) : (
          <ul className="plain-list">
            {data.topics.slice(0, 15).map((topic) => (
              <li key={topic.id}>
                {topic.unit ? <span className="text-muted">{topic.unit} · </span> : null}
                {topic.title} <Badge tone="neutral">{topic.status.replace(/_/g, ' ')}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={`Class results · ${data.results.length} recorded`}>
        {data.results.length === 0 ? (
          <p className="text-muted">No results recorded.</p>
        ) : (
          <ul className="plain-list">
            {data.results.map((result) => (
              <li key={result.id}>
                {result.taken_on} · {result.present_count} present ·{' '}
                {result.average_percent === null ? 'no average' : `${result.average_percent}%`}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={`Tasks · ${data.tasks.length}`}>
        {data.tasks.length === 0 ? (
          <p className="text-muted">Nothing outstanding.</p>
        ) : (
          <ul className="plain-list">
            {data.tasks.map((task) => (
              <li key={task.id}>
                {task.title} <span className="text-sm text-muted">{task.due_date ?? ''}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Button variant="primary" onClick={onClose}>
        Stop viewing
      </Button>
    </Dialog>
  );
}

/**
 * The school's terms.
 *
 * WHY IT MATTERS NOW. Until migration 0023 nothing ever set `term_id` on
 * anything: every client write hard-coded `termId: null`, so the `?termId=`
 * filter on five list endpoints could only match nothing and a principal could
 * not ask "how did Class 6 do in Term 1". 0023 derives a row's term from its
 * own date with a trigger, which means this screen is what decides where a
 * lesson, a result or a class log is filed. It is the only place terms can be
 * defined.
 *
 * WHAT A TEACHER NEVER SEES. There is no term picker anywhere in the teacher's
 * interface, on purpose. A teacher recording Monday's result knows the date;
 * the school knows the terms. A dropdown would be one more thing to get wrong
 * on a Monday morning, and a wrong term is invisible until a report is read.
 *
 * EDITING AND REMOVING, since 0041. Both go through `app_recompute_terms` on
 * the server, so a changed date range or a removed term is reflected in every
 * row's `term_id`, not only in work recorded after today. The dialog that
 * opens for either says so, rather than letting it look like a quiet rename.
 */
function TermsPanel(): ReactNode {
  type Term = { id: string; name: string; start_date: string; end_date: string };
  const [terms, setTerms] = useState<Term[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const [editing, setEditing] = useState<Term | null>(null);
  const [editName, setEditName] = useState('');
  const [editStart, setEditStart] = useState('');
  const [editEnd, setEditEnd] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const [removing, setRemoving] = useState<Term | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await api.get<{ terms: Term[] }>('/api/terms');
      setTerms(response.terms);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the terms.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /*
   * Overlap is checked here because the database does not forbid it. 0023's
   * lookup takes the earliest matching term, so two overlapping terms would
   * file rows under the earlier one and the later term would silently collect
   * nothing. That is a reporting bug nobody would notice for a whole term.
   */
  const overlapping = terms.find((t) => startDate <= t.end_date && endDate >= t.start_date);
  const orderWrong = Boolean(startDate) && Boolean(endDate) && startDate > endDate;
  const ready = name.trim().length > 0 && Boolean(startDate) && Boolean(endDate) && !orderWrong;

  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post('/api/terms', { name: name.trim(), startDate, endDate });
      setName('');
      setStartDate('');
      setEndDate('');
      await load();
      setNotice('Added. Lessons and results dated inside it will be filed under it from now on.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not add that term.');
    } finally {
      setBusy(false);
    }
  };

  const openEdit = (term: Term): void => {
    setEditing(term);
    setEditName(term.name);
    setEditStart(term.start_date);
    setEditEnd(term.end_date);
    setEditError(null);
  };

  const editOrderWrong = Boolean(editStart) && Boolean(editEnd) && editStart > editEnd;
  const editOverlapping = terms.find(
    (t) => t.id !== editing?.id && editStart <= t.end_date && editEnd >= t.start_date,
  );

  const saveEdit = async (): Promise<void> => {
    if (!editing) return;
    setBusy(true);
    setEditError(null);
    try {
      const response = await api.patch<{ refiled: number }>(`/api/terms/${editing.id}`, {
        name: editName.trim(),
        startDate: editStart,
        endDate: editEnd,
      });
      setEditing(null);
      await load();
      setNotice(
        response.refiled > 0
          ? `Saved. ${response.refiled} row${response.refiled === 1 ? '' : 's'} across the workspace were refiled to match the new dates.`
          : 'Saved. Nothing needed refiling.',
      );
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : 'Could not save that change.');
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await api.delete(`/api/terms/${removing.id}`);
      setRemoving(null);
      await load();
      setNotice(`Removed ${removing.name}. Work dated inside it is not deleted, only unfiled.`);
    } catch (caught) {
      setRemoveError(caught instanceof Error ? caught.message : 'Could not remove that term.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Card><SkeletonLines count={4} /></Card>;

  return (
    <div className="stack">
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}

      <Card title="The school year">
        <p className="text-muted">
          A lesson, a quiz result or a class log is filed under whichever term contains its date.
          Nobody chooses a term when they record something, so these dates are what every
          term-by-term report rests on.
        </p>
        {terms.length === 0 ? (
          <Callout tone="warning">
            No terms yet, so nothing is being filed under one and a report by term would be empty.
          </Callout>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Term</th>
                  <th scope="col">From</th>
                  <th scope="col">To</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {terms.map((t) => (
                  <tr key={t.id}>
                    <td>{t.name}</td>
                    <td>{t.start_date}</td>
                    <td>{t.end_date}</td>
                    <td>
                      <div className="row-wrap">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Edit ${t.name}`}
                          onClick={() => openEdit(t)}
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Remove ${t.name}`}
                          onClick={() => {
                            setRemoving(t);
                            setRemoveError(null);
                          }}
                        >
                          Remove
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Add a term">
        <TextField label="Name" value={name} onChange={setName} placeholder="Term 1" />
        <div className="row-wrap">
          <TextField label="First day" type="date" value={startDate} onChange={setStartDate} />
          <TextField
            label="Last day"
            type="date"
            value={endDate}
            onChange={setEndDate}
            error={orderWrong ? 'The last day cannot be before the first.' : undefined}
          />
        </div>

        {overlapping && !orderWrong ? (
          <Callout tone="warning">
            These dates overlap {overlapping.name} ({overlapping.start_date} to{' '}
            {overlapping.end_date}). Work dated in the overlap would be filed under{' '}
            {overlapping.name}, and this term would collect nothing for those days.
          </Callout>
        ) : null}

        <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void create()}>
          Add this term
        </Button>
      </Card>

      <Dialog
        title={editing ? `Edit ${editing.name}` : 'Edit term'}
        open={editing !== null}
        onClose={() => {
          if (!busy) setEditing(null);
        }}
      >
        <Form onSubmit={() => void saveEdit()}>
          <TextField label="Name" value={editName} onChange={setEditName} />
          <div className="row-wrap">
            <TextField label="First day" type="date" value={editStart} onChange={setEditStart} />
            <TextField
              label="Last day"
              type="date"
              value={editEnd}
              onChange={setEditEnd}
              error={editOrderWrong ? 'The last day cannot be before the first.' : undefined}
            />
          </div>
          {editOverlapping && !editOrderWrong ? (
            <Callout tone="warning">
              These dates overlap {editOverlapping.name} ({editOverlapping.start_date} to{' '}
              {editOverlapping.end_date}).
            </Callout>
          ) : null}
          <Callout tone="info">
            Any lesson, result or log already filed will be refiled to match the new dates — it
            moves to whichever term now covers its date, which may be a different term or none.
          </Callout>
          {editError ? <Callout tone="danger">{editError}</Callout> : null}
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={editName.trim().length === 0 || !editStart || !editEnd || editOrderWrong}
            >
              Save changes
            </Button>
          </div>
        </Form>
      </Dialog>

      <Dialog
        title={removing ? `Remove ${removing.name}?` : 'Remove term'}
        open={removing !== null}
        onClose={() => {
          if (!busy) setRemoving(null);
        }}
      >
        <div className="stack">
          <Callout tone="warning">
            This does not delete any lesson, result or log dated inside {removing?.name}. It
            unfiles them from this term; any that fall inside a different remaining term move
            there instead.
          </Callout>
          {removeError ? <Callout tone="danger">{removeError}</Callout> : null}
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void confirmRemove()}>
              Remove this term
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * Declaring a holiday, an event, or a non-teaching day.
 *
 * WHY THE OFFICE NEEDED THIS, found in review. `POST /api/calendar` checks
 * `requireAdmin` -- so the server has always permitted the office to mark a
 * holiday -- but the only interface for it was a button in the teacher's
 * Planner, and an Administrator is redirected out of the teacher app because
 * they do not teach. The result: Diwali moves, or a bandh is called, and the
 * principal has to telephone the Owner to press a button on a teaching screen
 * they themselves cannot open. Permitted by the database, forbidden by the
 * interface, which is this codebase's most repeated kind of defect.
 *
 * It is deliberately a short list and a dialog rather than a calendar grid: the
 * question is "which days this term are not ordinary school days", and a
 * handful of rows answers it. The Planner remains the teacher's view of the same
 * data.
 */
function SchoolCalendarPanel(): ReactNode {
  const [days, setDays] = useState<{ date: string; kind: string; label: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [markDate, setMarkDate] = useState<string | null>(null);
  const [newDate, setNewDate] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      /*
       * A year's window. `/api/calendar` takes a range, and "this school year,
       * roughly" is the only span a school office asks about -- a holiday two
       * years ago is history, not administration.
       */
      const today = new Date();
      const from = new Date(today.getFullYear(), today.getMonth() - 6, 1)
        .toISOString()
        .slice(0, 10);
      const to = new Date(today.getFullYear(), today.getMonth() + 7, 0).toISOString().slice(0, 10);
      const response = await api.get<{
        days: { date: string; kind: string; label: string }[];
      }>(`/api/calendar?from=${from}&to=${to}`);
      setDays(response.days);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the school calendar.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (date: string): Promise<void> => {
    setBusy(true);
    try {
      await api.delete(`/api/calendar/${date}`);
      await load();
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not remove that day.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="School calendar">
      <p className="text-muted">
        A holiday or non-teaching day takes that day&rsquo;s periods out of every teacher&rsquo;s
        week and out of Today. An event leaves the timetable as it is.
      </p>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {loading ? (
        <SkeletonLines count={3} />
      ) : days.length === 0 ? (
        <Callout tone="info">
          No holidays or events recorded for this school year yet.
        </Callout>
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Kind</th>
                <th scope="col">Called</th>
                <th scope="col">
                  <span className="sr-only">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {days.map((day) => (
                <tr key={day.date}>
                  <td>{day.date}</td>
                  <td>{day.kind.replace(/_/g, ' ')}</td>
                  <td>{day.label}</td>
                  <td>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busy}
                      onClick={() => void remove(day.date)}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="row-wrap">
        <div className="grow">
          <TextField label="Date" type="date" value={newDate} onChange={setNewDate} />
        </div>
        <Button
          variant="primary"
          disabled={!newDate}
          onClick={() => setMarkDate(newDate)}
        >
          Mark this day
        </Button>
      </div>

      <HolidayDialog
        date={markDate}
        busy={busy}
        error={null}
        onClose={() => setMarkDate(null)}
        onSubmit={async (date, kind, label) => {
          setBusy(true);
          try {
            await api.post('/api/calendar', { date, kind, label });
            setMarkDate(null);
            setNewDate('');
            await load();
            setError(null);
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : 'Could not mark that day.');
          } finally {
            setBusy(false);
          }
        }}
      />
    </Card>
  );
}

/**
 * The daily quote pool, shown on a teacher's Today screen.
 *
 * `GET /api/quotes` (worker/routes/core.ts) has been live since the first
 * build; nothing ever wrote a row to show it. `quotes_admin_write` (0006) was
 * deliberately left at `app_is_super_admin` rather than widened to
 * `app_is_admin` the way terms and calendar days were (0017) — "no route for
 * it changed, and widening a policy no route exercises would be unreachable
 * surface" — so this panel, gated the same way, IS that route, not a
 * widening of it.
 *
 * Retiring a quote (the active toggle) rather than only deleting it exists
 * because a quote can be seasonal — right for one term, not for the next —
 * and retyping it later is worse than keeping it switched off.
 */
function QuotesPanel(): ReactNode {
  const { me } = useAppState();
  type Quote = {
    id: string;
    text_en: string;
    text_te: string;
    attribution: string;
    active: boolean;
  };
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [editing, setEditing] = useState<Quote | 'new' | null>(null);
  const [textEn, setTextEn] = useState('');
  const [textTe, setTextTe] = useState('');
  const [attribution, setAttribution] = useState('');
  const [active, setActive] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const [removing, setRemoving] = useState<Quote | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await api.get<{ quotes: Quote[] }>('/api/admin/quotes');
      setQuotes(response.quotes);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the quotes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (me?.membership.role !== 'super_admin') return null;

  const openNew = (): void => {
    setEditing('new');
    setTextEn('');
    setTextTe('');
    setAttribution('');
    setActive(true);
    setFormError(null);
  };

  const openEdit = (quote: Quote): void => {
    setEditing(quote);
    setTextEn(quote.text_en);
    setTextTe(quote.text_te);
    setAttribution(quote.attribution);
    setActive(quote.active);
    setFormError(null);
  };

  const ready = textEn.trim().length > 0 || textTe.trim().length > 0;

  const save = async (): Promise<void> => {
    setBusy(true);
    setFormError(null);
    const body = { textEn: textEn.trim(), textTe: textTe.trim(), attribution: attribution.trim(), active };
    try {
      if (editing === 'new') {
        await api.post('/api/admin/quotes', body);
      } else if (editing) {
        await api.patch(`/api/admin/quotes/${editing.id}`, body);
      }
      setEditing(null);
      await load();
      setNotice(editing === 'new' ? 'Quote added.' : 'Quote saved.');
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : 'Could not save that quote.');
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await api.delete(`/api/admin/quotes/${removing.id}`);
      setRemoving(null);
      await load();
      setNotice('Quote removed.');
    } catch (caught) {
      setRemoveError(caught instanceof Error ? caught.message : 'Could not remove that quote.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}

      <Card
        title="Quote of the day"
        action={
          <Button variant="primary" size="sm" onClick={openNew}>
            Add a quote
          </Button>
        }
      >
        <p className="text-muted">
          Shown on Today. English and Telugu are both optional, but at least one is required.
        </p>
        {loading ? (
          <SkeletonLines count={3} />
        ) : quotes.length === 0 ? (
          <Callout tone="info">No quotes yet.</Callout>
        ) : (
          <ul className="stack-sm staff-roster">
            {quotes.map((q) => (
              <li key={q.id} className="row-between">
                <div className="stack-sm">
                  {q.text_en ? <p>{q.text_en}</p> : null}
                  {q.text_te ? <p lang="te">{q.text_te}</p> : null}
                  {q.attribution ? <p className="text-sm text-muted">— {q.attribution}</p> : null}
                  {!q.active ? <Badge tone="neutral">Retired</Badge> : null}
                </div>
                <div className="row-wrap">
                  <Button size="sm" variant="ghost" onClick={() => openEdit(q)}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setRemoving(q);
                      setRemoveError(null);
                    }}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Dialog
        title={editing === 'new' ? 'Add a quote' : editing ? 'Edit quote' : 'Quote'}
        open={editing !== null}
        onClose={() => {
          if (!busy) setEditing(null);
        }}
      >
        <Form onSubmit={() => void save()}>
          <TextField label="English" value={textEn} onChange={setTextEn} />
          <TextField label="Telugu" value={textTe} onChange={setTextTe} lang="te" />
          <TextField label="Attribution" value={attribution} onChange={setAttribution} placeholder="Optional" />
          <label className="row-wrap">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            Active (shown on Today)
          </label>
          {formError ? <Callout tone="danger">{formError}</Callout> : null}
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!ready}>
              {editing === 'new' ? 'Add quote' : 'Save changes'}
            </Button>
          </div>
        </Form>
      </Dialog>

      <Dialog
        title="Remove this quote?"
        open={removing !== null}
        onClose={() => {
          if (!busy) setRemoving(null);
        }}
      >
        <div className="stack">
          {removeError ? <Callout tone="danger">{removeError}</Callout> : null}
          <div className="row-wrap staff-dialog-actions">
            <Button variant="ghost" disabled={busy} onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void confirmRemove()}>
              Remove
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
