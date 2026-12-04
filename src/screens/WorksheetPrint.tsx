/**
 * The printable pupil worksheet.
 *
 * It renders the PRESENTATION payload, which has no answers in it — the same
 * object Class Mode uses. The answer key is a separate, clearly marked page that
 * only prints when the teacher asks for it, so a stack of worksheets handed to a
 * class cannot carry the answers by accident.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useMe } from '../lib/app-state.js';
import { Button, Callout, Loading } from '../components/ui.js';
import { DiagramView } from '../components/Diagram.js';
import { getOfflinePresentation } from '../lib/offline.js';
import type { PresentationLesson } from '../../shared/present.js';
import { SECTION_LABELS } from '../../shared/lesson.js';

export function WorksheetPrintScreen({ lessonId }: { lessonId: string }): ReactNode {
  const me = useMe();
  const [lesson, setLesson] = useState<PresentationLesson | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const response = await api.get<{ presentation: PresentationLesson }>(
          `/api/lessons/${lessonId}/presentation`,
        );
        setLesson(response.presentation);
      } catch (caught) {
        const cached = await getOfflinePresentation(me.user.id, lessonId);
        if (cached) setLesson(cached);
        // A worksheet goes into thirty pairs of hands, so an unapproved lesson
        // is refused here too. Name the reason rather than blaming the network.
        else if (caught instanceof ApiClientError && caught.code === 'lesson_not_approved') {
          setError(caught.message);
        } else setError('Could not load this worksheet.');
      }
    })();
  }, [lessonId, me.user.id]);

  if (error) return <Callout tone="danger">{error}</Callout>;
  if (!lesson) return <Loading label="Preparing the worksheet" />;

  // Only the sections a pupil should receive. `practice` is the worksheet proper.
  const practice = lesson.sections.find((s) => s.kind === 'practice');
  const explanation = lesson.sections.find((s) => s.kind === 'explanation');

  return (
    <div className="print-sheet">
      <div className="no-print row-wrap" style={{ marginBottom: 'var(--space-4)' }}>
        <Button variant="primary" onClick={() => window.print()}>
          Print this worksheet
        </Button>
        <span className="text-sm text-muted">
          This page contains no answers. Print the answer key separately from the lesson editor.
        </span>
      </div>

      <div className="print-header print-only">
        <span>{lesson.title}</span>
        <span>Name: ____________________ Date: ____________</span>
      </div>

      <h1>{lesson.title}</h1>

      {explanation ? (
        <section>
          <h2>{SECTION_LABELS.explanation}</h2>
          {explanation.body.en ? <p lang="en">{explanation.body.en}</p> : null}
          {explanation.body.te ? <p lang="te">{explanation.body.te}</p> : null}
          {explanation.diagrams.map((diagram, i) => (
            <DiagramView key={i} diagram={diagram} />
          ))}
        </section>
      ) : null}

      {practice ? (
        <section>
          <h2>{SECTION_LABELS.practice}</h2>
          {practice.body.en ? <p lang="en">{practice.body.en}</p> : null}
          {practice.body.te ? <p lang="te">{practice.body.te}</p> : null}
          <ol>
            {practice.items.map((item, index) => (
              <li key={index}>
                {item.en ? <span lang="en">{item.en}</span> : null}
                {item.en && item.te ? <br /> : null}
                {item.te ? <span lang="te">{item.te}</span> : null}
                {/* Room to write, which a printed worksheet needs. */}
                <span className="answer-space print-only" aria-hidden="true" />
              </li>
            ))}
          </ol>
          {practice.diagrams.map((diagram, i) => (
            <DiagramView key={i} diagram={diagram} />
          ))}
        </section>
      ) : (
        <Callout tone="info">
          This lesson has no practice section yet, so there is nothing to print as a worksheet.
        </Callout>
      )}

      <div className="print-footer print-only">{lesson.title} — worksheet</div>
    </div>
  );
}
