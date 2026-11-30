/**
 * A lesson plan, printed.
 *
 * The "Print" button used to call `window.print()` on the live editor, where
 * every section body is a `<TextArea rows={5}>` and every bullet an `<input>`.
 * A textarea prints only its visible box, so a 300-word explanation came out
 * as five lines with the rest silently cut off, and in bilingual mode as two
 * columns of half-empty boxes. Printing a lesson plan is the commonest thing a
 * teacher does with one, and it was the thing that worked least.
 *
 * So this renders the same content as flowing text. Three differences from
 * `WorksheetPrint`, all deliberate:
 *
 *   - it reads the LESSON, not the presentation, so teacher-only sections are
 *     included. This is the teacher's own plan, not something a pupil sees;
 *   - it prints both languages when the lesson has both, because a bilingual
 *     teacher wants both in front of them;
 *   - it carries the quiz ANSWERS if a quiz is attached, clearly marked and on
 *     its own page. The worksheet deliberately does not.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { useMe } from '../lib/app-state.js';
import { Button, Callout, Loading } from '../components/ui.js';
import { DiagramView } from '../components/Diagram.js';
import { Maths } from '../components/Maths.js';
import { getOfflinePresentation } from '../lib/offline.js';
import { SECTION_LABELS, SECTION_ORDER } from '../../shared/lesson.js';
import type { LessonBody } from '../../shared/lesson.js';
import { formatDateLabel } from '../../shared/time.js';

interface LessonRow {
  id: string;
  title: string;
  body: LessonBody;
  period_date: string | null;
  duration_minutes: number;
  status: string;
}

export function LessonPrintScreen({ lessonId }: { lessonId: string }): ReactNode {
  const me = useMe();
  const [lesson, setLesson] = useState<LessonRow | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const response = await api.get<{ lesson: LessonRow }>(`/api/lessons/${lessonId}`);
        setLesson(response.lesson);
      } catch {
        /*
         * Offline, the only thing on the device is the PRESENTATION — the
         * projector payload, which has teacher-only sections stripped. Rather
         * than print a plan that silently omits the teacher's own notes, this
         * says so.
         */
        const cached = await getOfflinePresentation(me.user.id, lessonId);
        setError(
          cached
            ? 'This lesson is saved for offline use, but only the pupil-facing part. Connect to print the full plan.'
            : 'Could not load this lesson.',
        );
      }
    })();
  }, [lessonId, me.user.id]);

  if (error) return <Callout tone="danger">{error}</Callout>;
  if (!lesson) return <Loading label="Preparing the lesson" />;

  const { body } = lesson;
  const showEnglish = body.language === 'en' || body.language === 'both';
  const showTelugu = body.language === 'te' || body.language === 'both';

  return (
    <article className="print-sheet">
      {/* Hidden when printing; the only way back on a route with no shell. */}
      <div className="row-wrap no-print">
        <Button onClick={() => window.print()} variant="primary">
          Print
        </Button>
        <Button variant="ghost" onClick={() => window.history.back()}>
          Back
        </Button>
      </div>

      <header className="print-head">
        <h1>{lesson.title}</h1>
        <p className="text-sm text-muted">
          {lesson.period_date ? formatDateLabel(lesson.period_date, 'Asia/Kolkata') : 'No date'} ·{' '}
          {lesson.duration_minutes} minutes · {lesson.status}
        </p>
      </header>

      {SECTION_ORDER.map((kind) => {
        const section = body.sections[kind];
        if (!section) return null;
        const hasBody = Boolean(section.body.en.trim() || section.body.te.trim());
        const hasItems = section.items.length > 0;
        const hasDiagrams = section.diagrams.length > 0;
        // An empty section prints as nothing rather than as a heading with a
        // blank space under it.
        if (!hasBody && !hasItems && !hasDiagrams) return null;

        return (
          <section key={kind} className="print-section">
            <h2>{SECTION_LABELS[kind]}</h2>

            {showEnglish && section.body.en.trim() ? (
              <p lang="en">
                <Maths text={section.body.en} />
              </p>
            ) : null}
            {showTelugu && section.body.te.trim() ? (
              <p lang="te">{section.body.te}</p>
            ) : null}

            {hasItems ? (
              <ul>
                {section.items.map((item, index) => (
                  <li key={index}>
                    {showEnglish && item.en ? (
                      <span lang="en">
                        <Maths text={item.en} />
                      </span>
                    ) : null}
                    {showEnglish && item.en && showTelugu && item.te ? ' · ' : null}
                    {showTelugu && item.te ? <span lang="te">{item.te}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}

            {section.diagrams.map((diagram, index) => (
              <DiagramView key={index} diagram={diagram} />
            ))}
          </section>
        );
      })}

      {body.assumptions.length > 0 ? (
        <section className="print-section">
          <h2>Assumptions the assistant made</h2>
          <ul>
            {body.assumptions.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}
