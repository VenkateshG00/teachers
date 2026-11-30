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
import {
  Badge, Button, Callout, Card, Dialog, SelectField, SkeletonLines, TextField,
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
  role: Role;
  status: 'invited' | 'active' | 'suspended';
  invited_at: string;
  activated_at: string | null;
  suspended_reason: string | null;
}

/** As the server returns it: snake_case, straight from the workspaces row. */
interface Settings {
  id: string;
  name: string;
  timezone: string;
  teaching_days: string[];
  default_language: Language;
  ai_per_teacher_per_day: number;
  ai_per_workspace_per_day: number;
  ai_provider: AiProviderName;
  ai_model: string | null;
  ai_reasoning_effort: AiReasoningEffort | null;
  ai_fallback_provider: AiProviderName | null;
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
  aiPerTeacherPerDay?: number;
  aiPerWorkspacePerDay?: number;
  aiProvider?: AiProviderName;
  aiModel?: string | null;
  aiReasoningEffort?: AiReasoningEffort | null;
  aiFallbackProvider?: AiProviderName | null;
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
  const [tab, setTab] = useState<'teachers' | 'settings' | 'audit' | 'usage'>('teachers');

  return (
    <div className="stack">
      <h1>Administration</h1>

      <div className="row-wrap" role="tablist" aria-label="Administration sections">
        {(['teachers', 'settings', 'usage', 'audit'] as const).map((key) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? 'primary' : 'ghost'}
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
          >
            {key === 'teachers' ? 'Teachers' : key === 'settings' ? 'School settings' : key === 'usage' ? 'AI usage' : 'Audit log'}
          </Button>
        ))}
      </div>

      {tab === 'teachers' ? <TeachersPanel /> : null}
      {tab === 'settings' ? <SettingsPanel /> : null}
      {tab === 'usage' ? <UsagePanel /> : null}
      {tab === 'audit' ? <AuditPanel /> : null}
    </div>
  );
}

function TeachersPanel(): ReactNode {
  const { me } = useAppState();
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
  const [reason, setReason] = useState('');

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

  const setStatus = async (teacher: Teacher, status: 'active' | 'suspended'): Promise<void> => {
    setBusy(true);
    try {
      await api.patch(`/api/admin/teachers/${teacher.id}/status`, { status, reason: reason.trim() });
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

  return (
    <div className="stack">
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="info">{notice}</Callout> : null}

      <Card
        title="Teachers"
        action={
          <Button size="sm" variant="primary" onClick={() => setInviteOpen(true)}>
            Invite a teacher
          </Button>
        }
      >
        {loading ? (
          <SkeletonLines count={3} />
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Teacher</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {teachers.map((teacher) => (
                  <tr key={teacher.id}>
                    <td>
                      {teacher.invited_email ?? 'Active account'}
                      <br />
                      <span className="text-sm text-muted">
                        Invited {teacher.invited_at.slice(0, 10)}
                      </span>
                    </td>
                    {/* Was `role === 'super_admin' ? 'Super Admin' : 'Teacher'`,
                        which labelled an administrator "Teacher" -- a two-way
                        check on a three-value enum. Driven off ROLE_LABELS so
                        a fourth role cannot reintroduce it. */}
                    <td>{ROLE_LABELS[teacher.role] ?? teacher.role}</td>
                    <td>
                      <Badge
                        tone={
                          teacher.status === 'active'
                            ? 'success'
                            : teacher.status === 'suspended'
                              ? 'danger'
                              : 'warning'
                        }
                      >
                        {teacher.status}
                      </Badge>
                      {teacher.suspended_reason ? (
                        <p className="text-sm text-muted">{teacher.suspended_reason}</p>
                      ) : null}
                    </td>
                    <td>
                      {teacher.status === 'active' ? (
                        <Button size="sm" variant="ghost" onClick={() => setSuspendTarget(teacher)}>
                          Suspend
                        </Button>
                      ) : teacher.status === 'suspended' ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy}
                          onClick={() => void setStatus(teacher, 'active')}
                        >
                          Reactivate
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void api
                              .delete(`/api/admin/invites/${teacher.id}`)
                              .then(() => load())
                              .catch(() => setError('Could not revoke that invitation.'));
                          }}
                        >
                          Revoke invite
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Dialog
        title="Invite a teacher"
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
        title="Suspend this teacher?"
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
          They lose access immediately, including any session they already have open. Their
          lessons and notes are kept and return if you reactivate them.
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

  const save = async (patch: SettingsPatch): Promise<void> => {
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
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save.');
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
          These are ceilings, not an allowance to buy. LessonWell never enables billing or falls
          back to a paid provider; when a limit is reached the assistant stops and everything else
          keeps working.
        </Callout>
        <TextField
          label="Requests per teacher per day"
          type="number"
          value={String(settings.ai_per_teacher_per_day)}
          onChange={(value) =>
            setSettings({ ...settings, ai_per_teacher_per_day: Number(value) || 0 })
          }
          hint="Keep this at or below what your provider's free tier actually allows — check it in your provider console, not from documentation."
        />
        <TextField
          label="Requests across the school per day"
          type="number"
          value={String(settings.ai_per_workspace_per_day)}
          onChange={(value) =>
            setSettings({ ...settings, ai_per_workspace_per_day: Number(value) || 0 })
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
