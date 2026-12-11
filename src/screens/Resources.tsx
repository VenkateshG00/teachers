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
import { GRADES, gradeLabel } from '../../shared/constants.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SelectField, SkeletonLines, TextField,
} from '../components/ui.js';
import { openPathFor } from './Resources-open.js';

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
  const [dikshaOpen, setDikshaOpen] = useState(false);
  const [removing, setRemoving] = useState<Resource | null>(null);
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
        <div className="row-wrap">
          <Button size="sm" variant="primary" onClick={() => setDikshaOpen(true)}>
            Find on DIKSHA
          </Button>
          <Button size="sm" onClick={() => setLinkOpen(true)}>
            Add a link
          </Button>
        </div>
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
                  {openPathFor(resource) ? (
                    <Button size="sm" onClick={() => navigate(openPathFor(resource)!)}>
                      Open
                    </Button>
                  ) : null}
                  {resource.mine ? (
                    <Button size="sm" variant="ghost" onClick={() => void toggleShare(resource)}>
                      {resource.shared ? 'Stop sharing' : 'Share with school'}
                    </Button>
                  ) : null}
                  {/*
                    There was no delete route at all, and the DIKSHA search
                    adds links in bulk — so the screen a school fills fastest
                    had unbounded, unremovable growth. Confirmed in place,
                    because a shared entry disappears for colleagues too.
                  */}
                  {resource.mine ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setRemoving(resource)}
                    >
                      Remove
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Dialog
        title="Move this out of the library?"
        open={removing !== null}
        onClose={() => setRemoving(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const target = removing;
                if (!target) return;
                setRemoving(null);
                void api
                  .delete(`/api/resources/${target.id}`)
                  .then(() => load())
                  .catch(() => setError('Could not remove that.'));
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        <p>
          {/*
            Since the trash (0030) this is reversible, and the sharing line is
            still true but for a new reason: trashing the library entry is how
            a teacher un-shares. The resource row survives, so restoring it
            restores the share as well.
          */}
          {removing?.shared
            ? 'This is shared with the school, so it disappears for your colleagues too. It goes to your trash — restore it within 7 days and the sharing comes back with it.'
            : 'This goes to your trash. You can restore it for 7 days, and anything it links to is not affected.'}
        </p>
      </Dialog>

      <DikshaDialog
        open={dikshaOpen}
        subjects={subjects}
        onClose={() => setDikshaOpen(false)}
        /*
         * Refreshes the library but does NOT close. Closing after the first
         * save meant a teacher could never take two results from one search —
         * and the "Saved" state on each row was unreachable because the dialog
         * had already gone.
         */
        onSaved={() => void load()}
      />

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

/* ========================================================================== */
/* DIKSHA                                                                      */
/* ========================================================================== */

interface DikshaItem {
  id: string;
  title: string;
  subject: string;
  grade: string;
  medium: string;
  board: string;
  licence: string;
  url: string;
}

/**
 * Finding state-board material on DIKSHA and saving a LINK to it.
 *
 * The important word is link. DIKSHA marks most of its content CC BY 4.0, but
 * the textbooks print "All rights reserved" and SCERT Telangana's own site says
 * use "as a part of digital content packages or software is strictly
 * prohibited" — which describes software like this. Those statements
 * contradict each other and only the department can settle it.
 *
 * Saving a title and a URL sidesteps the question entirely: the content stays
 * on DIKSHA's servers, DIKSHA serves it to the teacher, and no copy is ever
 * made. The dialog says so, because a teacher should understand what their
 * school is and is not holding.
 */
function DikshaDialog({
  open,
  subjects,
  onClose,
  onSaved,
}: {
  readonly open: boolean;
  readonly subjects: readonly { id: string; name: string }[];
  readonly onClose: () => void;
  readonly onSaved: () => void;
}): ReactNode {
  const [q, setQ] = useState('');
  const [grade, setGrade] = useState('');
  const [subject, setSubject] = useState('');
  const [medium, setMedium] = useState('English');
  const [items, setItems] = useState<DikshaItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Set<string>>(new Set());

  /*
   * Cleared on close. The component is mounted whether or not it is open (the
   * early return below is after the hooks), so without this, reopening showed
   * the previous search's results and "Saved" badges as though they were
   * current.
   */
  useEffect(() => {
    if (!open) {
      setItems(null);
      setSaved(new Set());
      setError(null);
    }
  }, [open]);

  if (!open) return null;

  const search = async (): Promise<void> => {
    setSearching(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (grade) params.set('grade', grade);
      if (subject) params.set('subject', subject);
      if (medium) params.set('medium', medium);
      const response = await api.get<{ items: DikshaItem[]; total: number }>(
        `/api/diksha/search?${params.toString()}`,
      );
      setItems(response.items);
      setTotal(response.total);
    } catch (caught) {
      // Cleared, or the previous results sit under the error looking current.
      setItems(null);
      setError(caught instanceof Error ? caught.message : 'Could not reach DIKSHA.');
    } finally {
      setSearching(false);
    }
  };

  const saveLink = async (item: DikshaItem): Promise<void> => {
    setSaving(item.id);
    setError(null);
    try {
      await api.post('/api/resources/link', {
        title: item.title.slice(0, 200),
        url: item.url,
        // The teacher's own subject is not known from a DIKSHA record, so this
        // is left for them to set in the library rather than guessed.
        subjectId: null,
        grade: item.grade.replace(/^Class\s*/i, '').slice(0, 20),
        /*
         * `LANGUAGES` is en | te | both, so Hindi cannot be expressed. Filing
         * it as English would surface Hindi material under the library's
         * English filter, so Hindi is not offered — better to lack the option
         * than to mislabel the row.
         */
        language: medium === 'Telugu' ? 'te' : 'en',
        notes: `From DIKSHA · ${item.board || 'board not stated'} · ${item.licence}`,
      });
      setSaved((previous) => new Set(previous).add(item.id));
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save that link.');
    } finally {
      setSaving(null);
    }
  };

  return (
    <Dialog title="Find on DIKSHA" open onClose={onClose}>
      <Callout tone="info">
        DIKSHA is the Government of India&rsquo;s school content platform. This saves a{' '}
        <strong>link</strong> — the material stays on DIKSHA and opens there, and nothing is
        copied into your school&rsquo;s library.
      </Callout>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      <TextField
        label="Search"
        value={q}
        onChange={setQ}
        placeholder="photosynthesis, fractions, …"
        hint="Leave empty to browse everything for a class and subject."
      />

      <div className="row-wrap">
        <SelectField
          label="Class"
          value={grade}
          options={[
            { value: '', label: 'Any class' },
            ...GRADES.map((g) => ({ value: g, label: gradeLabel(g) })),
          ]}
          onChange={setGrade}
        />
        <SelectField
          label="Subject"
          value={subject}
          options={[
            { value: '', label: 'Any subject' },
            // DIKSHA matches on its OWN subject names, not your workspace ids,
            // so these are sent as text.
            ...subjects.map((s) => ({ value: s.name, label: s.name })),
          ]}
          onChange={setSubject}
        />
        <SelectField
          label="Medium"
          value={medium}
          options={[
            { value: 'English', label: 'English' },
            { value: 'Telugu', label: 'Telugu' },
          ]}
          onChange={setMedium}
        />
      </div>

      <Button variant="primary" loading={searching} onClick={() => void search()}>
        Search DIKSHA
      </Button>

      {items === null ? null : items.length === 0 ? (
        <Callout tone="warning">
          Nothing matched. Try a different class, subject or medium — DIKSHA&rsquo;s coverage
          varies a lot between boards.
        </Callout>
      ) : (
        <>
          <p className="text-sm text-muted">
            {/* Says "first N", not "N of 27,645" — there is no paging, so
                advertising a total a teacher cannot reach is a promise the
                dialog does not keep. */}
            First {items.length} of {total.toLocaleString()} matches. Narrow the search to see
            different ones.
          </p>
          <ul className="plain-list">
            {items.map((item) => (
              <li key={item.id}>
                <div className="row-between">
                  <div>
                    <p className="topic-title">{item.title}</p>
                    <p className="text-sm text-muted">
                      {[item.grade, item.subject, item.medium, item.board]
                        .filter(Boolean)
                        .join(' · ')}
                      {item.licence ? ` · ${item.licence}` : ''}
                    </p>
                  </div>
                  <div className="row-wrap">
                    <a
                      className="btn btn-ghost btn-sm"
                      href={item.url}
                      target="_blank"
                      // `noopener` matters: the opened page would otherwise get
                      // a handle on this window through `window.opener`.
                      rel="noopener noreferrer"
                    >
                      Open
                    </a>
                    <Button
                      size="sm"
                      loading={saving === item.id}
                      disabled={saved.has(item.id)}
                      onClick={() => void saveLink(item)}
                    >
                      {saved.has(item.id) ? 'Saved' : 'Save link'}
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Dialog>
  );
}
