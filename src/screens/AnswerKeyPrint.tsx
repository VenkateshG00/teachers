/**
 * The printable answer key: the teacher's own sheet, on its own route, so that
 * it can never come out of the printer with the pupils' worksheets.
 */

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Button, Callout, Loading } from '../components/ui.js';
import { Maths } from '../components/Maths.js';
import { loadAnswerKey } from './AnswerKeyPrint-load.js';
import type { AnswerKey } from './AnswerKeyPrint-load.js';
import type { BilingualText } from '../../shared/lesson.js';
import type { Language } from '../../shared/constants.js';

export function AnswerKeyPrintScreen({ quizId }: { quizId: string }): ReactNode {
  const [key, setKey] = useState<AnswerKey | null>(null);

  useEffect(() => {
    void loadAnswerKey(api.get, quizId).then(setKey);
  }, [quizId]);

  if (!key) return <Loading label="Preparing the answer key" />;
  if (key.kind === 'error') return <Callout tone="danger">{key.message}</Callout>;

  const { language } = key;

  return (
    <article className="print-sheet">
      <div className="row-wrap no-print">
        <Button variant="primary" onClick={() => window.print()}>
          Print answer key
        </Button>
        <Button variant="ghost" onClick={() => window.history.back()}>
          Back
        </Button>
      </div>

      <header className="print-head">
        <h1>{key.title}</h1>
        <p>
          <strong>Answer key — teacher’s copy. Do not hand out.</strong>
        </p>
      </header>

      {key.rows.map((row) => (
        <section key={row.number} className="print-section">
          <h2>
            Question {row.number} ({row.points} mark{row.points === 1 ? '' : 's'})
          </h2>
          <Text text={row.prompt} language={language} />
          {row.answer ? (
            <>
              <p>
                <strong>Answer</strong>
              </p>
              <Text text={row.answer} language={language} />
            </>
          ) : null}
          {row.criteria.length > 0 ? (
            <ul>
              {row.criteria.map((item, index) => (
                <li key={index}>
                  <Text text={item.criterion} language={language} /> ({item.maxPoints})
                </li>
              ))}
            </ul>
          ) : null}
          {row.rationale ? <Text text={row.rationale} language={language} /> : null}
        </section>
      ))}
    </article>
  );
}

function Text({ text, language }: { text: BilingualText; language: Language }): ReactNode {
  return (
    <>
      {language !== 'te' && text.en ? (
        <p lang="en">
          <Maths text={text.en} />
        </p>
      ) : null}
      {language !== 'en' && text.te ? <p lang="te">{text.te}</p> : null}
    </>
  );
}
