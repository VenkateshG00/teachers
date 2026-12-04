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
 * History is kept in React state and dies with the page -- nothing is stored
 * server-side, so ADR-005's "no conversation state to store" still holds.
 *
 * The last FOUR turns are now sent with each question, which that comment used
 * to rule out. Both of its reasons were real and are answered rather than
 * dismissed: the token cost is bounded in the schema (4 turns x 500
 * characters, about 500 tokens, arithmetic in `AiChatSchema`), and the
 * injection surface no longer grows with the conversation because it is capped
 * and every turn is fenced exactly like the question. What changed is that
 * without history a follow-up such as "why?" or "what about class 7?" was
 * simply answered wrongly, which cost a question out of the same allowance.
 */

import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent, ReactNode } from 'react';
import { api, newIdempotencyKey } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { CHAT_STYLES, CHAT_STYLE_LABELS } from '../../shared/constants.js';
import type { ChatStyle } from '../../shared/constants.js';

type Mode = 'teaching' | 'help';

/**
 * Mirrors the `.max()` bounds on `AiChatSchema.history`.
 *
 * The SERVER's limits are the real ones -- these only avoid sending a payload
 * that would be rejected. If the two ever drift, the schema wins and the
 * request 400s, which is the right way round.
 */
const HISTORY_TURNS = 4;
const HISTORY_CHARS = 500;

interface ChatPosition {
  x: number;
  y: number;
}

const DEFAULT_CHAT_POSITION: ChatPosition = { x: 1, y: 1 };
const CHAT_POSITION_KEY = 'lessonwell.chatPosition';
const DRAG_THRESHOLD = 6;
const CHAT_MOVE_KEYS: Readonly<Record<string, ChatPosition | undefined>> = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};

interface ChatDrag {
  id: number;
  origin: ChatPosition;
  startX: number;
  startY: number;
  travel: ChatPosition;
  moved: boolean;
}

function clampPosition({ x, y }: ChatPosition): ChatPosition {
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

function loadChatPosition(): ChatPosition {
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_POSITION_KEY) ?? 'null') as Partial<ChatPosition> | null;
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number' &&
        Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      return clampPosition({ x: saved.x, y: saved.y });
    }
  } catch {
    // Positioning still works for the current session when storage is unavailable.
  }
  return DEFAULT_CHAT_POSITION;
}

function getChatTravel(button: HTMLButtonElement): ChatPosition {
  const layer = button.parentElement!;
  return {
    x: Math.max(1, layer.clientWidth - button.offsetWidth),
    y: Math.max(1, layer.clientHeight - button.offsetHeight),
  };
}

function getDragPosition(drag: ChatDrag, event: PointerEvent<HTMLButtonElement>): ChatPosition {
  return clampPosition({
    x: drag.origin.x + (event.clientX - drag.startX) / drag.travel.x,
    y: drag.origin.y + (event.clientY - drag.startY) / drag.travel.y,
  });
}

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
    keywords: ['holiday', 'mark a holiday', 'no school', 'non-teaching'],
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
    keywords: ['class mode', 'projector', 'reveal', 'show the lesson', 'big screen'],
    question: 'How do I show a lesson on the projector?',
    answer:
      'Open the lesson and press "Class Mode". It shows one thing at a time in large type. Quiz answers are never on screen until you press "Reveal answer", so pupils cannot read ahead.',
  },
  {
    keywords: ['after class', 'result', 'record', 'score', 'how the class went'],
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
    // 'ai' alone matched inside "explain", "email" and "details".
    keywords: ['ai limit', 'daily limit', 'quota', 'assistant stopped', 'not working'],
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
    keywords: ['password', 'sign in', 'log in', 'login', 'my account'],
    question: 'How do I change my password?',
    answer:
      'Your settings, from the menu. If you cannot sign in at all, ask your school administrator — they can see your account and re-send an invitation.',
  },
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a question against the table above.
 *
 * WORD BOUNDARIES, not substrings. The first version used `includes()`, and
 * the keyword `ai` therefore matched inside expl**ai**n, em**ai**l, det**ai**ls
 * and ag**ai**n — so "How do I explain fractions to Class 5?", which is
 * verbatim one of the teaching-mode suggestion chips, returned a lecture about
 * the daily AI limit. Ten such collisions were found.
 *
 * It also now REFUSES rather than guessing on a single weak hit. The table's
 * premise is that its answers are exactly right; a confident wrong answer
 * about where a teacher's downloads are is worse than saying "I do not know".
 * So a match needs either two keywords or one multi-word phrase.
 */
function findHelp(question: string): string | null {
  const text = question.toLowerCase();
  let best: { score: number; phrase: boolean; answer: string } | null = null;

  for (const entry of HELP) {
    let score = 0;
    let phrase = false;
    for (const keyword of entry.keywords) {
      if (new RegExp(`\\b${escapeRegExp(keyword)}\\b`).test(text)) {
        score += 1;
        if (keyword.includes(' ')) phrase = true;
      }
    }
    if (score === 0) continue;
    const better = !best || score > best.score || (score === best.score && phrase && !best.phrase);
    if (better) best = { score, phrase, answer: entry.answer };
  }

  // One bare keyword is not enough to answer confidently.
  if (!best || (best.score < 2 && !best.phrase)) return null;
  return best.answer;
}

export function Chatbot(): ReactNode {
  const { phase, language, online } = useAppState();
  const [open, setOpen] = useState(false);
  // A fraction of the usable space follows the screen through resize and rotation.
  const [position, setPosition] = useState(loadChatPosition);
  const dragRef = useRef<ChatDrag | null>(null);
  const suppressClick = useRef(false);
  /*
   * Defaults to help when the AI cannot be reached, so an offline teacher's
   * first question is answered instead of failing. Previously the default was
   * always 'teaching', so they learned help existed only after a failure.
   */
  const [mode, setMode] = useState<Mode>('teaching');
  const [style, setStyle] = useState<ChatStyle>(language === 'te' ? 'both' : 'en');
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const bubbleRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const nextId = useRef(1);
  /*
   * One key per QUESTION, not per send. Minted inline, a retry of the same
   * question got a fresh key, so the replay branch never fired and a flaky
   * connection or a double-tap spent a second unit of a 25-a-day allowance.
   */
  const keyRef = useRef<{ question: string; key: string } | null>(null);
  /*
   * A ref, not the `busy` state, because `setBusy(true)` is asynchronous:
   * two clicks inside one React batch both read `busy === false` and both
   * send. The suggestion chips made that easy to do by accident.
   */
  const sending = useRef(false);

  /*
   * The help mode is supposed to work when a teacher is stuck — which includes
   * offline. Gating the whole widget on `phase === 'ready'` broke exactly that
   * case: a cold start with no network cannot reach /api/config, so the phase
   * becomes 'error' and the offline help table was unreachable. The one
   * scenario the comment promised was the one it failed.
   *
   * So: the widget appears for anything past loading and sign-in, and the
   * TEACHING mode is what requires a ready session, since only that spends
   * quota and needs a workspace.
   */
  const available = phase !== 'loading' && phase !== 'signed_out' && phase !== 'unconfigured';
  const canAskAi = phase === 'ready' && online;

  useEffect(() => {
    if (open) endRef.current?.scrollIntoView({ block: 'end' });
  }, [turns, open]);

  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  /*
   * Escape closes, and focus returns to the bubble.
   *
   * Deliberately NOT a focus trap, unlike `Dialog`: this is a non-modal
   * popover over a page that stays usable, so trapping would be wrong. But a
   * keyboard user still needs a way out, and without the restore, closing
   * drops focus to <body> and they lose their place.
   */
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpen(false);
        bubbleRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  if (!available) return null;

  // Follows the connection rather than being set once: a teacher who loses
  // signal mid-lesson should not have to notice and switch modes themselves.
  const effectiveMode: Mode = canAskAi ? mode : 'help';

  const say = (from: Turn['from'], text: string, local = false): void => {
    setTurns((previous) => [...previous, { id: nextId.current++, from, text, local }]);
  };

  const ask = async (text: string): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || sending.current) return;
    say('teacher', trimmed);
    setQuestion('');

    if (effectiveMode === 'help') {
      // No network, no model, no quota. Works offline.
      const answer = findHelp(trimmed);
      say(
        'assistant',
        answer ??
          'I do not have an answer for that one. Try asking about downloads, the timetable, Class Mode, the syllabus, or recording results after a class — or switch to "Teaching" to ask the AI.',
        true,
      );
      return;
    }

    /*
     * Computed once: the signature below and the request body must agree, or
     * the key would describe a request that was never sent.
     *
     * `local` turns are skipped -- a built-in help answer never went to a
     * model and is about the app, not teaching. The teacher's own just-sent
     * message is excluded because `say()` has already pushed it onto `turns`
     * and it travels as `question`.
     */
    const askHistory = turns
      .filter((t) => !t.local)
      .slice(-(HISTORY_TURNS + 1), -1)
      .map((t) => ({ role: t.from, text: t.text.slice(0, HISTORY_CHARS) }));

    sending.current = true;
    setBusy(true);
    /*
     * The key identifies the whole REQUEST, not just the question text.
     *
     * History is part of the request now, and the error path appends the
     * failure message to `turns` as an assistant turn -- so a retry after a
     * failure sends DIFFERENT history than the attempt it is retrying. Keyed
     * on the question alone, that reused the same key for a different request
     * and `app_ai_reserve` answered `key_reused`, permanently, for every
     * failed question. Keyed on both, an identical retry replays and a
     * genuinely different request gets its own key, which is what the key is
     * for.
     */
    const signature = `${trimmed}\u0000${askHistory.map((t) => `${t.role}:${t.text}`).join('\u0000')}`;
    if (keyRef.current?.question !== signature) {
      keyRef.current = { question: signature, key: newIdempotencyKey() };
    }
    try {
      const response = await api.post<{ answer: string }>('/api/ai/chat', {
        question: trimmed,
        style,
        /*
         * The last few turns, so a follow-up like "why?" or "what about class
         * 7?" means something.
         *
         * `local` turns are skipped: a built-in help answer never went to a
         * model and is about the app, not about teaching, so replaying it
         * would spend tokens on context the model cannot use. The teacher's
         * own just-sent message is excluded too -- `say()` has already added
         * it to `turns`, and it is the `question` field.
         */
        history: askHistory,
        idempotencyKey: keyRef.current.key,
      });
      // Only on success: a failed question keeps its key so a retry replays
      // instead of spending another unit.
      keyRef.current = null;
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
      sending.current = false;
      setBusy(false);
    }
  };

  const savePosition = (next: ChatPosition): void => {
    setPosition(next);
    try {
      localStorage.setItem(CHAT_POSITION_KEY, JSON.stringify(next));
    } catch {
      // The position is already updated in this tab.
    }
  };

  const startDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    dragRef.current = {
      id: event.pointerId,
      origin: position,
      startX: event.clientX,
      startY: event.clientY,
      travel: getChatTravel(event.currentTarget),
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD) return;
    drag.moved = true;
    setPosition(getDragPosition(drag, event));
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.moved) return;
    suppressClick.current = true;
    if (event.type === 'pointerup') savePosition(getDragPosition(drag, event));
    else setPosition(drag.origin);
  };

  const moveWithKeys = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Home') {
      event.preventDefault();
      savePosition(DEFAULT_CHAT_POSITION);
      return;
    }
    const direction = CHAT_MOVE_KEYS[event.key];
    if (!direction) return;
    event.preventDefault();
    const travel = getChatTravel(event.currentTarget);
    const step = event.shiftKey ? 72 : 24;
    savePosition(clampPosition({
      x: position.x + direction.x * step / travel.x,
      y: position.y + direction.y * step / travel.y,
    }));
  };

  return (
    <div
      className="chat-layer no-print"
      data-chat-side={position.y >= 0.5 ? 'above' : 'below'}
      style={{ '--chat-x': position.x, '--chat-y': position.y } as CSSProperties}
    >
      <button
        ref={bubbleRef}
        type="button"
        className="chat-bubble"
        aria-expanded={open}
        aria-controls={open ? 'chat-panel' : undefined}
        aria-label={open ? 'Close the assistant' : 'Ask the assistant'}
        aria-describedby="chat-move-instructions"
        title="Assistant · Drag to move"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onKeyDown={moveWithKeys}
        onClick={(event) => {
          if (!suppressClick.current || event.detail === 0) setOpen((value) => !value);
          suppressClick.current = false;
        }}
      >
        <span aria-hidden="true">{open ? '✕' : '✦'}</span>
      </button>
      <span id="chat-move-instructions" className="sr-only">
        Drag or use the arrow keys to move. Press Home to return to the lower corner.
      </span>
      {open ? (
        <section
          ref={panelRef}
          id="chat-panel"
          className="chat-panel"
          aria-label="Assistant"
          tabIndex={-1}
        >
          <header className="chat-head">
            <div>
              <p className="chat-title">Assistant</p>
              <p className="chat-subtitle">
                {effectiveMode === 'help' ? 'About using LessonWell' : 'About teaching'}
              </p>
            </div>
            <button
              type="button"
              className="chat-close"
              onClick={() => {
                setOpen(false);
                bubbleRef.current?.focus();
              }}
            >
              <span aria-hidden="true">✕</span>
              <span className="sr-only">Close</span>
            </button>
          </header>

          <div className="chat-controls">
            <div className="chat-modes" role="group" aria-label="What to ask about">
              <button
                type="button"
                className={`chat-mode ${effectiveMode === 'teaching' ? 'is-on' : ''}`}
                disabled={!canAskAi}
                title={canAskAi ? undefined : 'Needs a connection'}
                onClick={() => setMode('teaching')}
              >
                Teaching
              </button>
              <button
                type="button"
                className={`chat-mode ${effectiveMode === 'help' ? 'is-on' : ''}`}
                onClick={() => setMode('help')}
              >
                Using LessonWell
              </button>
            </div>

            {effectiveMode === 'teaching' ? (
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

          {/* Announced to a screen reader as answers arrive; without this the
              user gets silence after sending. */}
          <div className="chat-log" role="log" aria-live="polite" aria-busy={busy}>
            {turns.length === 0 ? (
              <div className="chat-empty">
                <p className="chat-greeting">
                  {effectiveMode === 'help'
                    ? 'Ask me how something works.'
                    : 'Ask me anything about teaching your class.'}
                </p>
                <p className="chat-hint">
                  You can type in English, Telugu or Tenglish.
                  {mode === 'teaching' ? ' This uses the school’s daily AI allowance.' : ''}
                </p>
                <div className="chat-chips">
                  {(effectiveMode === 'help'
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
                      disabled={busy}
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
              placeholder={effectiveMode === 'help' ? 'How do I…?' : 'Ask about teaching…'}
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
    </div>
  );
}
