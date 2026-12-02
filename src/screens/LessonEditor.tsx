/**
 * The lesson editor.
 *
 * Two behaviours matter most here, both from the brief:
 *
 *  - SECTIONAL REGENERATION preserves edits elsewhere. The regenerate button sends
 *    one section key; the response contains one section; only that key is written
 *    into local state. The other sections are never part of the round trip, so a
 *    teacher's rewritten explanation cannot be lost by regenerating practice.
 *
 *  - SAVE STATUS IS ALWAYS VISIBLE and honest. The editor tracks `unsaved`,
 *    `saving`, `saved` and `error`, and a version conflict is reported as a
 *    conflict rather than silently overwriting whatever was saved first.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError, newIdempotencyKey } from '../lib/api.js';
import { Attachments } from '../components/Attachments.js';
import { useAppState, useMe } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, SaveStatus, SelectField, SkeletonLines, TextArea, TextField,
} from '../components/ui.js';
import type { SaveState } from '../components/ui.js';
import { DiagramView } from '../components/Diagram.js';
import {
  SECTION_ORDER, SECTION_LABELS, SECTION_SPECS, LessonBodySchema, emptyLessonBody, markEdited,
} from '../../shared/lesson.js';
import type { LessonBody, LessonSection, SectionKind } from '../../shared/lesson.js';
import { LANGUAGES, LANGUAGE_LABELS } from '../../shared/constants.js';
import type { Language } from '../../shared/constants.js';
import { saveForOffline, isDownloaded, removeDownload } from '../lib/offline.js';
import type { PresentationLesson } from '../../shared/present.js';

interface LessonRow {
  id: string;
  title: string;
  subject_id: string;
  class_id: string | null;
  topic_id: string | null;
  period_key: string | null;
  period_date: string | null;
  duration_minutes: number;
  body: unknown;
  status: 'draft' | 'approved' | 'archived';
  version: number;
}

export function LessonEditorScreen({ lessonId }: { lessonId: string }): ReactNode {
  const { online } = useAppState();
  const me = useMe();
  const navigate = useNavigate();

  const [lesson, setLesson] = useState<LessonRow | null>(null);
  const [body, setBody] = useState<LessonBody>(() => emptyLessonBody('en'));
  const [title, setTitle] = useState('');
  const [version, setVersion] = useState(0);
  const [status, setStatus] = useState<'draft' | 'approved' | 'archived'>('draft');
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewLanguage, setViewLanguage] = useState<Language>('both');
  const [regenerating, setRegenerating] = useState<SectionKind | null>(null);
  const [regenerateTarget, setRegenerateTarget] = useState<SectionKind | null>(null);
  const [instruction, setInstruction] = useState('');
  /*
   * One key per logical rewrite, minted when the dialog opens and rotated only
   * after success. Calling newIdempotencyKey() inside regenerate() meant every
   * press was a distinct request, so retrying after a timeout spent a second
   * unit of a daily allowance that may be as small as 20.
   */
  const [regenerateKey, setRegenerateKey] = useState(newIdempotencyKey);
  const [downloaded, setDownloaded] = useState(false);
  /*
   * True when this lesson belongs to a colleague and was reached through the
   * library. The Worker returns a SANITISED body in that case (teacher-only
   * sections stripped in SQL) and will refuse any write, because RLS makes
   * updates owner-only. Rendering it as editable meant a teacher could spend
   * time on it and then lose the work to a bare "not found".
   */
  const [isShared, setIsShared] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // A ref, so the unload guard always sees the latest value without re-binding.
  const dirtyRef = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await api.get<{ lesson: LessonRow; shared?: boolean }>(
        `/api/lessons/${lessonId}`,
      );
      setIsShared(Boolean(response.shared));
      setLesson(response.lesson);
      setTitle(response.lesson.title);
      setVersion(response.lesson.version);
      setStatus(response.lesson.status);

      const parsed = LessonBodySchema.safeParse(response.lesson.body);
      if (parsed.success) {
        setBody(parsed.data);
        setViewLanguage(parsed.data.language);
      } else {
        // A stored body that fails validation is a real problem, but the teacher
        // should still see their title and be able to start again rather than
        // meeting a blank error page.
        setBody(emptyLessonBody('en'));
        setLoadError('This lesson could not be read fully. Its sections may need rewriting.');
      }
      setDownloaded(await isDownloaded(me.user.id, lessonId));
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : 'Could not open the lesson.');
    } finally {
      setLoading(false);
    }
  }, [lessonId, me.user.id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Warns before leaving with unsaved work. */
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!dirtyRef.current) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    setSaveState('unsaved');
  }, []);

  const updateSection = useCallback(
    (kind: SectionKind, update: (section: LessonSection) => LessonSection) => {
      setBody((current) => {
        const existing = current.sections[kind];
        if (!existing) return current;
        return {
          ...current,
          // Only this key is replaced; every other section object is reused by
          // reference, which is the same guarantee the server side relies on.
          sections: { ...current.sections, [kind]: markEdited(update(existing)) },
        };
      });
      markDirty();
    },
    [markDirty],
  );

  const save = useCallback(
    async (nextStatus?: 'draft' | 'approved'): Promise<void> => {
      setSaveState('saving');
      setSaveError(undefined);
      try {
        const response = await api.patch<{ lesson: LessonRow }>(`/api/lessons/${lessonId}`, {
          title: title.trim(),
          body,
          ...(nextStatus ? { status: nextStatus } : {}),
          expectedVersion: version,
        });
        setVersion(response.lesson.version);
        setStatus(response.lesson.status);
        dirtyRef.current = false;
        setSaveState('saved');
      } catch (caught) {
        setSaveState('error');
        if (caught instanceof ApiClientError && caught.code === 'conflict') {
          setSaveError('This lesson changed elsewhere. Reload to see the newer version.');
        } else if (caught instanceof ApiClientError && caught.code === 'offline') {
          setSaveError('You are offline. Your changes are still here; save again when you reconnect.');
        } else {
          setSaveError(caught instanceof Error ? caught.message : 'Could not save.');
        }
      }
    },
    [lessonId, title, body, version],
  );

  /**
   * Regenerate one section.
   *
   * Only `sections[section]` is replaced on success. This is the acceptance
   * criterion from the brief, and it is satisfied by construction rather than by
   * a merge: the response has no other section in it.
   */
  const regenerate = useCallback(
    async (section: SectionKind): Promise<void> => {
      setRegenerating(section);
      setNotice(null);
      try {
        const response = await api.post<{
          section: LessonSection;
          assumptions: string[];
        }>(
          '/api/ai/regenerate',
          {
            lessonId,
            section,
            language: body.language,
            instruction: instruction.trim(),
            idempotencyKey: regenerateKey,
          },
          { timeoutMs: 60_000 },
        );

        setBody((current) => ({
          ...current,
          sections: { ...current.sections, [section]: response.section },
          assumptions:
            response.assumptions.length > 0 ? response.assumptions : current.assumptions,
        }));
        markDirty();
        // Only a SUCCESSFUL rewrite starts a new logical request.
        setRegenerateKey(newIdempotencyKey());
        setNotice(`${SECTION_LABELS[section]} was rewritten. Your other sections are unchanged.`);
      } catch (caught) {
        setNotice(
          caught instanceof ApiClientError && caught.code === 'ai_quota_exhausted'
            ? "Today's AI allowance is used up. You can still edit this section yourself."
            : caught instanceof Error
              ? caught.message
              : 'Could not rewrite that section.',
        );
      } finally {
        setRegenerating(null);
        setRegenerateTarget(null);
        setInstruction('');
      }
    },
    [lessonId, body.language, instruction, regenerateKey, markDirty],
  );

  /** Put this lesson in the school library, so a colleague can find it. */
  const publish = async (): Promise<void> => {
    setPublishing(true);
    setNotice(null);
    try {
      await api.post('/api/resources/publish', {
        kind: 'lesson',
        id: lessonId,
        title: title.trim() || 'Untitled lesson',
      });
      setPublished(true);
      setNotice('Published. Colleagues can find it in Resources — share it from there.');
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : 'Could not publish that.');
    } finally {
      setPublishing(false);
    }
  };

  /** Save this lesson, its presentation and its quiz onto the device. */
  const download = async (): Promise<void> => {
    setDownloading(true);
    setNotice(null);
    try {
      const [presentation, quizzes] = await Promise.all([
        api.get<{ presentation: PresentationLesson }>(`/api/lessons/${lessonId}/presentation`),
        /*
         * Filtered BY LESSON in SQL. This used to fetch the teacher's 50 most
         * recently updated quizzes and take the first one, so the bundle stored
         * an unrelated quiz's presentation AND its answer key against this
         * lesson -- and in airplane mode Class Mode projected that quiz and
         * revealed those answers in front of a class.
         *
         * Asking the server for the right row is the fix. Picking from a page
         * client-side can only ever be right about the quizzes on that page.
         */
        api.get<{ quizzes: { id: string; title: string }[] }>(
          `/api/quizzes?scope=mine&lessonId=${lessonId}&limit=1`,
        ),
      ]);

      // No quiz for this lesson means no quiz in the bundle. Previously this
      // branch was unreachable, because some quiz was almost always returned.
      const linked = quizzes.quizzes[0] ?? null;
      let quizBundle = null;
      let answers = null;
      if (linked) {
        const [quizPresentation, quizAnswers] = await Promise.all([
          api.get<{ title: string; presentation: unknown }>(`/api/quizzes/${linked.id}/presentation`),
          api.get<{ answers: unknown[] }>(`/api/quizzes/${linked.id}/answers`).catch(() => null),
        ]);
        quizBundle = {
          id: linked.id,
          title: quizPresentation.title,
          presentation: quizPresentation.presentation as never,
        };
        answers = (quizAnswers?.answers ?? null) as never;
      }

      const ready = await saveForOffline(me.user.id, {
        lessonId,
        title: title.trim(),
        subjectName: '',
        periodDate: lesson?.period_date ?? null,
        presentation: presentation.presentation,
        quiz: quizBundle,
        answers,
      });

      setDownloaded(ready);
      setNotice(
        ready
          ? 'Ready offline. This lesson opens in Class Mode without a connection.'
          : 'The download did not complete. Try again when you have a steadier connection.',
      );
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : 'Could not save for offline use.');
    } finally {
      setDownloading(false);
    }
  };

  if (loading) {
    return (
      <div className="stack">
        <SkeletonLines count={2} />
        <Card>
          <SkeletonLines count={5} />
        </Card>
      </div>
    );
  }

  if (loadError && !lesson) {
    return (
      <div className="stack">
        <Callout tone="danger">{loadError}</Callout>
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-between">
        <div className="grow">
          <TextField
            label="Lesson title"
            value={title}
            disabled={isShared}
            onChange={(v) => {
              setTitle(v);
              markDirty();
            }}
          />
        </div>
      </div>

      {isShared ? (
        <Callout tone="info">
          This lesson was shared with you by a colleague. It is read-only, and the teacher
          notes and assessment guidance are not included — those stay with whoever wrote it.
          You can still teach from it in Class Mode or print it.
        </Callout>
      ) : null}

      <div className="row-between">
        <div className="row-wrap">
          <Badge tone={status === 'approved' ? 'success' : 'warning'}>
            {status === 'approved' ? 'Approved' : 'Draft'}
          </Badge>
          {isShared ? <Badge tone="info">Shared with you</Badge> : null}
          {downloaded ? <Badge tone="info">Ready offline</Badge> : null}
          {!isShared ? <SaveStatus state={saveState} error={saveError} /> : null}
        </div>
        <div className="row-wrap no-print">
          {!isShared ? (
            <>
              <Button size="sm" onClick={() => void save()} loading={saveState === 'saving'}>
                Save
              </Button>
              {status !== 'approved' ? (
                <Button size="sm" variant="primary" onClick={() => void save('approved')}>
                  Approve
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => void save('draft')}>
                  Return to draft
                </Button>
              )}
              {/*
                Both of these go through `/api/lessons/:id/presentation`, which
                refuses anything not approved. Disabled rather than hidden, so
                it is clear the action exists and what unlocks it.
              */}
              <Button
                size="sm"
                variant="ghost"
                disabled={status !== 'approved'}
                onClick={() => navigate(`/print/worksheet/${lessonId}`)}
              >
                Print worksheet
              </Button>
                {/*
                  Puts the lesson in the school library so a colleague teaching
                  the parallel section can find it. `POST /api/resources/publish`
                  has existed since the first build with NO caller, so Resources
                  promised "Approved lessons and quizzes you publish appear here"
                  while nothing could ever put one there — leaving the PRD's
                  central reuse problem unimplemented.

                  Only on an APPROVED lesson, because the route refuses a draft.
                */}
                <Button
                  size="sm"
                  variant="ghost"
                  loading={publishing}
                  disabled={published || status !== 'approved'}
                  onClick={() => void publish()}
                >
                  {published ? 'In the library' : 'Publish to library'}
                </Button>
            </>
          ) : null}
          {/*
            A shared lesson arrives with status 'approved' (see the shared
            branch of GET /api/lessons/:id), so this one condition covers both
            your own drafts and a colleague's published material.
          */}
          <Button
            size="sm"
            disabled={status !== 'approved'}
            onClick={() => navigate(`/class/${lessonId}`)}
          >
            Class Mode
          </Button>
          {status !== 'approved' ? (
            <span className="text-sm text-muted">
              Approve it to teach from it, print pupil worksheets, or save it for offline use.
            </span>
          ) : null}
            {/*
              The ONLY thing that ever sets `?lesson=`.
              The Assistant has always READ it and nothing ever SENT it — so
              every quiz had `lesson_id = null`, Class Mode's "Add quiz" found
              nothing and did nothing in front of a class, and an offline
              bundle never contained a quiz. One missing query parameter broke
              three features.
            */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                navigate(
                  `/assistant?mode=quiz&lesson=${lessonId}` +
                    (lesson?.subject_id ? `&subject=${lesson.subject_id}` : '') +
                    (lesson?.class_id ? `&class=${lesson.class_id}` : ''),
                )
              }
            >
              Make a quiz
            </Button>
            {/*
              A print VIEW, not `window.print()` on the editor. Printing the
              editor printed every section as a five-row textarea with the rest
              of the text cut off — the commonest thing a teacher does with a
              lesson was the thing that worked least.
            */}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => navigate(`/print/lesson/${lessonId}`)}
            >
            Print
          </Button>
        </div>
      </div>

      {loadError ? <Callout tone="warning">{loadError}</Callout> : null}
      {notice ? <Callout tone="info">{notice}</Callout> : null}

      {body.assumptions.length > 0 ? (
        <Callout tone="info">
          <strong>Assumptions recorded when this was drafted:</strong>
          <ul>
            {body.assumptions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </Callout>
      ) : null}

      {/*
        Files the lesson was built from: a worksheet PDF, a photo of the board.
        The attachment API has existed since the first build with no caller at
        all, so a teacher had no way to keep the material a lesson came from.

        It is a controlled component over `body.sources`, so an attachment is
        only REMEMBERED by the lesson once the lesson is saved -- markDirty()
        below is what makes the save button light up. `shared/present.ts` never
        emits `sources`, so none of this widens the Class Mode payload.
      */}
      {!isShared ? (
        <Attachments
          lessonId={lessonId}
          sources={body.sources}
          onChange={(sources) => {
            setBody((current) => ({ ...current, sources }));
            markDirty();
          }}
          disabled={status === 'archived'}
        />
      ) : null}

      <Card>
        <div className="row-between">
          <div style={{ minWidth: 200 }}>
            <SelectField
              label="Show"
              value={viewLanguage}
              onChange={(v) => setViewLanguage(v as Language)}
              options={LANGUAGES.map((l) => ({ value: l, label: LANGUAGE_LABELS[l] }))}
            />
          </div>
          <div className="no-print">
            <Button
              size="sm"
              variant={downloaded ? 'ghost' : 'secondary'}
              loading={downloading}
              onClick={() => {
                if (downloaded) {
                  void removeDownload(me.user.id, lessonId).then(() => {
                    setDownloaded(false);
                    setNotice('Removed from this device.');
                  });
                } else {
                  void download();
                }
              }}
              /*
               * An unapproved lesson cannot be downloaded, because the download
               * fetches the presentation and that is now refused. Removing an
               * existing download stays available whatever the status: a
               * lesson returned to draft after being saved to a device should
               * still be removable from it.
               */
              disabled={(!online && !downloaded) || (!downloaded && status !== 'approved')}
            >
              {downloaded ? 'Remove download' : 'Save for offline'}
            </Button>
          </div>
        </div>
      </Card>

      {SECTION_ORDER.map((kind) => {
        const section = body.sections[kind];
        if (!section) return null;
        return (
          <SectionEditor
            key={kind}
            kind={kind}
            section={section}
            viewLanguage={viewLanguage}
            busy={regenerating === kind}
            canRegenerate={online && !isShared}
            readOnly={isShared}
            onChange={(update) => updateSection(kind, update)}
            onRegenerate={() => setRegenerateTarget(kind)}
          />
        );
      })}

      <Dialog
        title={regenerateTarget ? `Rewrite ${SECTION_LABELS[regenerateTarget]}` : 'Rewrite section'}
        open={regenerateTarget !== null}
        onClose={() => setRegenerateTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRegenerateTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={regenerating !== null}
              onClick={() => regenerateTarget && void regenerate(regenerateTarget)}
            >
              Rewrite this section
            </Button>
          </>
        }
      >
        <p className="text-muted">
          Only this section will change. Everything you have written in the other sections stays
          exactly as it is.
        </p>
        <TextArea
          label="Anything specific? (optional)"
          value={instruction}
          onChange={setInstruction}
          rows={3}
          placeholder="For example: make the practice easier, or add a second worked example."
          maxLength={500}
        />
      </Dialog>
    </div>
  );
}

function SectionEditor({
  kind,
  section,
  viewLanguage,
  busy,
  canRegenerate,
  readOnly = false,
  onChange,
  onRegenerate,
}: {
  kind: SectionKind;
  section: LessonSection;
  viewLanguage: Language;
  busy: boolean;
  canRegenerate: boolean;
  /** A colleague's shared lesson: visible and projectable, never editable. */
  readOnly?: boolean;
  onChange: (update: (section: LessonSection) => LessonSection) => void;
  onRegenerate: () => void;
}): ReactNode {
  const spec = SECTION_SPECS[kind];
  const showEnglish = viewLanguage === 'en' || viewLanguage === 'both';
  const showTelugu = viewLanguage === 'te' || viewLanguage === 'both';

  return (
    <section className="section-editor">
      <header className="section-editor-header">
        <div className="row-wrap">
          <strong>{SECTION_LABELS[kind]}</strong>
          {spec.teacherOnly ? <Badge tone="neutral">Teacher only</Badge> : null}
          {section.origin === 'ai' ? <Badge tone="info">AI written</Badge> : null}
          {section.origin === 'ai_edited' ? <Badge tone="info">AI, you edited</Badge> : null}
        </div>
        {!readOnly ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={onRegenerate}
            loading={busy}
            disabled={!canRegenerate}
            title={canRegenerate ? undefined : 'Rewriting needs an internet connection'}
          >
            Rewrite
          </Button>
        ) : null}
      </header>

      <div className="section-editor-body">
        {spec.teacherOnly ? (
          <p className="text-sm text-muted">
            This section never appears in Class Mode or on a pupil worksheet.
          </p>
        ) : null}

        <div className="bilingual-pair">
          {showEnglish ? (
            <div>
              {viewLanguage === 'both' ? <p className="bilingual-column-label">English</p> : null}
              <TextArea
                label={`${SECTION_LABELS[kind]} (English)`}
                value={section.body.en}
                onChange={(value) =>
                  onChange((current) => ({ ...current, body: { ...current.body, en: value } }))
                }
                rows={5}
                lang="en"
                disabled={readOnly}
              />
            </div>
          ) : null}
          {showTelugu ? (
            <div>
              {viewLanguage === 'both' ? <p className="bilingual-column-label">తెలుగు</p> : null}
              <TextArea
                label={`${SECTION_LABELS[kind]} (Telugu)`}
                value={section.body.te}
                onChange={(value) =>
                  onChange((current) => ({ ...current, body: { ...current.body, te: value } }))
                }
                rows={5}
                lang="te"
                disabled={readOnly}
              />
            </div>
          ) : null}
        </div>

        {section.items.length > 0 ? (
          <div className="stack-sm">
            <p className="field-label">Points</p>
            {section.items.map((item, index) => (
              <div key={index} className="row" style={{ alignItems: 'flex-start' }}>
                {/*
                 * In 'both' mode BOTH languages get an input.
                 *
                 * This previously rendered `showTelugu && !showEnglish ? te : en`,
                 * and the default view is 'both' — where both flags are true, so
                 * the condition was false and only English was ever shown OR
                 * written. A teacher editing a bilingual lesson could not see or
                 * change the Telugu half of any objective or practice item, while
                 * Class Mode projected it to the class regardless.
                 */}
                <div className="grow bilingual-pair">
                  {showEnglish ? (
                    <input
                      className="input"
                      value={item.en}
                      lang="en"
                      disabled={readOnly}
                      aria-label={`Point ${index + 1}, English`}
                      placeholder={viewLanguage === 'both' ? 'English' : undefined}
                      onChange={(event) =>
                        onChange((current) => {
                          const items = [...current.items];
                          items[index] = { ...items[index]!, en: event.target.value };
                          return { ...current, items };
                        })
                      }
                    />
                  ) : null}
                  {showTelugu ? (
                    <input
                      className="input"
                      value={item.te}
                      lang="te"
                      disabled={readOnly}
                      aria-label={`Point ${index + 1}, Telugu`}
                      placeholder={viewLanguage === 'both' ? 'తెలుగు' : undefined}
                      onChange={(event) =>
                        onChange((current) => {
                          const items = [...current.items];
                          items[index] = { ...items[index]!, te: event.target.value };
                          return { ...current, items };
                        })
                      }
                    />
                  ) : null}
                </div>
                {!readOnly ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove point ${index + 1}`}
                    onClick={() =>
                      onChange((current) => ({
                        ...current,
                        items: current.items.filter((_, i) => i !== index),
                      }))
                    }
                  >
                    ✕
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}

        {!readOnly ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              onChange((current) => ({ ...current, items: [...current.items, { en: '', te: '' }] }))
            }
          >
            Add a point
          </Button>
        ) : null}

        {section.diagrams.map((diagram, index) => (
          <div key={index}>
            <DiagramView diagram={diagram} />
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                onChange((current) => ({
                  ...current,
                  diagrams: current.diagrams.filter((_, i) => i !== index),
                }))
              }
            >
              Remove this diagram
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
