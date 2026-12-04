/**
 * First-run setup.
 *
 * Collects the minimum needed to make Today useful: name, language, and at least
 * one class. The timetable can be built here or imported later, because requiring
 * a full week's timetable before a teacher sees anything would be a poor first
 * five minutes.
 *
 * THE OFFICE GETS ONE STEP, NOT FOUR, and the reason is a bug rather than a
 * preference. An Administrator does not teach: they have no subjects, no classes
 * and no periods. The four-step flow asked them for all three, and step 3's
 * Continue is `disabled={!classSubjectId || !grade.trim()}` with no way past it
 * -- so a newly invited principal could only finish setting up their account by
 * INVENTING A CLASS they do not teach, which would then appear in the school's
 * data as if it were real. There was no skip, and `onboarded` is only set at the
 * end, so there was no way out either. This was found while splitting the
 * interfaces and would have met the school's first Administrator on day one.
 *
 * WHY A PASSWORD FIELD IS HERE AND NOT ONLY IN SETTINGS. Nothing on the path
 * from invitation to a usable account ever asked for one, and Settings is a
 * screen a newly invited teacher has no reason to open. So every sign-in was a
 * magic-link email round trip -- on a free Supabase project, over a slow
 * connection, before the first bell. This is the one moment the app has a
 * teacher's attention and an authenticated session at the same time, so it is
 * the right place to offer a password. It stays OPTIONAL: a teacher who ignores
 * it finishes setup exactly as before, and a password that cannot be saved is a
 * warning rather than a wall, because the account still works by emailed link.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { setPassword } from '../lib/auth.js';
import { useAppState } from '../lib/app-state.js';
import { Button, Callout, Card, SelectField, TextField } from '../components/ui.js';
import { LANGUAGES, LANGUAGE_LABELS, WEEKDAYS, WEEKDAY_LABELS } from '../../shared/constants.js';
import type { Language, Weekday } from '../../shared/constants.js';

interface Subject {
  id: string;
  name: string;
  code: string;
  visibility: 'private' | 'shared';
}

const TEACHER_STEPS = ['You', 'Subjects', 'A class', 'Timetable'] as const;
/** The office's whole setup: who you are, and in which language. */
const OFFICE_STEPS = ['You'] as const;

/*
 * Checked here so a short password produces a sentence instead of a provider
 * error. Supabase's own floor is six characters; the app has asked for eight
 * since the first build (`friendlyAuthMessage`, and the Settings field), so
 * eight is what this validates -- the stricter of the two, and the one the rest
 * of the app already tells teachers.
 */
const MIN_PASSWORD_LENGTH = 8;

export function OnboardingScreen(): ReactNode {
  const { me, refresh } = useAppState();
  /*
   * `admin` only, not `canAdminister`. The OWNER teaches as well as runs the
   * school, so they need the classes and the timetable like any other teacher;
   * it is the office that has neither.
   */
  const officeOnly = me?.membership.role === 'admin';
  const steps: readonly string[] = officeOnly ? OFFICE_STEPS : TEACHER_STEPS;
  // `me` is nullable here on purpose: onboarding can render before the profile
  // call settles, and every read below already has a fallback.
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState(me?.user.displayName ?? '');
  const [language, setLanguage] = useState<Language>(me?.user.preferredLanguage ?? 'en');

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  /** Separate from `error`: the profile saved, only the password did not. */
  const [passwordWarning, setPasswordWarning] = useState<string | null>(null);

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [customSubject, setCustomSubject] = useState('');

  const [classSubjectId, setClassSubjectId] = useState('');
  const [grade, setGrade] = useState('');
  const [section, setSection] = useState('');
  const [createdClassId, setCreatedClassId] = useState<string | null>(null);

  const [weekday, setWeekday] = useState<Weekday>('monday');
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('10:10');

  /*
   * Empty is the valid "no password" case, so these only speak once something
   * has been typed. `passwordUsable` is what the Continue button tests: it is
   * true for an empty field, which is how skipping stays possible.
   */
  const passwordTooShort = newPassword !== '' && newPassword.length < MIN_PASSWORD_LENGTH;
  const passwordMismatch = confirmPassword !== '' && confirmPassword !== newPassword;
  const passwordUsable =
    newPassword === '' || (!passwordTooShort && confirmPassword === newPassword);

  useEffect(() => {
    void api
      .get<{ subjects: Subject[] }>('/api/subjects')
      .then((data) => {
        setSubjects(data.subjects);
        setClassSubjectId((current) => current || (data.subjects[0]?.id ?? ''));
      })
      .catch(() => setError('Could not load the subject list.'));
  }, []);

  const addCustomSubject = async (): Promise<void> => {
    const name = customSubject.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      const code = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      const created = await api.post<{ subject: Subject }>('/api/subjects', {
        name,
        code: code || `subject-${Date.now()}`,
        nameTe: '',
        visibility: 'private',
        colour: '#1f5f4f',
      });
      setSubjects((current) => [...current, created.subject]);
      setClassSubjectId(created.subject.id);
      setCustomSubject('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not add that subject.');
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setPasswordWarning(null);
    try {
      await api.patch('/api/me', { displayName: displayName.trim(), preferredLanguage: language });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save your details.');
      setBusy(false);
      return;
    }

    /*
     * A second, independent attempt, and deliberately not inside the try above:
     * this one goes to Supabase Auth rather than to our own API, so it fails for
     * its own reasons and must not undo a saved profile or hold the teacher at
     * step 0. On failure the fields are cleared, so pressing Continue again
     * carries on without a password -- the account is still reachable by emailed
     * link, and Settings can set one later.
     */
    if (newPassword) {
      try {
        await setPassword(newPassword);
      } catch (caught) {
        setNewPassword('');
        setConfirmPassword('');
        setPasswordWarning(
          `${caught instanceof Error ? caught.message : 'That password could not be saved.'} Your name and language are saved. Continue, and sign in by emailed link until you set a password in Settings.`,
        );
        setBusy(false);
        return;
      }
    }

    try {
      // The office has nothing after this step. Finishing here is what makes
      // their account usable at all; see the note in the file header.
      if (officeOnly) {
        await api.patch('/api/me', { onboarded: true });
        await refresh();
        return;
      }
      setStep(1);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save your details.');
    } finally {
      setBusy(false);
    }
  };

  const createClass = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const subject = subjects.find((s) => s.id === classSubjectId);
      const created = await api.post<{ class: { id: string } }>('/api/classes', {
        subjectId: classSubjectId,
        name: `${subject?.name ?? 'Class'} ${grade}${section ? ` ${section}` : ''}`.trim().slice(0, 80),
        grade: grade.trim(),
        section: section.trim(),
      });
      setCreatedClassId(created.class.id);
      setStep(3);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create the class.');
    } finally {
      setBusy(false);
    }
  };

  const finish = async (addSlot: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (addSlot && createdClassId) {
        await api.post('/api/slots', {
          weekday,
          startTime,
          endTime,
          classId: createdClassId,
          subjectId: classSubjectId,
          periodLabel: 'Period 1',
          room: null,
          activeFrom: null,
          activeUntil: null,
        });
      }
      await api.patch('/api/me', { onboarded: true });
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not finish setup.');
      setBusy(false);
    }
  };

  return (
    <div className="onboarding stack">
      <div>
        <div className="step-dots" aria-hidden="true">
          {steps.map((label, index) => (
            <span
              key={label}
              className={`step-dot ${index === step ? 'step-dot-active' : ''} ${index < step ? 'step-dot-done' : ''}`}
            />
          ))}
        </div>
        <p className="text-sm text-muted">
          Step {step + 1} of {steps.length}: {steps[step]}
        </p>
      </div>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {step === 0 ? (
        <Card title="Welcome to LessonWell">
          <p className="text-muted">
            {officeOnly
              ? 'A couple of details, and the school office is ready. You can invite teachers and enter the timetable from there.'
              : 'A few details so your lessons and timetable are set up the way you teach.'}
          </p>
          <TextField
            label="Your name"
            value={displayName}
            onChange={setDisplayName}
            required
            placeholder="How your name appears in the app"
          />
          <SelectField
            label={
              officeOnly
                ? 'Preferred language'
                : 'Preferred language for lesson material'
            }
            value={language}
            onChange={(value) => setLanguage(value as Language)}
            options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
            hint={
              officeOnly
                ? undefined
                : 'You can choose a different language for any individual lesson.'
            }
          />
          <TextField
            label="Set a password (optional)"
            type="password"
            value={newPassword}
            onChange={setNewPassword}
            autoComplete="new-password"
            hint="Set one now and you can sign in tomorrow without waiting for an email. You can always add or change it later in Settings."
            error={passwordTooShort ? `Use at least ${MIN_PASSWORD_LENGTH} characters.` : undefined}
          />
          {newPassword ? (
            <TextField
              label="Type it again"
              type="password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              error={passwordMismatch ? 'These do not match.' : undefined}
            />
          ) : null}
          {passwordWarning ? <Callout tone="warning">{passwordWarning}</Callout> : null}
          <Button
            variant="primary"
            onClick={() => void saveProfile()}
            loading={busy}
            disabled={!displayName.trim() || !passwordUsable}
          >
            {officeOnly ? 'Open the school office' : 'Continue'}
          </Button>
        </Card>
      ) : null}

      {step === 1 ? (
        <Card title="Which subjects do you teach?">
          <p className="text-muted">
            Your school's subjects are listed below. If you teach something that is not here, add
            it — a subject you create works exactly like the others, everywhere in the app.
          </p>
          <ul>
            {subjects.map((subject) => (
              <li key={subject.id}>
                {subject.name}
                {subject.visibility === 'private' ? ' (yours)' : ''}
              </li>
            ))}
          </ul>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <div className="grow">
              <TextField
                label="Add your own subject"
                value={customSubject}
                onChange={setCustomSubject}
                placeholder="For example, Robotics Club"
              />
            </div>
            <Button onClick={() => void addCustomSubject()} loading={busy} disabled={!customSubject.trim()}>
              Add
            </Button>
          </div>
          <Button variant="primary" onClick={() => setStep(2)}>
            Continue
          </Button>
        </Card>
      ) : null}

      {step === 2 ? (
        <Card title="Add your first class">
          <SelectField
            label="Subject"
            value={classSubjectId}
            onChange={setClassSubjectId}
            options={subjects.map((s) => ({ value: s.id, label: s.name }))}
          />
          <div className="row">
            <div className="grow">
              <TextField label="Grade" value={grade} onChange={setGrade} required placeholder="6" />
            </div>
            <div className="grow">
              <TextField label="Section" value={section} onChange={setSection} placeholder="A" />
            </div>
          </div>
          <div className="row">
            <Button variant="ghost" onClick={() => setStep(1)}>
              Back
            </Button>
            <Button
              variant="primary"
              onClick={() => void createClass()}
              loading={busy}
              disabled={!classSubjectId || !grade.trim()}
            >
              Continue
            </Button>
          </div>
        </Card>
      ) : null}

      {step === 3 ? (
        <Card title="When do you teach it?">
          <p className="text-muted">
            Add one period now so Today has something to show. You can build the rest of your week,
            or import a timetable spreadsheet, from the Planner.
          </p>
          <SelectField
            label="Day"
            value={weekday}
            onChange={(value) => setWeekday(value as Weekday)}
            options={WEEKDAYS.map((d) => ({ value: d, label: WEEKDAY_LABELS[d] }))}
          />
          <div className="row">
            <div className="grow">
              <TextField label="Starts" type="time" value={startTime} onChange={setStartTime} />
            </div>
            <div className="grow">
              <TextField label="Ends" type="time" value={endTime} onChange={setEndTime} />
            </div>
          </div>
          <div className="row">
            <Button variant="ghost" onClick={() => void finish(false)} loading={busy}>
              Skip for now
            </Button>
            <Button variant="primary" onClick={() => void finish(true)} loading={busy}>
              Finish setup
            </Button>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
