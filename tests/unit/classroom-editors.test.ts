/**
 * The two editors' wiring: what leaving does, and what a save sets off.
 *
 * There is no DOM library here, so the screens run with React's hooks stood in
 * for (as in session.test.ts). The element tree is read to find a control and
 * call its handler; nothing is rendered.
 */

import { isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  const cells: unknown[] = [];
  let index = 0;
  let effects: (() => void)[] = [];
  const same = (a?: readonly unknown[], b?: readonly unknown[]): boolean =>
    !!a && !!b && a.every((value, i) => Object.is(value, b[i]));
  const memo = <T>(factory: () => T, deps: readonly unknown[]): T => {
    const i = index++;
    const cell = cells[i] as { value: T; deps: readonly unknown[] } | undefined;
    if (cell && same(cell.deps, deps)) return cell.value;
    const value = factory();
    cells[i] = { value, deps };
    return value;
  };
  return {
    reset: (): void => {
      cells.length = 0;
    },
    render: <T>(component: () => T): T => {
      index = 0;
      effects = [];
      const result = component();
      effects.forEach((effect) => effect());
      return result;
    },
    useState: <T>(initial: T | (() => T)) => {
      const i = index++;
      if (!(i in cells)) {
        cells[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const set = (next: T | ((current: T) => T)): void => {
        cells[i] = typeof next === 'function' ? (next as (c: T) => T)(cells[i] as T) : next;
      };
      return [cells[i] as T, set];
    },
    useRef: <T>(initial: T): { current: T } => {
      const i = index++;
      if (!(i in cells)) cells[i] = { current: initial };
      return cells[i] as { current: T };
    },
    useEffect: (effect: () => void, deps?: readonly unknown[]): void => {
      const i = index++;
      if (!same(cells[i] as readonly unknown[] | undefined, deps)) effects.push(effect);
      cells[i] = deps;
    },
    useCallback: <T>(callback: T, deps: readonly unknown[]): T => memo(() => callback, deps),
    useMemo: memo,
  };
});

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useCallback: hooks.useCallback,
  useMemo: hooks.useMemo,
}));

const world = vi.hoisted(() => ({
  guard: null as null | (() => boolean | Promise<boolean>),
  patches: [] as Record<string, unknown>[],
  /** When set, each PATCH waits for its entry here to be called. */
  held: null as null | (() => void)[],
  status: 'draft',
  refreshed: [] as string[],
  confirm: vi.fn((_message: string) => false),
}));

vi.mock('../../src/lib/router.js', () => ({
  useNavigate: () => () => {},
  useNavigationGuard: (guard: () => boolean | Promise<boolean>) => {
    world.guard = guard;
  },
  Link: () => null,
}));
vi.mock('../../src/lib/app-state.js', () => ({
  useAppState: () => ({ online: true }),
  useMe: () => ({ user: { id: 'teacher' } }),
}));
vi.mock('../../src/components/AiProviderPicker.js', () => ({
  AiProviderPicker: () => null,
  useAiProvider: () => ({ providers: [], provider: 'gemini', selectProvider: () => {} }),
}));
vi.mock('../../src/components/Attachments.js', () => ({ Attachments: () => null }));
vi.mock('../../src/lib/offline.js', () => ({
  isDownloaded: () => Promise.resolve(false),
  removeDownload: () => Promise.resolve(),
}));
vi.mock('../../src/screens/Downloads-sync.js', () => ({
  REFRESH_MESSAGES: {},
  saveDownload: vi.fn(),
  refreshAfterChange: (_get: unknown, _user: string, lessonId: string) => {
    world.refreshed.push(lessonId);
    return Promise.resolve('refreshed');
  },
}));
vi.mock('../../src/lib/api.js', async () => {
  const { emptyLessonBody } = await import('../../shared/lesson.js');
  const quizBody = {
    version: 1,
    language: 'en',
    instructions: { en: '', te: '' },
    questions: [
      { id: 'q1', type: 'oral', prompt: { en: 'Why?', te: '' }, choices: [], diagrams: [], points: 1 },
    ],
  };
  return {
    ApiClientError: class extends Error {},
    newIdempotencyKey: () => 'key',
    api: {
      get: (path: string) => {
        if (path.startsWith('/api/lessons/')) {
          const body = emptyLessonBody('en');
          return Promise.resolve({
            lesson: { id: 'l1', title: 'Old', body, status: world.status, version: 1 },
          });
        }
        if (path.startsWith('/api/quizzes/')) {
          return Promise.resolve({
            quiz: { title: 'Old', body: quizBody, status: 'draft', version: 1, lesson_id: 'l1' },
          });
        }
        return Promise.resolve({ quizzes: [] });
      },
      patch: async (_path: string, sent: Record<string, unknown>) => {
        world.patches.push(sent);
        const version = world.patches.length + 1;
        if (world.held) await new Promise<void>((resolve) => world.held!.push(resolve));
        const status = (sent.status as string | undefined) ?? world.status;
        world.status = status;
        const row = { title: sent.title, status, version };
        return { lesson: row, quiz: row };
      },
    },
  };
});

const { LessonEditorScreen } = await import('../../src/screens/LessonEditor.js');
const { QuizEditorScreen } = await import('../../src/screens/QuizEditor.js');

type Props = {
  children?: ReactNode;
  label?: string;
  onClick: () => void;
  onChange: (value: string) => void;
};

function find(node: ReactNode, match: (props: Props) => boolean): Props | null {
  if (Array.isArray(node)) {
    for (const child of node as ReactNode[]) {
      const found = find(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = (node as ReactElement<Props>).props;
  return match(props) ? props : find(props.children, match);
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function open(screen: () => ReactNode) {
  let tree = hooks.render(screen);
  const update = async (): Promise<void> => {
    await settle();
    tree = hooks.render(screen);
  };
  await update();
  await update();
  const control = (match: (props: Props) => boolean): Props => {
    const found = find(tree, match);
    if (!found) throw new Error('control not found');
    return found;
  };
  return {
    update,
    type: async (label: string, value: string) => {
      control((p) => p.label === label).onChange(value);
      await update();
    },
    press: async (text: string) => {
      control((p) => p.children === text).onClick();
      await update();
    },
  };
}

beforeEach(() => {
  hooks.reset();
  world.guard = null;
  world.patches = [];
  world.held = null;
  world.status = 'draft';
  world.refreshed = [];
  world.confirm.mockReset().mockReturnValue(false);
  vi.stubGlobal('window', {
    confirm: world.confirm,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
});

const lesson = () => open(() => LessonEditorScreen({ lessonId: 'l1' }));
const quiz = () => open(() => QuizEditorScreen({ quizId: 'z1' }));
const leave = async (): Promise<boolean> => world.guard!();

describe('leaving the lesson editor', () => {
  it('saves a draft, with what was typed', async () => {
    const editor = await lesson();
    await editor.type('Lesson title', 'New');

    expect(await leave()).toBe(true);
    expect(world.patches).toMatchObject([{ title: 'New' }]);
    expect(world.confirm).not.toHaveBeenCalled();
  });

  it.each([true, false])('never saves an approved lesson; it asks (%s)', async (go) => {
    world.status = 'approved';
    world.confirm.mockReturnValue(go);
    const editor = await lesson();
    await editor.type('Lesson title', 'Unreviewed');

    expect(await leave()).toBe(go);
    expect(world.patches).toEqual([]);
  });

  it('does not save what was typed after pressing Approve while that was in flight', async () => {
    const editor = await lesson();
    world.held = [];
    await editor.press('Approve');
    await editor.type('Lesson title', 'Typed since');
    const leaving = leave();
    world.held.shift()!();

    expect(await leaving).toBe(false);
    expect(world.patches).toHaveLength(1);
  });

  it('keeps typing done while a queued save waited, and sends the latest', async () => {
    const editor = await lesson();
    world.held = [];
    await editor.type('Lesson title', 'One');
    await editor.press('Save');
    await editor.press('Save');
    await editor.type('Lesson title', 'Two');
    world.held.shift()!();
    await editor.update();
    world.held.shift()!();
    await editor.update();

    // The queued save was pressed before "Two" was typed, so "Two" is still unsaved.
    expect(world.patches.map((p) => p.title)).toEqual(['One', 'One']);
    world.held = null;
    expect(await leave()).toBe(true);
    expect(world.patches.at(-1)).toMatchObject({ title: 'Two' });
  });
});

describe('after a save', () => {
  it('refreshes the downloaded lesson', async () => {
    const editor = await lesson();
    await editor.press('Save');
    expect(world.refreshed).toEqual(['l1']);
  });

  it('refreshes the download of the quiz’s lesson', async () => {
    const editor = await quiz();
    await editor.press('Save');
    expect(world.refreshed).toEqual(['l1']);
  });
});

describe('leaving the quiz editor', () => {
  it('is free when nothing changed', async () => {
    await quiz();
    expect(await leave()).toBe(true);
    expect(world.confirm).not.toHaveBeenCalled();
  });

  it.each([true, false])('asks about unsaved work and never saves it (%s)', async (go) => {
    world.confirm.mockReturnValue(go);
    const editor = await quiz();
    await editor.type('Quiz title', 'New');

    expect(await leave()).toBe(go);
    expect(world.patches).toEqual([]);
  });
});
