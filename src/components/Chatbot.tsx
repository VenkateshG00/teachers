/**
 * The floating assistant.
 *
 * Two modes, and the split is a cost decision as much as a product one:
 *
 *   HELP   answers questions about LessonWell itself from the table below.
 *          It never calls a model. So "where are my downloads?" works when the
 *          daily AI quota is spent, when the provider is down, and offline --
 *          which is exactly when a teacher is most likely to be stuck.
 *
 *   TEACHING  asks the model, through the same quota and idempotency as
 *          drafting a lesson. On a free tier the two spend one allowance, so a
 *          chatbot with its own budget would quietly take the assistant down
 *          for the whole school.
 *
 * The teacher may TYPE in English, Telugu or Tenglish in either mode. That
 * needs no setting: the model understands Tenglish input unprompted (measured
 * against gpt-oss-120b, 2026-11-30). The style picker controls only what comes
 * BACK, because that is the half that does not work by itself.
 *
 * History is kept in React state and dies with the page. Nothing is sent to the
 * server and nothing is stored: a growing transcript would multiply tokens
 * against an 8,000-per-minute ceiling, and every past turn replayed into a new
 * prompt is a prompt-injection surface that grows with the conversation.
 */

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, newIdempotencyKey } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { CHAT_STYLES, CHAT_STYLE_LABELS } from '../../shared/constants.js';
import type { ChatStyle } from '../../shared/constants.js';

type Mode = 'teaching' | 'help';

interface Turn {
  readonly id: number;
  readonly from: 'teacher' | 'assistant';
  readonly text: string;
  /** Set when the answer came from the built-in help rather than a model. */
  readonly local?: boolean;
}

/**
 * Built-in answers about the app.
 *
 * Deliberately a hand-written table rather than a search over documentation: a
 * teacher asks a handful of things, the answers must be exactly right, and a
 * wrong answer about where their downloads are is worse than no chatbot. Each
 * entry matches on any of its keywords.
 */
const HELP: readonly { keywords: readonly string[]; question: string; answer: string }[] = [
  {
    keywords: ['download', 'offline', 'no signal', 'airplane', 'internet'],
    question: 'How do I use a lesson with no internet?',
    answer:
      'Open the lesson and press "Save for offline". When it says "Ready offline" the lesson, its pictures and its quiz are on this device. Downloads lists everything saved, and you can remove any of them. You can hold up to 200 lessons at a time.',
  },
  {
    keywords: ['period', 'timetable', 'planner', 'add class', 'schedule'],
    question: 'How do I add a period to my timetable?',
    answer:
      'Planner → "Add a period". Choose the day, class, subject and times. It then repeats every week. To change one single day — a cancellation or a move — use "Change this period" on that day and pick "Just this day".',
  },
  {
    keywords: ['holiday', 'cancel', 'leave', 'no school'],
    question: 'How do I mark a holiday?',
    answer:
      'In Planner, press "Mark a holiday" on the day. A holiday or non-teaching day removes that day’s periods from the week and from Today. An event leaves the timetable as it is.',
  },
  {
    keywords: ['syllabus', 'topic', 'coverage', 'chapter', 'unit'],
    question: 'How does syllabus coverage work?',
    answer:
      'Syllabus holds the topics for each class. Tap a topic’s status to move it along: Not started → In progress → Taught. The percentage on Review is simply how many of your topics are marked Taught, so it fills in as you teach.',
  },
  {
    keywords: ['class mode', 'projector', 'board', 'screen', 'reveal', 'answer'],
    question: 'How do I show a lesson on the projector?',
    answer:
      'Open the lesson and press "Class Mode". It shows one thing at a time in large type. Quiz answers are never on screen until you press "Reveal answer", so pupils cannot read ahead.',
  },
  {
    keywords: ['after class', 'result', 'mark', 'record', 'score'],
    question: 'Where do I record how a class went?',
    answer:
      'After class — in the menu, or from the button at the end of Class Mode. Record what you covered, how the class did, and anything to teach again. Review is built entirely from what you put there.',
  },
  {
    keywords: ['quiz', 'worksheet', 'print', 'question'],
    question: 'How do I make a quiz or a worksheet?',
    answer:
      'Assistant → choose Quiz or Worksheet, pick the subject and topic, and it drafts one for you to edit. Printed worksheets never include the answer key; that stays with you.',
  },
  {
    keywords: ['ai', 'limit', 'quota', 'not working', 'stopped'],
    question: 'Why has the assistant stopped working?',
    answer:
      'The school has a daily limit on AI requests, because the service is free and the free allowance is shared. When it runs out the assistant pauses until tomorrow and everything else keeps working. Your administrator can see the usage in Administration.',
  },
  {
    keywords: ['telugu', 'language', 'tenglish', 'english'],
    question: 'Can I work in Telugu?',
    answer:
      'Yes. You can type your question in English, Telugu or Tenglish (Telugu written in English letters) and it will understand you. Use the picker above to choose which language the answers come back in.',
  },
  {
    keywords: ['password', 'sign in', 'login', 'account'],
    question: 'How do I change my password?',
    answer:
      'Your settings, from the menu. If you cannot sign in at all, ask your school administrator — they can see your account and re-send an invitation.',
  },
];

function findHelp(question: string): string | null {
  const text = question.toLowerCase();
  // Most keyword hits wins, so "offline quiz" prefers the download answer over
  // the quiz one only if it matches more of it.
  let best: { score: number; answer: string } | null = null;
  for (const entry of HELP) {
    const score = entry.keywords.filter((k) => text.includes(k)).length;
    if (score > 0 && (!best || score > best.score)) best = { score, answer: entry.answer };
  }
  return best?.answer ?? null;
}

export function Chatbot(): ReactNode {
  const { phase, language } = useAppState();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('teaching');
  const [style, setStyle] = useState<ChatStyle>(language === 'te' ? 'both' : 'en');
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const nextId = useRef(1);

  // Only for a signed-in teacher. On the sign-in screen there is nothing to ask
  // about and no quota to spend.
  const available = phase === 'ready';

  useEffect(() => {
    if (open) endRef.current?.scrollIntoView({ block: 'end' });
  }, [turns, open]);

  if (!available) return null;

  const say = (from: Turn['from'], text: string, local = false): void => {
    setTurns((previous) => [...previous, { id: nextId.current++, from, text, local }]);
  };

  const ask = async (text: string): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    say('teacher', trimmed);
    setQuestion('');

    if (mode === 'help') {
      // No network, no model, no quota. Works offline.
      const answer = findHelp(trimmed);
      say(
        'assistant',
        answer ??
          'I do not have an answer for that one. Try asking about downloads, the timetable, Class Mode, the syllabus, or recording results after a class — or switch to "About teaching" to ask the AI.',
        true,
      );
      return;
    }

    setBusy(true);
    try {
      const response = await api.post<{ answer: string }>('/api/ai/chat', {
        question: trimmed,
        style,
        idempotencyKey: newIdempotencyKey(),
      });
      say('assistant', response.answer);
    } catch (caught) {
      /*
       * A failure here is usually the daily limit, and a teacher should be told
       * what to do rather than shown an error code. The app-help mode still
       * works, so the message says so.
       */
      const message = caught instanceof Error ? caught.message : 'That did not work.';
      say('assistant', `${message}\n\n"Using LessonWell" still works — it does not use the AI.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="chat-bubble no-print"
        aria-expanded={open}
        aria-controls="chat-panel"
        onClick={() => setOpen((v) => !v)}
        title={open ? 'Close the assistant' : 'Ask the assistant'}
      >
        <span aria-hidden="true">{open ? '✕' : '✦'}</span>
        <span className="sr-only">{open ? 'Close the assistant' : 'Ask the assistant'}</span>
      </button>

      {open ? (
        <section id="chat-panel" className="chat-panel no-print" aria-label="Assistant">
          <header className="chat-head">
            <div>
              <p className="chat-title">Assistant</p>
              <p className="chat-subtitle">
                {mode === 'help' ? 'About using LessonWell' : 'About teaching'}
              </p>
            </div>
            <button type="button" className="chat-close" onClick={() => setOpen(false)}>
              <span aria-hidden="true">✕</span>
              <span className="sr-only">Close</span>
            </button>
          </header>

          <div className="chat-controls">
            <div className="chat-modes" role="group" aria-label="What to ask about">
              <button
                type="button"
                className={`chat-mode ${mode === 'teaching' ? 'is-on' : ''}`}
                onClick={() => setMode('teaching')}
              >
                Teaching
              </button>
              <button
                type="button"
                className={`chat-mode ${mode === 'help' ? 'is-on' : ''}`}
                onClick={() => setMode('help')}
              >
                Using LessonWell
              </button>
            </div>

            {mode === 'teaching' ? (
              <label className="chat-style">
                <span className="sr-only">Answer language</span>
                <select
                  value={style}
                  onChange={(event) => setStyle(event.target.value as ChatStyle)}
                >
                  {CHAT_STYLES.map((value) => (
                    <option key={value} value={value}>
                      {CHAT_STYLE_LABELS[value]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          <div className="chat-log">
            {turns.length === 0 ? (
              <div className="chat-empty">
                <p className="chat-greeting">
                  {mode === 'help'
                    ? 'Ask me how something works.'
                    : 'Ask me anything about teaching your class.'}
                </p>
                <p className="chat-hint">
                  You can type in English, Telugu or Tenglish.
                  {mode === 'teaching' ? ' This uses the school’s daily AI allowance.' : ''}
                </p>
                <div className="chat-chips">
                  {(mode === 'help'
                    ? HELP.slice(0, 4).map((h) => h.question)
                    : [
                        'How do I explain fractions to Class 5?',
                        'Give me a 5-minute warm-up for Class 7 science',
                        'Why do pupils confuse area and perimeter?',
                      ]
                  ).map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      className="chat-chip"
                      onClick={() => void ask(chip)}
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              turns.map((turn) => (
                <div key={turn.id} className={`chat-turn chat-turn-${turn.from}`}>
                  <p className="chat-text">{turn.text}</p>
                  {turn.local ? <p className="chat-meta">Answered without using the AI</p> : null}
                </div>
              ))
            )}
            {busy ? <p className="chat-thinking">Thinking…</p> : null}
            <div ref={endRef} />
          </div>

          <form
            className="chat-input"
            onSubmit={(event) => {
              event.preventDefault();
              void ask(question);
            }}
          >
            <input
              type="text"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              placeholder={mode === 'help' ? 'How do I…?' : 'Ask about teaching…'}
              aria-label="Your question"
              maxLength={1000}
            />
            <button type="submit" disabled={busy || !question.trim()}>
              <span aria-hidden="true">➤</span>
              <span className="sr-only">Send</span>
            </button>
          </form>
        </section>
      ) : null}
    </>
  );
}
