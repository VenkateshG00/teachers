/** School tasks: worksheet preparation, meetings, events and follow-ups. */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Button, Callout, Card, EmptyState, SelectField, SkeletonLines, TextField } from '../components/ui.js';
import { TASK_CATEGORIES } from '../../shared/api.js';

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
        notes: '',
      });
      setTitle('');
      setDueDate('');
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
              <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
                {open.map((task) => (
                  <li key={task.id} className="row" style={{ padding: 'var(--space-2) 0' }}>
                    <input
                      type="checkbox"
                      checked={task.completed}
                      onChange={() => void toggle(task)}
                      aria-label={`Mark "${task.title}" as done`}
                    />
                    <span className="grow">
                      {task.title}
                      <br />
                      <span className="text-sm text-muted">
                        {CATEGORY_LABELS[task.category] ?? task.category}
                        {task.due_date ? ` · due ${task.due_date}` : ''}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {done.length > 0 ? (
            <Card title={`Done (${done.length})`}>
              <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
                {done.slice(0, 20).map((task) => (
                  <li key={task.id} className="row" style={{ padding: 'var(--space-2) 0' }}>
                    <input
                      type="checkbox"
                      checked
                      onChange={() => void toggle(task)}
                      aria-label={`Mark "${task.title}" as not done`}
                    />
                    <span className="grow text-muted" style={{ textDecoration: 'line-through' }}>
                      {task.title}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}
