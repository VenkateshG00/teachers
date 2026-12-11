/**
 * Emailed links, from the address GoTrue redirects to through to the screen.
 *
 * The real auth.ts, app-state.tsx, api.ts and supabase-js run here; only the
 * network, the browser globals and React's hooks are stood in for. The hooks are
 * replaced because the test environment is Node with no renderer, and the
 * behaviour under test is the ORDER in which the provider sets its phase.
 *
 * The fake GoTrue is an assumption about the real one: the redirect shapes below
 * are what Supabase's default email templates produce, and have not been
 * observed against a live project from here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* ------------------------------------------------------------- hook runner */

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
  function reset(): void {
    cells.length = 0;
    effects.length = 0;
    mounted = false;
  }
  function render<T>(component: () => T): T {
    index = 0;
    const result = component();
    if (!mounted) {
      mounted = true;
      effects.splice(0).forEach((effect) => effect());
    }
    return result;
  }
  function useState<T>(initial: T | (() => T)): [T, (next: T) => void] {
    const i = index++;
    if (!(i in cells)) {
      cells[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    return [cells[i] as T, (next: T) => void (cells[i] = next)];
  }
  function useRef<T>(initial: T): { current: T } {
    const i = index++;
    if (!(i in cells)) cells[i] = { current: initial };
    return cells[i] as { current: T };
  }
  function useEffect(effect: () => void): void {
    if (!mounted) effects.push(effect);
  }
  function useCallback<T>(callback: T, deps: readonly unknown[]): T {
    return memo(() => callback, deps);
  }
  function useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
    return memo(factory, deps);
  }
  return { reset, render, useState, useRef, useEffect, useCallback, useMemo };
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

interface Account {
  id: string;
  email: string;
  onboarded: boolean;
  /** A verified authenticator, if this account has one. */
  factorId?: string;
}

const NEW_TEACHER: Account = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'new@school.example',
  onboarded: false,
};
const TEACHER: Account = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'asha@school.example',
  onboarded: true,
};
const OTHER: Account = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'ravi@school.example',
  onboarded: true,
};

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

let store: Map<string, string>;
let location: URL;
let history: string[];
let calls: { method: string; url: string; body: Record<string, unknown> }[];
let tokens: Map<string, Account>;
let codes: Map<string, Account>;
let networkDown: boolean;
/** Lets a test fail one particular token check: 1 is the next, 2 the one after. */
let userFault: { call: number; status: number; code: string; lasting?: boolean } | null;

const userBody = (account: Account) => ({
  id: account.id,
  email: account.email,
  factors: account.factorId
    ? [{ id: account.factorId, factor_type: 'totp', status: 'verified' }]
    : [],
});

function issue(account: Account, aal = 'aal1'): Record<string, unknown> {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const access = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: account.id,
    exp: expiresAt,
    aal,
    n: tokens.size,
  })}.c2ln`;
  tokens.set(access, account);
  return {
    access_token: access,
    refresh_token: `refresh-${tokens.size}`,
    expires_in: 3600,
    expires_at: expiresAt,
    token_type: 'bearer',
    user: userBody(account),
  };
}

/** What GoTrue appends to the Site URL when no PKCE challenge was sent. */
function implicitLink(account: Account, type: string): string {
  const s = issue(account);
  return `${ORIGIN}/#access_token=${String(s.access_token)}&expires_at=${String(
    s.expires_at,
  )}&expires_in=3600&refresh_token=${String(s.refresh_token)}&token_type=bearer&type=${type}`;
}

const EXPIRED =
  'error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired';

function signedIn(account: Account): void {
  store.set(SESSION_KEY, JSON.stringify(issue(account)));
}

const reply = (status: number, body: unknown): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function fakeFetch(input: unknown, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), ORIGIN);
  const method = init.method ?? 'GET';
  const body = (
    typeof init.body === 'string' ? JSON.parse(init.body) : {}
  ) as Record<string, unknown>;
  calls.push({ method, url: url.href, body });

  const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
  const account = tokens.get(bearer);

  if (url.pathname === '/api/config') {
    return reply(200, {
      appName: 'LessonWell',
      timezone: 'Asia/Kolkata',
      supabaseUrl: SUPABASE,
      supabaseAnonKey: 'anon',
      capabilities: { database: true, ai: false, push: false },
      vapidPublicKey: null,
    });
  }
  if (url.origin === SUPABASE && networkDown) throw new TypeError('Failed to fetch');
  if (url.pathname === '/api/me') {
    // Slow enough that an auth event lands while the first load is in flight.
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (!account) return reply(401, { error: { code: 'unauthenticated', message: 'no' } });
    return reply(200, {
      user: { ...account, displayName: 'T', preferredLanguage: 'en' },
      membership: { workspaceId: 'w', role: 'teacher', status: 'active' },
      workspace: null,
      capabilities: { database: true, ai: false, push: false },
    });
  }
  if (url.pathname === '/auth/v1/user') {
    if (method === 'GET' && userFault && --userFault.call <= 0) {
      const { status, code, lasting } = userFault;
      if (!lasting) userFault = null;
      return reply(status, { error_code: code, msg: code.replaceAll('_', ' ') });
    }
    // GoTrue's answer for a token whose session has since been signed out.
    if (!account) return reply(403, { error_code: 'session_not_found', msg: 'no session' });
    const claims = JSON.parse(Buffer.from(bearer.split('.')[1]!, 'base64url').toString()) as {
      aal: string;
    };
    if (method === 'PUT' && account.factorId && claims.aal !== 'aal2') {
      return reply(401, {
        error_code: 'insufficient_aal',
        msg: 'AAL2 session is required to update email or password when MFA is enabled.',
      });
    }
    return reply(200, userBody(account));
  }
  if (url.pathname.endsWith('/challenge')) {
    return reply(200, { id: 'challenge', type: 'totp', expires_at: 9999999999 });
  }
  if (url.pathname.endsWith('/verify') && account) {
    if (body.code !== '123456') {
      return reply(422, {
        error_code: 'mfa_verification_failed',
        msg: 'Invalid TOTP code entered',
      });
    }
    return reply(200, issue(account, 'aal2'));
  }
  if (url.searchParams.get('grant_type') === 'password') {
    const owner = [NEW_TEACHER, TEACHER, OTHER].find((a) => a.email === body.email)!;
    return reply(200, issue(owner));
  }
  if (url.pathname === '/auth/v1/token') {
    const owner = codes.get(String(body.auth_code));
    if (!owner) return reply(404, { error_code: 'flow_state_not_found', msg: 'invalid' });
    return reply(200, issue(owner));
  }
  if (url.pathname === '/auth/v1/logout') return reply(204, null);
  if (url.pathname === '/auth/v1/recover' || url.pathname === '/auth/v1/otp') return reply(200, {});
  throw new Error(`unexpected request ${method} ${url.href}`);
}

function open(href: string): void {
  location = new URL(href);
  history = [href];
}

beforeEach(() => {
  store = new Map();
  calls = [];
  tokens = new Map();
  codes = new Map();
  networkDown = false;
  userFault = null;
  offline.clearAccount.mockClear();
  open(`${ORIGIN}/`);
  hooks.reset();
  vi.resetModules();

  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  const windowStub = {
    get location() {
      return location;
    },
    history: {
      state: null,
      replaceState(_state: unknown, _title: string, to: string) {
        location = new URL(to, location);
        history[history.length - 1] = location.href;
      },
    },
    localStorage,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal('window', windowStub);
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', fakeFetch);
});

afterEach(async () => {
  const auth = await import('../../src/lib/auth.js');
  await (await auth.getSupabase()).auth.stopAutoRefresh();
  vi.unstubAllGlobals();
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 250));

/** Opens the app at the current address and waits for it to stop moving. */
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

/** What NewPasswordScreen does on submit. */
async function choosePassword(app: Awaited<ReturnType<typeof boot>>): Promise<void> {
  await app.auth.setPassword('a-long-password');
  await app.state().refresh();
  await settle();
}

const storedUser = (): string | null => {
  const raw = store.get(SESSION_KEY);
  return raw ? (JSON.parse(raw) as { user: { id: string } }).user.id : null;
};

const passwordWrites = () =>
  calls.filter((c) => c.method === 'PUT' && c.url.includes('/auth/v1/user'));

/* ------------------------------------------------------------------ invite */

describe('invitation link', () => {
  beforeEach(() => {
    open(implicitLink(NEW_TEACHER, 'invite'));
  });

  it('asks which account, then sets a password, then onboards', async () => {
    const app = await boot();
    expect(app.state().phase).toBe('auth_link');
    expect(app.state().authLink).toMatchObject({
      kind: 'confirm',
      type: 'invite',
      email: NEW_TEACHER.email,
      signedInEmail: null,
    });
    expect(storedUser()).toBeNull();

    await app.state().acceptAuthLink();
    await settle();
    expect(app.state().phase).toBe('needs_new_password');
    expect(storedUser()).toBe(NEW_TEACHER.id);

    await choosePassword(app);
    expect(passwordWrites()).toHaveLength(1);
    expect(app.state().phase).toBe('needs_onboarding');
  });

  it('takes the tokens out of the address bar and history', async () => {
    await boot();
    expect(location.href).toBe(`${ORIGIN}/`);
    expect(history.join()).not.toContain('access_token');
    expect(history.join()).not.toContain('refresh_token');
  });

  it('still asks for the password after a reload', async () => {
    const first = await boot();
    await first.state().acceptAuthLink();
    await settle();

    hooks.reset();
    vi.resetModules();
    const second = await boot();
    expect(second.state().phase).toBe('needs_new_password');
  });

  it('keeps the link through a dropped connection', async () => {
    networkDown = true;
    const app = await boot();
    expect(app.state().phase).toBe('error');

    networkDown = false;
    await app.state().refresh();
    await settle();
    expect(app.state().phase).toBe('auth_link');
  });
});

/* ---------------------------------------------------------------- recovery */

describe('recovery link', () => {
  it('sets a new password and then opens the app', async () => {
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();
    expect(app.state().phase).toBe('auth_link');

    await app.state().acceptAuthLink();
    await settle();
    expect(app.state().phase).toBe('needs_new_password');

    await choosePassword(app);
    expect(app.state().phase).toBe('ready');
  });

  it('does not replace a different signed-in account without consent', async () => {
    signedIn(OTHER);
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();
    expect(app.state().authLink).toMatchObject({
      email: TEACHER.email,
      signedInEmail: OTHER.email,
    });
    expect(storedUser()).toBe(OTHER.id);

    await app.state().dismissAuthLink();
    await settle();
    expect(app.state().phase).toBe('ready');
    expect(storedUser()).toBe(OTHER.id);
    expect(passwordWrites()).toHaveLength(0);
  });

  it('switches account when the person says so', async () => {
    signedIn(OTHER);
    store.set('lessonwell.lastUserId', OTHER.id);
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();

    await app.state().acceptAuthLink();
    await settle();
    expect(storedUser()).toBe(TEACHER.id);
    expect(app.state().phase).toBe('needs_new_password');
    expect(store.get('lessonwell.lastUserId')).toBe(TEACHER.id);
    expect(calls.some((c) => c.url.includes('/auth/v1/logout?scope=local'))).toBe(true);
  });

  it("removes the previous account's downloads once switched", async () => {
    signedIn(OTHER);
    store.set('lessonwell.lastUserId', OTHER.id);
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();
    expect(offline.clearAccount).not.toHaveBeenCalled();

    await app.state().acceptAuthLink();
    await settle();
    expect(offline.clearAccount).toHaveBeenCalledWith(OTHER.id);
  });

  it.each([
    ['a spent link', 403, 'session_not_found'],
    ['a rate limit', 429, 'over_request_rate_limit'],
  ])(
    'keeps the other person signed in when signing in fails at the last step (%s)',
    async (_name, status, code) => {
      signedIn(OTHER);
      store.set('lessonwell.lastUserId', OTHER.id);
      open(implicitLink(TEACHER, 'recovery'));
      const app = await boot();
      userFault = { call: 2, status, code };

      await app
        .state()
        .acceptAuthLink()
        .catch(() => {});
      await settle();
      expect(storedUser()).toBe(OTHER.id);
      expect(offline.clearAccount).not.toHaveBeenCalled();
      expect(calls.some((c) => c.url.includes('/auth/v1/logout'))).toBe(false);
      expect(store.get('lessonwell.passwordOwedBy')).toBeUndefined();
    },
  );

  it('does not ask again once the person has signed in with their password', async () => {
    store.set('lessonwell.passwordOwedBy', TEACHER.id);
    const app = await boot();
    await app.auth.signInWithPassword(TEACHER.email, 'their-password');
    await app.state().refresh();
    await settle();
    expect(app.state().phase).toBe('ready');
  });

  it('does not nag after the person cancels and signs out', async () => {
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();
    await app.state().acceptAuthLink();
    await settle();
    await app.state().signOut();
    await settle();
    expect(app.state().phase).toBe('signed_out');

    signedIn(TEACHER);
    await app.state().refresh();
    await settle();
    expect(app.state().phase).toBe('ready');
  });

  it('keeps the new-password screen when the in-flight load finishes (PKCE, same browser)', async () => {
    codes.set('abc', TEACHER);
    store.set(`${SESSION_KEY}-code-verifier`, JSON.stringify('verifier/recovery'));
    open(`${ORIGIN}/?code=abc`);
    const app = await boot();
    expect(app.state().phase).toBe('needs_new_password');
  });

  it('requested from Settings carries no PKCE challenge, so it opens anywhere', async () => {
    signedIn(TEACHER);
    const app = await boot();
    await app.auth.sendPasswordResetEmail();
    const sent = calls.find((c) => c.url.includes('/auth/v1/recover'));
    expect(sent?.body.email).toBe(TEACHER.email);
    expect(sent?.body.code_challenge ?? null).toBeNull();
    expect(storedUser()).toBe(TEACHER.id);
  });
});

/* ----------------------------------------------------- authenticator codes */

describe('a link for an account with an authenticator', () => {
  const OWNER: Account = { ...TEACHER, factorId: '44444444-4444-4444-8444-444444444444' };

  async function arriveAtNewPassword() {
    open(implicitLink(OWNER, 'recovery'));
    const app = await boot();
    await app.state().acceptAuthLink();
    await settle();
    return app;
  }

  it('takes the right code and then saves the password', async () => {
    const app = await arriveAtNewPassword();
    const factorId = await app.auth.mfaFactorOwed();
    expect(factorId).toBe(OWNER.factorId);

    await app.auth.confirmMfaEnrollment(factorId!, '123456');
    await settle();
    expect(app.state().phase).toBe('needs_new_password');
    expect(await app.auth.mfaFactorOwed()).toBeNull();

    await choosePassword(app);
    expect(app.state().phase).toBe('ready');
  });

  it('refuses a wrong code, keeps asking, and still lets the person leave', async () => {
    const app = await arriveAtNewPassword();
    await expect(app.auth.confirmMfaEnrollment(OWNER.factorId!, '000000')).rejects.toThrow(
      'Invalid TOTP code',
    );
    expect(await app.auth.mfaFactorOwed()).toBe(OWNER.factorId);
    await expect(app.auth.setPassword('a-long-password')).rejects.toThrow('authenticator');

    await app.state().signOut();
    await settle();
    expect(app.state().phase).toBe('signed_out');
  });

  it('asks nothing of an account without one', async () => {
    open(implicitLink(TEACHER, 'recovery'));
    const app = await boot();
    await app.state().acceptAuthLink();
    await settle();
    expect(await app.auth.mfaFactorOwed()).toBeNull();
  });
});

/* ----------------------------------------------- expired, reused, unusable */

describe('a link that cannot be used', () => {
  it.each([
    ['in the fragment', `${ORIGIN}/#${EXPIRED}`],
    ['in the query and the fragment', `${ORIGIN}/?${EXPIRED}#${EXPIRED}`],
  ])('says it has expired or been used (%s)', async (_name, href) => {
    open(href);
    const app = await boot();
    expect(app.state().phase).toBe('auth_link');
    expect(app.state().authLink).toMatchObject({ kind: 'problem', reason: 'expired' });
    expect(location.href).toBe(`${ORIGIN}/`);

    await app.state().dismissAuthLink();
    await settle();
    expect(app.state().phase).toBe('signed_out');
  });

  it('says so even when somebody else is signed in, and leaves them signed in', async () => {
    signedIn(OTHER);
    open(`${ORIGIN}/#${EXPIRED}`);
    const app = await boot();
    expect(app.state().authLink).toMatchObject({ reason: 'expired', signedInEmail: OTHER.email });
    expect(storedUser()).toBe(OTHER.id);
  });

  it.each(['invite', 'recovery'])('refuses %s tokens the auth server rejects', async (type) => {
    const href = implicitLink(TEACHER, type);
    tokens.clear(); // signed out since: the server no longer accepts them
    open(href);
    const app = await boot();
    expect(app.state().authLink).toMatchObject({ kind: 'problem', reason: 'expired' });
    expect(storedUser()).toBeNull();
  });

  it.each([
    [429, 'over_request_rate_limit'],
    [500, 'unexpected_failure'],
    [503, 'unavailable'],
  ])('keeps the link when the server answers %i rather than calling it expired', async (status, code) => {
    open(implicitLink(TEACHER, 'recovery'));
    userFault = { call: 1, status, code, lasting: true };
    const app = await boot();
    expect(app.state().phase).toBe('error');

    userFault = null;
    await app.state().refresh();
    await settle();
    expect(app.state().authLink).toMatchObject({ kind: 'confirm', email: TEACHER.email });
  });

  it('does not sign anybody else out when the link is stale', async () => {
    signedIn(OTHER);
    const href = implicitLink(TEACHER, 'recovery');
    for (const [token, account] of tokens) if (account === TEACHER) tokens.delete(token);
    open(href);
    const app = await boot();
    expect(app.state().authLink).toMatchObject({ reason: 'expired', signedInEmail: OTHER.email });
    expect(storedUser()).toBe(OTHER.id);
  });

  it.each(['magiclink', 'signup', 'email_change', ''])(
    'never signs in from tokens of type "%s"',
    async (type) => {
      open(implicitLink(TEACHER, type));
      const app = await boot();
      expect(app.state().authLink).toMatchObject({ kind: 'problem', reason: 'unsupported' });
      expect(storedUser()).toBeNull();
      expect(location.href).toBe(`${ORIGIN}/`);
      expect(calls.some((c) => c.url.startsWith(SUPABASE))).toBe(false);
    },
  );

  it('explains a sign-in link opened in a different browser', async () => {
    codes.set('abc', TEACHER);
    open(`${ORIGIN}/?code=abc`);
    const app = await boot();
    expect(app.state().authLink).toMatchObject({ kind: 'problem', reason: 'other_browser' });
    expect(location.href).toBe(`${ORIGIN}/`);
  });

  it('explains a sign-in code that is spent', async () => {
    store.set(`${SESSION_KEY}-code-verifier`, JSON.stringify('verifier'));
    open(`${ORIGIN}/?code=spent`);
    const app = await boot();
    expect(app.state().authLink).toMatchObject({ kind: 'problem', reason: 'other_browser' });
    expect(storedUser()).toBeNull();
  });

  it('builds one auth client however many callers arrive at once', async () => {
    // Two would race to exchange the same single-use code.
    const auth = await import('../../src/lib/auth.js');
    const [first, second] = await Promise.all([auth.getSupabase(), auth.getSupabase()]);
    expect(first).toBe(second);
  });

  it('still signs in from a sign-in link opened where it was requested', async () => {
    codes.set('abc', TEACHER);
    store.set(`${SESSION_KEY}-code-verifier`, JSON.stringify('verifier'));
    open(`${ORIGIN}/?code=abc`);
    const app = await boot();
    expect(app.state().phase).toBe('ready');
  });
});
