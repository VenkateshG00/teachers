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
import { HolidayDialog } from '../components/HolidayDialog.js';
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
  /** Null means this teacher follows the school's daily limit. */
  ai_daily_limit: number | null;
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
  const [tab, setTab] = useState<'teachers' | 'settings' | 'terms' | 'audit' | 'usage'>(
    'teachers',
  );

  return (
    <div className="stack">
      {/* Matches the nav label. The screen holds the roster AND school
          settings, so neither "Teachers" nor "Administration" alone was
          honest; it previously called itself three different things in the
          nav, the heading and the 404 fallback. */}
      <h1>Teachers and school settings</h1>

      <div className="row-wrap" role="tablist" aria-label="Administration sections">
        {(['teachers', 'settings', 'terms', 'usage', 'audit'] as const).map((key) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? 'primary' : 'ghost'}
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
          >
            {key === 'teachers'
              ? 'Teachers'
              : key === 'settings'
                ? 'School settings'
                : key === 'terms'
                  ? 'Terms'
                  : key === 'usage'
                    ? 'AI usage'
                    : 'Audit log'}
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
        </>
      ) : null}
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
  const [viewing, setViewing] = useState<string | null>(null);
  const [viewed, setViewed] = useState<ViewAsResponse | null>(null);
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

  /**

   * Open a read-only view of one teacher's own screens.

   *

   * No session change: the administrator stays themselves throughout, which is

   * what makes this different from logging in as the teacher. The server

   * records every call, because the person being read cannot see it happening.

   */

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


  /** Give one teacher a different daily allowance, or clear the override. */


  const setAiLimit = async (teacher: Teacher, dailyLimit: number | null): Promise<void> => {


    setBusy(true);


    setError(null);


    try {


      await api.patch(`/api/admin/teachers/${teacher.id}/ai-limit`, { dailyLimit });


      await load();


      setNotice(


        dailyLimit === null


          ? 'That teacher now follows the school limit.'


          : `That teacher may now make ${dailyLimit} AI requests a day.`,


      );


    } catch (caught) {


      setError(caught instanceof Error ? caught.message : 'Could not change that limit.');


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
          {/* Every school on its first day has no teachers, and the column
              below would otherwise look broken rather than empty. */}
          {!loading && teachers.filter((t) => t.role === 'teacher').length === 0 ? (
            <Callout tone="info">
              No teachers yet — only your own account. Invite one with the button above, and you
              will be able to set a separate daily AI limit for them here.
            </Callout>
          ) : null}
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
                  <th scope="col">AI a day</th>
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
                      {/*
                        Only the owner may set this — it decides what the
                        school spends. An administrator sees the number but
                        gets no control, and the server refuses them anyway.
                      */}
                      {/*
                        Any MEMBER, not only a role of 'teacher'. The owner and
                        administrators generate lessons too, and their usage
                        counts against the same school total — gating this on
                        'teacher' meant a school with no teachers yet (which is
                        every school on its first day) saw a column it could
                        not use at all.
                      */}
                      {me?.membership.role === 'super_admin' && teacher.status === 'active' ? (
                        <TextField
                          label=""
                          type="number"
                          value={teacher.ai_daily_limit === null ? '' : String(teacher.ai_daily_limit)}
                          placeholder="school default"
                          onChange={(value) => {
                            const trimmed = value.trim();
                            void setAiLimit(teacher, trimmed === '' ? null : Number(trimmed));
                          }}
                          hint={teacher.ai_daily_limit === null ? 'Follows the school' : undefined}
                        />
                      ) : (
                        <span className="text-sm text-muted">
                          {teacher.ai_daily_limit ?? 'school default'}
                        </span>
                      )}
                    </td>
                    <td>
                      {/*
                        The icon the owner asked for. Only for an ACTIVE
                        teacher: there is nothing to look at on a pending
                        invitation, and the route refuses a non-teacher unless
                        the caller is the owner, so offering it would produce a
                        403 rather than a view.
                      */}
                      {teacher.status === 'active' && teacher.user_id ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={viewing === teacher.user_id}
                          onClick={() => void openViewAs(teacher)}
                          title={`See what ${teacher.invited_email ?? 'this teacher'} sees — read only`}
                        >
                          <span aria-hidden="true">◉</span> View as
                        </Button>
                      ) : null}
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

      <ViewAsDialog data={viewed} onClose={() => setViewed(null)} />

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
 * defined -- `GET /api/terms` and `POST /api/terms` had no caller at all.
 *
 * WHAT A TEACHER NEVER SEES. There is no term picker anywhere in the teacher's
 * interface, on purpose. A teacher recording Monday's result knows the date;
 * the school knows the terms. A dropdown would be one more thing to get wrong
 * on a Monday morning, and a wrong term is invisible until a report is read.
 */
function TermsPanel(): ReactNode {
  const [terms, setTerms] = useState<
    { id: string; name: string; start_date: string; end_date: string }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await api.get<{
        terms: { id: string; name: string; start_date: string; end_date: string }[];
      }>('/api/terms');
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
                </tr>
              </thead>
              <tbody>
                {terms.map((t) => (
                  <tr key={t.id}>
                    <td>{t.name}</td>
                    <td>{t.start_date}</td>
                    <td>{t.end_date}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-sm text-muted">
          A term cannot be edited or removed here yet: the API has no route for it, and changing a
          term&rsquo;s dates would move work that is already filed. Add the next one rather than
          stretching the last.
        </p>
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
