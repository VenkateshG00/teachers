/**
 * Sign-out, an unreachable server and starting with no signal, on a phone that
 * more than one teacher uses.
 *
 * Driven the same way as auth-links.test.ts: the real auth.ts, app-state.tsx,
 * push.ts and supabase-js run; the network, browser globals and React's hooks
 * are stood in for. The service worker's push manager is a fake, so what a real
 * Android browser does on unsubscribe is NOT shown here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  const cells: unknown[] = [];
  const effects: (() => void)[] = [];
  let index = 0;
  let mounted = false;
  const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
    a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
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
      effects.length = 0;
      mounted = false;
    },
    render: <T>(component: () => T): T => {
      index = 0;
      const result = component();
      if (!mounted) {
        mounted = true;
        effects.splice(0).forEach((effect) => effect());
      }
      return result;
    },
    useState: <T>(initial: T | (() => T)): [T, (next: T) => void] => {
      const i = index++;
      if (!(i in cells)) {
        cells[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      return [cells[i] as T, (next: T) => void (cells[i] = next)];
    },
    useRef: <T>(initial: T): { current: T } => {
      const i = index++;
      if (!(i in cells)) cells[i] = { current: initial };
      return cells[i] as { current: T };
    },
    useEffect: (effect: () => void): void => {
      if (!mounted) effects.push(effect);
    },
    useCallback: <T>(callback: T, deps: readonly unknown[]): T => {
      return memo(() => callback, deps);
    },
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

const offline = vi.hoisted(() => ({ clearAccount: vi.fn(async () => {}) }));
vi.mock('../../src/lib/offline.js', () => offline);

/* ------------------------------------------------------------- fake world */

const ORIGIN = 'https://app.example';
const SUPABASE = 'https://proj.supabase.co';
const SESSION_KEY = 'sb-proj-auth-token';
const ENDPOINT = 'https://push.example/device-1';

interface Account {
  id: string;
  email: string;
}
const ASHA: Account = { id: '22222222-2222-4222-8222-222222222222', email: 'asha@school.example' };
const RAVI: Account = { id: '33333333-3333-4333-8333-333333333333', email: 'ravi@school.example' };

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

let store: Map<string, string>;
let sessionStore: Map<string, string>;
let location: URL;
let listeners: Map<string, (() => void)[]>;
let calls: { method: string; url: string; bearer: string; subscribed: boolean }[];
let tokens: Map<string, Account>;
let subscribed: boolean;
/** No route to anything: airplane mode, or wifi that goes nowhere. */
let down: { app: boolean; supabase: boolean };
let meAnswer: 'active' | 'suspended';
let refreshRefused: boolean;
const net = { onLine: true };

function issue(account: Account, expiresIn = 3600): Record<string, unknown> {
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  const access = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: account.id,
    exp: expiresAt,
    n: tokens.size,
  })}.c2ln`;
  tokens.set(access, account);
  return {
    access_token: access,
    refresh_token: `refresh-${account.id}`,
    expires_in: expiresIn,
    expires_at: expiresAt,
    token_type: 'bearer',
    user: { id: account.id, email: account.email, factors: [] },
  };
}

function signedIn(account: Account, expiresIn = 3600): string {
  const session = issue(account, expiresIn);
  store.set(SESSION_KEY, JSON.stringify(session));
  return String(session.access_token);
}

const reply = (status: number, body: unknown): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function fakeFetch(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), ORIGIN);
  const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
  const account = tokens.get(bearer);
  calls.push({ method: init.method ?? 'GET', url: url.href, bearer, subscribed });

  if (url.origin === SUPABASE ? down.supabase : down.app) throw new TypeError('Failed to fetch');

  if (url.pathname === '/api/config') {
    return reply(200, {
      appName: 'LessonWell',
      timezone: 'Asia/Kolkata',
      supabaseUrl: SUPABASE,
      supabaseAnonKey: 'anon',
      capabilities: { database: true, ai: false, push: true },
      vapidPublicKey: 'key',
    });
  }
  if (url.pathname === '/api/me') {
    if (!account) return reply(401, { error: { code: 'unauthenticated', message: 'no' } });
    if (meAnswer === 'suspended') {
      return reply(403, { error: { code: 'account_suspended', message: 'paused' } });
    }
    return reply(200, {
      user: { ...account, displayName: 'T', preferredLanguage: 'te', onboarded: true },
      membership: { workspaceId: 'w', role: 'teacher', status: 'active' },
      workspace: null,
      capabilities: { database: true, ai: false, push: true },
    });
  }
  if (url.pathname === '/api/push/subscribe') return reply(204, null);
  if (url.pathname === '/auth/v1/user') {
    return account
      ? reply(200, { id: account.id, email: account.email, factors: [] })
      : reply(403, { error_code: 'session_not_found', msg: 'no session' });
  }
  if (url.pathname === '/auth/v1/token') {
    if (refreshRefused) {
      return reply(400, { error_code: 'refresh_token_not_found', msg: 'revoked' });
    }
    const body = JSON.parse(init.body as string) as { email?: string; refresh_token?: string };
    const owner = [ASHA, RAVI].find(
      (a) => a.email === body.email || `refresh-${a.id}` === body.refresh_token,
    )!;
    return reply(200, issue(owner));
  }
  if (url.pathname === '/auth/v1/logout') return reply(204, null);
  throw new Error(`unexpected request ${url.href}`);
}

beforeEach(() => {
  store = new Map();
  sessionStore = new Map();
  calls = [];
  tokens = new Map();
  listeners = new Map();
  subscribed = true;
  down = { app: false, supabase: false };
  meAnswer = 'active';
  refreshRefused = false;
  net.onLine = true;
  location = new URL(`${ORIGIN}/`);
  offline.clearAccount.mockClear();
  hooks.reset();
  vi.resetModules();

  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  vi.stubGlobal('window', {
    get location() {
      return location;
    },
    history: {
      state: null,
      replaceState(_state: unknown, _title: string, to: string) {
        location = new URL(to, location);
      },
    },
    localStorage,
    addEventListener(name: string, listener: () => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
    },
    removeEventListener() {},
  });
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => sessionStore.get(key) ?? null,
    setItem: (key: string, value: string) => void sessionStore.set(key, String(value)),
    removeItem: (key: string) => void sessionStore.delete(key),
  });
  const subscription = {
    endpoint: ENDPOINT,
    async unsubscribe() {
      subscribed = false;
      return true;
    },
  };
  vi.stubGlobal('navigator', {
    get onLine() {
      return net.onLine;
    },
    serviceWorker: {
      async getRegistration() {
        return {
          pushManager: { getSubscription: async () => (subscribed ? subscription : null) },
        };
      },
    },
  });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', fakeFetch);
});

afterEach(async () => {
  const auth = await import('../../src/lib/auth.js');
  await auth
    .getSupabase()
    .then((client) => client.auth.stopAutoRefresh())
    .catch(() => {});
  vi.unstubAllGlobals();
});

const settle = (ms = 250): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens the app. `hooks.reset()` plus another call is closing and reopening it. */
async function boot() {
  const auth = await import('../../src/lib/auth.js');
  const { AppStateProvider } = await import('../../src/lib/app-state.js');
  const state = () => {
    const element = hooks.render(() => AppStateProvider({ children: null })) as unknown as {
      props: { value: ReturnType<(typeof import('../../src/lib/app-state.js'))['useAppState']> };
    };
    return element.props.value;
  };
  state();
  await settle();
  return { auth, state };
}

async function reopen(): ReturnType<typeof boot> {
  hooks.reset();
  vi.resetModules();
  calls = [];
  return boot();
}

function airplaneMode(on = true): void {
  net.onLine = !on;
  down = { app: on, supabase: on };
}

const storedSession = (): boolean => store.has(SESSION_KEY);
const pushDeletes = () =>
  calls.filter((c) => c.method === 'DELETE' && c.url.includes('/api/push/subscribe'));
const ownStorage = (): string =>
  [...store].filter(([key]) => key.startsWith('lessonwell.')).join('\n');

/** supabase-js spends about 25s retrying a refresh it cannot send. */
async function until(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await settle(100);
}

/* ---------------------------------------------------------------- sign-out */

describe('signing out', () => {
  it('removes this device’s push subscription while the session still exists', async () => {
    const token = signedIn(ASHA);
    const app = await boot();
    await app.state().signOut();
    await settle();

    expect(subscribed).toBe(false);
    expect(pushDeletes()).toHaveLength(1);
    expect(pushDeletes()[0]).toMatchObject({
      url: `${ORIGIN}/api/push/subscribe?endpoint=${encodeURIComponent(ENDPOINT)}`,
      bearer: token,
    });
    const logout = calls.findIndex((c) => c.url.includes('/auth/v1/logout'));
    expect(calls.indexOf(pushDeletes()[0]!)).toBeLessThan(logout);
    expect(storedSession()).toBe(false);
    expect(offline.clearAccount).toHaveBeenCalledWith(ASHA.id);
  });

  it.each([
    ['in airplane mode', () => airplaneMode()],
    ['with the sign-in service down', () => void (down.supabase = true)],
  ])('removes the session and subscription %s', async (_name, cut) => {
    signedIn(ASHA);
    const app = await boot();
    cut();
    await app.state().signOut();
    await settle();

    expect(storedSession()).toBe(false);
    expect(subscribed).toBe(false);
    expect(app.state().phase).toBe('signed_out');
  });

  it('does not wait for a refresh that cannot be sent', async () => {
    signedIn(ASHA);
    const app = await boot();
    signedIn(ASHA, -60);
    airplaneMode();

    const started = Date.now();
    await app.state().signOut();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(storedSession()).toBe(false);
    expect(app.state().phase).toBe('signed_out');
  });

  it('leaves nothing that would reopen the account without a connection', async () => {
    signedIn(ASHA);
    const app = await boot();
    await app.state().signOut();
    await settle();

    airplaneMode();
    const next = await reopen();
    expect(next.state().phase).not.toBe('offline');
    expect(next.state().me).toBeNull();
    expect(ownStorage()).not.toContain(ASHA.id);
  });
});

/* ----------------------------------------------------------- account switch */

describe('a different account on the same phone', () => {
  it('drops the previous teacher’s subscription and server row when a link switches', async () => {
    const previous = signedIn(RAVI);
    store.set('lessonwell.lastUserId', RAVI.id);
    const arriving = issue(ASHA);
    location = new URL(
      `${ORIGIN}/#access_token=${String(arriving.access_token)}&refresh_token=${String(
        arriving.refresh_token,
      )}&type=recovery`,
    );
    const app = await boot();
    expect(subscribed).toBe(true);

    await app.state().acceptAuthLink();
    await settle();
    expect(subscribed).toBe(false);
    expect(pushDeletes().map((c) => c.bearer)).toEqual([previous]);
    expect(offline.clearAccount).toHaveBeenCalledWith(RAVI.id);
  });

  it('unsubscribes and clears downloads after the earlier session was simply lost', async () => {
    store.set('lessonwell.lastUserId', RAVI.id);
    signedIn(ASHA);
    await boot();
    expect(subscribed).toBe(false);
    expect(offline.clearAccount).toHaveBeenCalledWith(RAVI.id);
  });

  it('is not shown the previous account without a connection', async () => {
    signedIn(RAVI);
    await boot();
    signedIn(ASHA);
    airplaneMode();
    const next = await reopen();
    expect(next.state().me?.user.id).not.toBe(RAVI.id);
  });
});

/* ------------------------------------------------------------- unreachable */

describe('an expired token and an unreachable sign-in service', () => {
  it('keeps the downloads and does not call the teacher signed out', async () => {
    signedIn(ASHA, -60);
    store.set('lessonwell.lastUserId', ASHA.id);
    down.supabase = true;
    const app = await boot();
    await until(() => app.state().phase !== 'loading', 20_000);

    expect(app.state().phase).toBe('error');
    expect(offline.clearAccount).not.toHaveBeenCalled();
    expect(store.get('lessonwell.lastUserId')).toBe(ASHA.id);
    expect(storedSession()).toBe(true);
    expect(subscribed).toBe(true);
  });

  it('keeps the downloads when the server has revoked the session', async () => {
    signedIn(ASHA);
    await boot();
    signedIn(ASHA, -60);
    refreshRefused = true;
    const next = await reopen();

    expect(next.state().phase).toBe('signed_out');
    expect(offline.clearAccount).not.toHaveBeenCalled();
    expect(subscribed).toBe(false);

    airplaneMode();
    const later = await reopen();
    expect(later.state().phase).not.toBe('offline');
  });
});

/* ------------------------------------------------------- offline cold start */

describe('starting with no connection', () => {
  async function usedOnlineOnce(): Promise<void> {
    signedIn(ASHA);
    const app = await boot();
    expect(app.state().phase).toBe('ready');
  }

  it('opens the downloads in airplane mode, asking the server for nothing private', async () => {
    await usedOnlineOnce();
    airplaneMode();
    const app = await reopen();

    expect(app.state().phase).toBe('offline');
    expect(app.state().online).toBe(false);
    expect(app.state().me?.user.id).toBe(ASHA.id);
    expect(app.state().language).toBe('te');
    expect(calls.some((c) => c.url.includes('/api/me'))).toBe(false);
    expect(offline.clearAccount).not.toHaveBeenCalled();
  });

  it('keeps no token, name or address of its own', async () => {
    await usedOnlineOnce();
    const kept = ownStorage();
    for (const token of tokens.keys()) expect(kept).not.toContain(token);
    expect(kept).not.toContain('refresh-');
    expect(kept).not.toContain(ASHA.email);
    expect(kept).not.toContain('displayName');
  });

  it('does not wait out the retries when the token has expired', async () => {
    await usedOnlineOnce();
    signedIn(ASHA, -60);
    airplaneMode();
    const app = await reopen();
    await until(() => app.state().phase === 'offline', 4_000);
    expect(app.state().phase).toBe('offline');
  });

  it('does the same on wifi that goes nowhere', async () => {
    await usedOnlineOnce();
    down = { app: true, supabase: true };
    const app = await reopen();
    expect(app.state().phase).toBe('offline');
    expect(app.state().online).toBe(false);
  });

  it('can be signed out of there, and ends at the sign-in screen', async () => {
    await usedOnlineOnce();
    airplaneMode();
    const app = await reopen();
    await app.state().signOut();
    await settle();
    // Any later check, with the record gone and still no signal.
    await app.state().refresh();
    await settle();

    expect(app.state().phase).toBe('signed_out');
    expect(storedSession()).toBe(false);
    expect(subscribed).toBe(false);
    expect(offline.clearAccount).toHaveBeenCalledWith(ASHA.id);
  });

  it('goes back to the live app when the connection returns', async () => {
    await usedOnlineOnce();
    airplaneMode();
    const app = await reopen();

    airplaneMode(false);
    listeners.get('online')?.forEach((listener) => listener());
    await settle();
    expect(app.state().phase).toBe('ready');
    expect(app.state().online).toBe(true);
  });

  it('is closed once the server has said the account is suspended', async () => {
    await usedOnlineOnce();
    meAnswer = 'suspended';
    const told = await reopen();
    expect(told.state().phase).toBe('suspended');

    airplaneMode();
    const app = await reopen();
    expect(app.state().phase).not.toBe('offline');
    expect(offline.clearAccount).not.toHaveBeenCalled();
  });

  it('keeps no profile for Class Mode once a suspension is learnt mid-session', async () => {
    signedIn(ASHA);
    const app = await boot();
    expect(app.state().me).not.toBeNull();

    meAnswer = 'suspended';
    await app.state().refresh();
    await settle();
    expect(app.state().phase).toBe('suspended');
    expect(app.state().me).toBeNull();
  });

  it('leaves a working screen alone when a later check cannot get through', async () => {
    signedIn(ASHA);
    const app = await boot();
    airplaneMode();
    await app.state().refresh();
    await settle();
    expect(app.state().phase).toBe('ready');
  });
});

/* ------------------------------------------------------------ impersonation */

/**
 * An administrator's browser, mid-impersonation: the current real session is
 * the TEACHER's (exactly what `verifyOtp` in `beginImpersonation` would have
 * left behind), and the administrator's own session is stashed in
 * `sessionStorage` the way that function leaves it, so these tests can start
 * from "already impersonating" without driving a real magic-link exchange.
 */
describe('an administrator signed in as a teacher', () => {
  const LAST_USER_KEY = 'lessonwell.lastUserId';

  const stash = (admin: Account, teacher: Account): void => {
    const adminIssued = issue(admin);
    sessionStore.set(
      'lessonwell.impersonation',
      JSON.stringify({
        teacherId: teacher.id,
        displayName: 'Ravi',
        adminSession: {
          access_token: adminIssued.access_token,
          refresh_token: adminIssued.refresh_token,
        },
      }),
    );
  };

  it('does not clear the teacher’s downloads or push on load, unlike an ordinary account switch', async () => {
    store.set(LAST_USER_KEY, ASHA.id); // the administrator's own account was last seen
    stash(ASHA, RAVI);
    signedIn(RAVI);

    const app = await boot();
    expect(app.state().phase).toBe('ready');
    expect(app.state().impersonating).toEqual({ teacherId: RAVI.id, displayName: 'Ravi' });
    expect(offline.clearAccount).not.toHaveBeenCalled();
    expect(pushDeletes()).toHaveLength(0);
  });

  it('signing out restores the administrator’s own session instead of ending the teacher’s account', async () => {
    store.set(LAST_USER_KEY, ASHA.id);
    stash(ASHA, RAVI);
    signedIn(RAVI);
    const app = await boot();

    await app.state().signOut();
    await settle();

    expect(app.state().impersonating).toBeNull();
    expect(storedSession()).toBe(true); // signed in again -- as the administrator, not signed out
    // Neither account's local data was touched: not the teacher's (the usual
    // reasoning for skipping the switch-wipe) and not the administrator's own
    // (the harm a literal `signOut()` during impersonation would have done).
    expect(offline.clearAccount).not.toHaveBeenCalled();
    expect(pushDeletes()).toHaveLength(0);

    await until(() => app.state().me?.user.id === ASHA.id, 2_000);
    expect(app.state().me?.user.id).toBe(ASHA.id);
  });
});
