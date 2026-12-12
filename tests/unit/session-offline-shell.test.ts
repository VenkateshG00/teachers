/**
 * What App draws with no server. Rendered to a string, so effects do not run:
 * this shows which screen is chosen, not what Downloads then reads.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => {
  const state: Record<string, unknown> = {};
  return { state };
});
vi.mock('../../src/lib/app-state.js', () => ({
  useAppState: () => app.state,
  useMe: () => app.state.me,
}));

const ME = {
  user: { id: 'u', preferredLanguage: 'en' },
  membership: { role: 'teacher', status: 'active' },
};

beforeEach(() => {
  app.state = { phase: 'offline', online: false, me: ME, config: { appName: 'LessonWell' } };
});

afterEach(() => vi.unstubAllGlobals());

async function draw(path: string): Promise<string> {
  const location = new URL(path, 'https://app.example');
  vi.stubGlobal('window', {
    location,
    history: { state: null, replaceState() {}, pushState() {} },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { onLine: false });
  const { App } = await import('../../src/App.js');
  const { RouterProvider } = await import('../../src/lib/router.js');
  return renderToStaticMarkup(createElement(RouterProvider, null, createElement(App)));
}

describe('with no server', () => {
  it.each(['/', '/planner', '/downloads', '/office', '/lessons/abc', '/print/lesson/abc'])(
    'shows the downloads, and nothing that needs the server, at %s',
    async (path) => {
      const html = await draw(path);
      expect(html).toContain('<h1>Downloads</h1>');
      expect(html).toContain('Only what is saved on this device is shown');
      expect(html).toContain('Ask the assistant');
      expect(html).toContain('Sign out');
      expect(html).not.toContain('href="/settings"');
      expect(html).not.toContain('tabbar');
    },
  );

  it('opens Class Mode', async () => {
    expect(await draw('/class/abc')).toContain('class-mode');
  });
});

describe('the answer key', () => {
  it('opens full screen for the teacher', async () => {
    app.state = { phase: 'ready', online: true, me: ME, config: null };
    const html = await draw('/print/answers/abc');
    expect(html).toContain('Preparing the answer key');
    expect(html).not.toContain('app-shell');
  });

  it('is not drawn for a signed-out visitor', async () => {
    app.state = { phase: 'signed_out', online: true, me: null, config: null };
    expect(await draw('/print/answers/abc')).not.toContain('Preparing the answer key');
  });
});

describe('with nobody signed in', () => {
  it('asks for sign-in at a Class Mode address instead of failing', async () => {
    app.state = { phase: 'signed_out', online: true, me: null, config: null };
    expect(await draw('/class/abc')).toContain('auth-');
  });
});
