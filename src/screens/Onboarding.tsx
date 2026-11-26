/**
 * First-run setup.
 *
 * Collects the minimum needed to make Today useful: name, language, and at least
 * one class. The timetable can be built here or imported later, because requiring
 * a full week's timetable before a teacher sees anything would be a poor first
 * five minutes.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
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

const STEPS = ['You', 'Subjects', 'A class', 'Timetable'] as const;

export function OnboardingScreen(): ReactNode {
  const { me, refresh } = useAppState();
  // `me` is nullable here on purpose: onboarding can render before the profile
  // call settles, and every read below already has a fallback.
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState(me?.user.displayName ?? '');
  const [language, setLanguage] = useState<Language>(me?.user.preferredLanguage ?? 'en');

  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [customSubject, setCustomSubject] = useState('');

  const [classSubjectId, setClassSubjectId] = useState('');
  const [grade, setGrade] = useState('');
  const [section, setSection] = useState('');
  const [createdClassId, setCreatedClassId] = useState<string | null>(null);

  const [weekday, setWeekday] = useState<Weekday>('monday');
  const [startTime, setStartTime] = useState('09:30');
  const [endTime, setEndTime] = useState('10:10');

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
    try {
      await api.patch('/api/me', { displayName: displayName.trim(), preferredLanguage: language });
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
          {STEPS.map((label, index) => (
            <span
              key={label}
              className={`step-dot ${index === step ? 'step-dot-active' : ''} ${index < step ? 'step-dot-done' : ''}`}
            />
          ))}
        </div>
        <p className="text-sm text-muted">
          Step {step + 1} of {STEPS.length}: {STEPS[step]}
        </p>
      </div>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {step === 0 ? (
        <Card title="Welcome to LessonWell">
          <p className="text-muted">
            A few details so your lessons and timetable are set up the way you teach.
          </p>
          <TextField
            label="Your name"
            value={displayName}
            onChange={setDisplayName}
            required
            placeholder="How your name appears in the app"
          />
          <SelectField
            label="Preferred language for lesson material"
            value={language}
            onChange={(value) => setLanguage(value as Language)}
            options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
            hint="You can choose a different language for any individual lesson."
          />
          <Button
            variant="primary"
            onClick={() => void saveProfile()}
            loading={busy}
            disabled={!displayName.trim()}
          >
            Continue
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
