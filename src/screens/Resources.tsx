/**
 * The resource library.
 *
 * Shows the teacher's own material plus anything a colleague has explicitly
 * shared. Sharing is per resource and reversible; the server enforces that a
 * share reaches only the named lesson or quiz, never class notes or results.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useNavigate } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';

interface Resource {
  id: string;
  kind: 'lesson' | 'quiz' | 'worksheet' | 'link' | 'file';
  title: string;
  url: string | null;
  lesson_id: string | null;
  quiz_id: string | null;
  subject_id: string | null;
  grade: string;
  language: string;
  notes: string;
  shared: boolean;
  mine: boolean;
}

export function ResourcesScreen(): ReactNode {
  const navigate = useNavigate();
  const [resources, setResources] = useState<Resource[]>([]);
  const [subjects, setSubjects] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<'mine' | 'all'>('all');
  const [subjectFilter, setSubjectFilter] = useState('');
  const [search, setSearch] = useState('');
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkTitle, setLinkTitle] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ scope, limit: '100' });
      if (subjectFilter) params.set('subjectId', subjectFilter);
      if (search.trim()) params.set('search', search.trim());

      const [list, subjectList] = await Promise.all([
        api.get<{ resources: Resource[] }>(`/api/resources?${params.toString()}`),
        api.get<{ subjects: { id: string; name: string }[] }>('/api/subjects'),
      ]);
      setResources(list.resources);
      setSubjects(subjectList.subjects);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the library.');
    } finally {
      setLoading(false);
    }
  }, [scope, subjectFilter, search]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleShare = async (resource: Resource): Promise<void> => {
    try {
      if (resource.shared) await api.delete(`/api/resources/${resource.id}/share`);
      else await api.post(`/api/resources/${resource.id}/share`, {});
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not change sharing.');
    }
  };

  const addLink = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.post('/api/resources/link', {
        title: linkTitle.trim(),
        url: linkUrl.trim(),
        subjectId: subjectFilter || null,
        grade: '',
        language: 'en',
        notes: '',
      });
      setLinkOpen(false);
      setLinkTitle('');
      setLinkUrl('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the link.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="row-between">
        <h1>Resources</h1>
        <Button size="sm" onClick={() => setLinkOpen(true)}>
          Add a link
        </Button>
      </div>

      <Card>
        <div className="row-wrap">
          <div style={{ minWidth: 180 }}>
            <SelectField
              label="Show"
              value={scope}
              onChange={(value) => setScope(value as 'mine' | 'all')}
              options={[
                { value: 'all', label: 'Mine and shared' },
                { value: 'mine', label: 'Only mine' },
              ]}
            />
          </div>
          <div style={{ minWidth: 180 }}>
            <SelectField
              label="Subject"
              value={subjectFilter}
              onChange={setSubjectFilter}
              options={subjects.map((s) => ({ value: s.id, label: s.name }))}
              placeholder="All subjects"
            />
          </div>
          <div className="grow" style={{ minWidth: 200 }}>
            <TextField label="Search" value={search} onChange={setSearch} placeholder="Title" />
          </div>
        </div>
      </Card>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {loading ? (
        <Card>
          <SkeletonLines count={4} />
        </Card>
      ) : resources.length === 0 ? (
        <EmptyState
          title="The library is empty"
          body="Approved lessons and quizzes you publish appear here, along with anything a colleague shares with the school. You can also save useful links."
          action={
            <Button variant="primary" onClick={() => navigate('/assistant')}>
              Create a lesson
            </Button>
          }
        />
      ) : (
        <Card>
          <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
            {resources.map((resource) => (
              <li
                key={resource.id}
                className="row-between"
                style={{ padding: 'var(--space-3) 0', borderBottom: '1px solid var(--c-border)' }}
              >
                <div className="grow">
                  <strong>{resource.title}</strong>
                  <br />
                  <span className="text-sm text-muted">
                    {resource.kind}
                    {resource.grade ? ` · Grade ${resource.grade}` : ''}
                    {resource.mine ? '' : ' · shared by a colleague'}
                  </span>
                </div>
                <div className="row-wrap">
                  {resource.shared ? <Badge tone="info">Shared</Badge> : null}
                  {resource.kind === 'link' && resource.url ? (
                    <a
                      className="btn btn-ghost btn-sm"
                      href={resource.url}
                      target="_blank"
                      // noopener is what stops the opened page reaching back
                      // through window.opener.
                      rel="noopener noreferrer"
                    >
                      Open link
                    </a>
                  ) : null}
                  {resource.lesson_id ? (
                    <Button size="sm" onClick={() => navigate(`/lessons/${resource.lesson_id}`)}>
                      Open
                    </Button>
                  ) : null}
                  {resource.mine ? (
                    <Button size="sm" variant="ghost" onClick={() => void toggleShare(resource)}>
                      {resource.shared ? 'Stop sharing' : 'Share with school'}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Dialog
        title="Add a link"
        open={linkOpen}
        onClose={() => setLinkOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setLinkOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              onClick={() => void addLink()}
              disabled={!linkTitle.trim() || !linkUrl.trim()}
            >
              Save link
            </Button>
          </>
        }
      >
        <TextField label="Title" value={linkTitle} onChange={setLinkTitle} maxLength={200} />
        <TextField
          label="Web address"
          value={linkUrl}
          onChange={setLinkUrl}
          placeholder="https://"
          hint="Only http and https links can be saved."
        />
      </Dialog>
    </div>
  );
}
