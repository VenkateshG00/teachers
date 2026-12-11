/**
 * The navigation guard: links, tabs and navigate() all go through `navigate`,
 * and Back arrives as a popstate after the browser has already moved.
 */

import { describe, expect, it, vi } from 'vitest';
import { createHistoryController } from '../../src/lib/router.js';
import { lessonLeaveGuard } from '../../src/screens/LessonEditor-guard.js';

/** Enough of `window.history` to move around in. `go` fires popstate at once. */
function fakeBrowser(start = '/') {
  const entries: { state: unknown; url: string }[] = [{ state: null, url: start }];
  let at = 0;
  let onPop = (): void => {};
  const history = {
    get state() {
      return entries[at]!.state;
    },
    pushState(state: unknown, _unused: string, url: string) {
      entries.splice(at + 1, entries.length, { state, url });
      at += 1;
    },
    replaceState(state: unknown, _unused: string, url: string) {
      entries[at] = { state, url };
    },
    go(delta: number) {
      if (!entries[at + delta]) return;
      at += delta;
      onPop();
    },
  };
  const controller = createHistoryController({
    history,
    url: () => entries[at]!.url,
    onChange: () => {},
  });
  onPop = () => controller.popstate();
  return { controller, history, url: () => entries[at]!.url };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('without a guard', () => {
  it('navigates and goes back as before', () => {
    const { controller, history, url } = fakeBrowser();
    controller.navigate('/lessons/1');
    expect(url()).toBe('/lessons/1');
    history.go(-1);
    expect(url()).toBe('/');
  });
});

describe('a guard that refuses', () => {
  const setup = () => {
    const browser = fakeBrowser();
    browser.controller.navigate('/lessons/1');
    const guard = vi.fn(() => false);
    const remove = browser.controller.setGuard(guard);
    return { ...browser, guard, remove };
  };

  it('stops a link, tab or programmatic navigation', () => {
    const { controller, url } = setup();
    controller.navigate('/planner');
    controller.navigate('/', { replace: true });
    expect(url()).toBe('/lessons/1');
  });

  it('puts the screen back after Back', () => {
    const { history, url, guard } = setup();
    history.go(-1);
    expect(url()).toBe('/lessons/1');
    expect(guard).toHaveBeenCalledOnce();
  });

  it('is not asked about a change that stays on the same screen', () => {
    const { controller, url, guard } = setup();
    controller.navigate('/lessons/1?tab=2');
    expect(url()).toBe('/lessons/1?tab=2');
    expect(guard).not.toHaveBeenCalled();
  });

  it('stops applying once removed', () => {
    const { controller, url, remove } = setup();
    remove();
    controller.navigate('/planner');
    expect(url()).toBe('/planner');
  });
});

describe('a guard that agrees after saving', () => {
  const agreeing = () => {
    const browser = fakeBrowser();
    browser.controller.navigate('/lessons/1');
    browser.controller.setGuard(() => Promise.resolve(true));
    return browser;
  };

  it('completes the navigation', async () => {
    const { controller, url } = agreeing();
    controller.navigate('/planner');
    expect(url()).toBe('/lessons/1');
    await settle();
    expect(url()).toBe('/planner');
  });

  it('completes Back', async () => {
    const { history, url } = agreeing();
    history.go(-1);
    await settle();
    expect(url()).toBe('/');
  });
});

describe('leaving the lesson editor', () => {
  const editor = ({ dirty = true, saveWorks = true, discard = false, approved = false } = {}) => {
    let unsaved = dirty;
    const save = vi.fn(async () => {
      if (saveWorks) unsaved = false;
    });
    const confirm = vi.fn(() => discard);
    const guard = lessonLeaveGuard({
      isDirty: () => unsaved,
      isApproved: () => approved,
      settle: () => Promise.resolve(),
      save,
      confirm,
    });
    return { guard, save, confirm };
  };

  it('leaves at once when nothing is unsaved', () => {
    const { guard, save } = editor({ dirty: false });
    expect(guard()).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves and leaves without asking', async () => {
    const { guard, confirm } = editor();
    expect(await guard()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([true, false])('asks when the save fails, and obeys (%s)', async (discard) => {
    const { guard } = editor({ saveWorks: false, discard });
    expect(await guard()).toBe(discard);
  });

  it('asks instead of saving when the lesson is approved', async () => {
    const { guard, save, confirm } = editor({ approved: true });
    expect(await guard()).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledOnce();
  });
});

describe('Back pressed twice before the step back lands', () => {
  /** As a browser does: the move and its popstate come later, in order. */
  function slowBrowser() {
    const entries: { state: unknown; url: string }[] = [{ state: null, url: '/' }];
    let at = 0;
    let onPop = (): void => {};
    const move = (delta: number): void => {
      if (!entries[at + delta]) return;
      at += delta;
      onPop();
    };
    const history = {
      get state() {
        return entries[at]!.state;
      },
      pushState(state: unknown, _unused: string, url: string) {
        entries.splice(at + 1, entries.length, { state, url });
        at += 1;
      },
      replaceState(state: unknown, _unused: string, url: string) {
        entries[at] = { state, url };
      },
      go(delta: number) {
        setTimeout(() => move(delta), 5);
      },
    };
    const controller = createHistoryController({
      history,
      url: () => entries[at]!.url,
      onChange: () => {},
    });
    onPop = () => controller.popstate();
    return { controller, back: () => move(-1), url: () => entries[at]!.url };
  }

  it.each([true, false])('stays until answered, then obeys (%s)', async (leave) => {
    const { controller, back, url } = slowBrowser();
    controller.navigate('/planner');
    controller.navigate('/lessons/1');
    const guard = vi.fn(() => leave);
    controller.setGuard(guard);

    back();
    back();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(guard).toHaveBeenCalledOnce();
    expect(url()).toBe(leave ? '/planner' : '/lessons/1');
  });
});
