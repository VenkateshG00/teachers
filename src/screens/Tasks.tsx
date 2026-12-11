/** School tasks: worksheet preparation, meetings, events and follow-ups. */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextArea, TextField } from '../components/ui.js';
import { TASK_CATEGORIES } from '../../shared/api.js';
import { LIMITS } from '../../shared/constants.js';
import { currentEndpoint, thisDevice } from './push-device.js';

interface Task {
  id: string;
  title: string;
  category: string;
  due_date: string | null;
  completed: boolean;
  notes: string;
  remind_at: string | null;
  reminder_sent_at: string | null;
}

/** For a `datetime-local` input: local wall-clock, no timezone suffix. */
function toLocalInputValue(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatReminder(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const CATEGORY_LABELS: Record<string, string> = {
  worksheet_prep: 'Worksheet preparation',
  marking: 'Marking',
  school_event: 'School event',
  meeting: 'Meeting',
  follow_up: 'Follow-up',
  other: 'Other',
};

export function TasksScreen(): ReactNode {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<string>('other');
  const [dueDate, setDueDate] = useState('');
  const [notes, setNotes] = useState('');
  const [detailsTask, setDetailsTask] = useState<Task | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await api.get<{ tasks: Task[] }>('/api/tasks?limit=100');
      setTasks(response.tasks);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load your tasks.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const add = async (): Promise<void> => {
    if (!title.trim()) return;
    setBusy(true);
    try {
      await api.post('/api/tasks', {
        title: title.trim(),
        category,
        dueDate: dueDate || null,
        classId: null,
        lessonId: null,
        notes: notes.trim(),
      });
      setTitle('');
      setDueDate('');
      setNotes('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not add the task.');
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (task: Task): Promise<void> => {
    // Optimistic: ticking a task should feel instant.
    setTasks((current) =>
      current.map((t) => (t.id === task.id ? { ...t, completed: !t.completed } : t)),
    );
    try {
      await api.patch(`/api/tasks/${task.id}`, { completed: !task.completed });
    } catch {
      await load();
    }
  };

  const open = tasks.filter((t) => !t.completed);
  const done = tasks.filter((t) => t.completed);

  const renderTask = (task: Task): ReactNode => (
    <li key={task.id} className="row task-row">
      <input
        type="checkbox"
        checked={task.completed}
        onChange={() => void toggle(task)}
        aria-label={`Mark "${task.title}" as ${task.completed ? 'not done' : 'done'}`}
      />
      <div className="grow">
        <span className={task.completed ? 'task-title-done text-muted' : undefined}>{task.title}</span>
        {!task.completed ? (
          <div className="text-sm text-muted">
            {CATEGORY_LABELS[task.category] ?? task.category}
            {task.due_date ? ` · due ${task.due_date}` : ''}
          </div>
        ) : null}
        {task.notes?.trim() ? (
          <details className="task-notes">
            <summary>Notes</summary>
            <p>{task.notes}</p>
          </details>
        ) : null}
        {!task.completed && task.remind_at && !task.reminder_sent_at ? (
          <div className="text-sm text-muted">Reminder: {formatReminder(task.remind_at)}</div>
        ) : null}
      </div>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Task details for ${task.title}`}
        onClick={() => setDetailsTask(task)}
      >
        Details
      </Button>
    </li>
  );

  return (
    <div className="stack">
      <h1>Tasks</h1>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      <Card title="Add a task">
        <TextField label="What needs doing?" value={title} onChange={setTitle} maxLength={200} />
        <div className="row">
          <div className="grow">
            <SelectField
              label="Category"
              value={category}
              onChange={setCategory}
              options={TASK_CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] ?? c }))}
            />
          </div>
          <div className="grow">
            <TextField label="Due" type="date" value={dueDate} onChange={setDueDate} />
          </div>
        </div>
        <TextArea label="Task notes (optional)" value={notes} onChange={setNotes} maxLength={LIMITS.noteChars} rows={2} />
        <Button variant="primary" onClick={() => void add()} loading={busy} disabled={!title.trim()}>
          Add task
        </Button>
      </Card>

      {loading ? (
        <Card>
          <SkeletonLines count={4} />
        </Card>
      ) : tasks.length === 0 ? (
        <EmptyState
          title="No tasks yet"
          body="Keep worksheet preparation, meetings and follow-ups here so they show up on Today when they are due."
          action={<span className="text-sm text-muted">Add your first task above.</span>}
        />
      ) : (
        <>
          <Card title={`To do (${open.length})`}>
            {open.length === 0 ? (
              <p className="text-muted">Everything is done.</p>
            ) : (
              <ul className="task-list">{open.map(renderTask)}</ul>
            )}
          </Card>

          {done.length > 0 ? (
            <Card title={`Done (${done.length})`}>
              <ul className="task-list">{done.slice(0, 20).map(renderTask)}</ul>
            </Card>
          ) : null}
        </>
      )}
      {detailsTask ? (
        <TaskDetailsDialog
          key={detailsTask.id}
          task={detailsTask}
          onClose={() => setDetailsTask(null)}
          onSaved={(saved) => {
            setTasks((current) => current.map((task) => task.id === detailsTask.id ? { ...task, ...saved } : task));
            setDetailsTask(null);
          }}
        />
      ) : null}
    </div>
  );
}

function TaskDetailsDialog({ task, onClose, onSaved }: {
  task: Task;
  onClose: () => void;
  onSaved: (saved: Pick<Task, 'notes' | 'remind_at' | 'reminder_sent_at'>) => void;
}): ReactNode {
  const [notes, setNotes] = useState(task.notes ?? '');
  const [reminder, setReminder] = useState(task.remind_at ? toLocalInputValue(task.remind_at) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Where the reminder would arrive. 'here' also covers "not known yet".
  const [push, setPush] = useState<'here' | 'elsewhere' | 'nowhere'>('here');

  useEffect(() => {
    Promise.all([
      api.get<{ available: boolean; subscriptions: { endpoint: string }[] }>('/api/push/status'),
      currentEndpoint(),
    ])
      .then(([status, endpoint]) => {
        if (!status.available || status.subscriptions.length === 0) setPush('nowhere');
        else setPush(thisDevice(status.subscriptions, endpoint) ? 'here' : 'elsewhere');
      })
      .catch(() => setPush('here')); // Unknown is not the same as "off"; do not warn on a guess.
  }, []);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      // An empty value clears the reminder; `new Date(local).toISOString()`
      // interprets the input in the device's own timezone, which this
      // single-school product treats as the school's -- see the plan note on
      // why a datetime-local field, not a second timezone picker.
      const remindAt = reminder ? new Date(reminder).toISOString() : null;
      const response = await api.patch<{ task: Task }>(`/api/tasks/${task.id}`, {
        notes: notes.trim(),
        remindAt,
      });
      onSaved({
        notes: response.task.notes,
        remind_at: response.task.remind_at,
        reminder_sent_at: response.task.reminder_sent_at,
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the task details.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={`Details for ${task.title}`}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>Save</Button>
        </>
      }
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}
      <TextArea label="Task notes" value={notes} onChange={setNotes} disabled={busy} maxLength={LIMITS.noteChars} rows={5} />
      <TextField
        label="Remind me at"
        type="datetime-local"
        value={reminder}
        onChange={setReminder}
        disabled={busy}
        hint={
          push === 'nowhere'
            ? 'Notifications are not turned on for any of your devices. Enable them in Settings first, or the reminder will not be delivered.'
            : push === 'elsewhere'
              ? 'This will arrive on your other devices, not this one. To get it here too, turn on reminders in Settings.'
              : 'Leave blank for no reminder. Fires once, as a push notification.'
        }
      />
      {reminder ? (
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setReminder('')}>
          Clear reminder
        </Button>
      ) : null}
    </Dialog>
  );
}
