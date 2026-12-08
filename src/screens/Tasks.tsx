/** School tasks: worksheet preparation, meetings, events and follow-ups. */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextArea, TextField } from '../components/ui.js';
import { TASK_CATEGORIES } from '../../shared/api.js';
import { LIMITS } from '../../shared/constants.js';

interface Task {
  id: string;
  title: string;
  category: string;
  due_date: string | null;
  completed: boolean;
  notes: string;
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
  const [notesTask, setNotesTask] = useState<Task | null>(null);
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
      </div>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`${task.notes?.trim() ? 'Edit' : 'Add'} notes for ${task.title}`}
        onClick={() => setNotesTask(task)}
      >
        {task.notes?.trim() ? 'Edit notes' : 'Add notes'}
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
      {notesTask ? (
        <TaskNotesDialog
          key={notesTask.id}
          task={notesTask}
          onClose={() => setNotesTask(null)}
          onSaved={(notes) => {
            setTasks((current) => current.map((task) => task.id === notesTask.id ? { ...task, notes } : task));
            setNotesTask(null);
          }}
        />
      ) : null}
    </div>
  );
}

function TaskNotesDialog({ task, onClose, onSaved }: {
  task: Task;
  onClose: () => void;
  onSaved: (notes: string) => void;
}): ReactNode {
  const [notes, setNotes] = useState(task.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const response = await api.patch<{ task: Task }>(`/api/tasks/${task.id}`, { notes: notes.trim() });
      onSaved(response.task.notes);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the task notes.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={`Notes for ${task.title}`}
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>Save notes</Button>
        </>
      }
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}
      <TextArea label="Task notes" value={notes} onChange={setNotes} disabled={busy} maxLength={LIMITS.noteChars} rows={5} />
    </Dialog>
  );
}
