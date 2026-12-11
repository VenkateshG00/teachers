/**
 * The reminder sweep against the Workers free plan: 50 subrequests per
 * invocation. `fetch` is stubbed with a small in-memory PostgREST, Storage and
 * push service, so every outgoing request of a real tick is counted.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runReminderSweep } from '../../worker/scheduled.js';
import { readConfig, type Env } from '../../worker/env.js';
import type { Logger } from '../../worker/log.js';

type Row = Record<string, unknown>;

const WS = '22222222-2222-4222-8222-222222222222';
const uid = (n: number) => `user-${n}`;

let vapidPublic = '';
let vapidPrivate = '';
let clientKey = '';

const b64url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

beforeAll(async () => {
  const signing = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
  ])) as CryptoKeyPair;
  vapidPublic = b64url((await crypto.subtle.exportKey('raw', signing.publicKey)) as ArrayBuffer);
  vapidPrivate = ((await crypto.subtle.exportKey('jwk', signing.privateKey)) as JsonWebKey).d!;
  const agreement = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  clientKey = b64url((await crypto.subtle.exportKey('raw', agreement.publicKey)) as ArrayBuffer);
});

interface World {
  devices: Row[];
  tasks: Row[];
  runs: Row[];
  trash: Row[];
  members: Row[];
  /** Endpoint of every push attempted, in order. */
  pushes: string[];
  fetches: number;
}

let world: World;

function device(n: number, over: Row = {}): Row {
  return {
    id: `device-${n}`,
    workspace_id: WS,
    user_id: uid(n),
    endpoint: `https://push.example.test/${n}`,
    p256dh: clientKey,
    auth: b64url(new Uint8Array(16)),
    reminder_time: '07:00:00',
    enabled: true,
    failure_count: 0,
    ...over,
  };
}

function task(n: number, owner: string, over: Row = {}): Row {
  return {
    id: `task-${n}`,
    workspace_id: WS,
    owner_id: owner,
    remind_at: '2026-12-01T00:00:00.000Z',
    reminder_sent_at: null,
    completed: false,
    ...over,
  };
}

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [column, raw] of params) {
    if (['select', 'limit', 'order', 'offset'].includes(column)) continue;
    const dot = raw.indexOf('.');
    const operator = raw.slice(0, dot);
    const value = raw.slice(dot + 1).replace(/"/g, '');
    const actual = String(row[column]);
    if (operator === 'eq' && actual !== value) return false;
    if (operator === 'is' && row[column] !== null) return false;
    if (operator === 'lte' && !(row[column] !== null && actual <= value)) return false;
    if (operator === 'in' && !value.slice(1, -1).split(',').includes(actual)) return false;
  }
  return true;
}

function tableRows(name: string): Row[] {
  switch (name) {
    case 'workspaces':
      return [{ id: WS, name: 'School', timezone: 'UTC', teaching_days: [
        'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
      ] }];
    case 'memberships': return world.members;
    case 'push_subscriptions': return world.devices;
    case 'tasks': return world.tasks;
    case 'reminder_runs': return world.runs;
    default: return [];
  }
}

function claim(subscription: string, date: string): boolean {
  if (world.runs.some((r) => r.subscription_id === subscription && r.run_date === date)) return false;
  world.runs.push({ workspace_id: WS, subscription_id: subscription, run_date: date, status: 'sent' });
  return true;
}

function rpc(name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case 'app_trash_due': return world.trash;
    case 'app_purge_trash': return (args.p_ids as string[]).length;
    case 'app_claim_reminders': {
      const ids = args.p_subscriptions as string[];
      const dates = args.p_run_dates as string[];
      return ids.filter((id, i) => claim(id, dates[i]!));
    }
    case 'app_record_push_results': {
      for (const r of args.p_results as Row[]) {
        const row = world.devices.find((d) => d.id === r.id)!;
        if (r.expired) row.enabled = false;
      }
      return null;
    }
    default: return null;
  }
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  world.fetches += 1;
  const url = new URL(input);
  const method = init?.method ?? 'GET';
  if (url.host === 'push.example.test') {
    world.pushes.push(url.href);
    return new Response(null, { status: 201 });
  }
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Row) : {};
  if (url.pathname.startsWith('/storage/')) {
    return reply((body.prefixes as string[]).map((name) => ({ name })));
  }
  const path = url.pathname.slice('/rest/v1/'.length);
  if (path.startsWith('rpc/')) return reply(rpc(path.slice(4), body));
  const rows = tableRows(path).filter((row) => matches(row, url.searchParams));
  const limited = rows.slice(0, Number(url.searchParams.get('limit') ?? rows.length));
  if (method === 'PATCH') for (const row of limited) Object.assign(row, body);
  return reply(limited);
}

const env = (): Env =>
  ({
    SUPABASE_URL: 'https://project.supabase.test',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    VAPID_PUBLIC_KEY: vapidPublic,
    VAPID_PRIVATE_KEY: vapidPrivate,
    VAPID_SUBJECT: 'mailto:test@example.test',
  }) as unknown as Env;

const noop = (): void => {};
const log: Logger = { debug: noop, info: noop, warn: noop, error: noop, exception: noop };

/** One cron invocation at `iso`; returns how many subrequests it made. */
async function tick(iso: string): Promise<number> {
  vi.setSystemTime(new Date(iso));
  const before = world.fetches;
  await runReminderSweep(env(), readConfig(env()), log);
  return world.fetches - before;
}

const everyMember = () => Array.from({ length: 80 }, (_, i) => ({
  workspace_id: WS, user_id: uid(i), status: 'active',
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('fetch', fakeFetch);
  world = { devices: [], tasks: [], runs: [], trash: [], members: everyMember(), pushes: [], fetches: 0 };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Every kind of trash due at once: the most the purge can cost. */
const fullTrash = (): Row[] => ['lesson', 'quiz', 'topic', 'resource'].map((kind) => ({
  kind, id: `${kind}-1`, workspace_id: WS, storage_paths: kind === 'lesson' ? ['a/b'] : [], force: false,
}));

describe('subrequest budget', () => {
  it('never exceeds 50 a tick, and later ticks deliver the rest exactly once', async () => {
    world.devices = Array.from({ length: 40 }, (_, i) => device(i));
    world.trash = fullTrash();

    for (const at of ['07:00', '07:15', '07:30', '07:45', '08:00']) {
      const before = world.pushes.length;
      const used = await tick(`2026-12-11T${at}:00Z`);
      expect(used).toBeLessThanOrEqual(50);
      // Few enough that a tick killed for CPU time loses little.
      expect(world.pushes.length - before).toBeLessThanOrEqual(8);
      // Nothing is claimed that was not sent.
      expect(world.runs.length).toBe(world.pushes.length);
    }

    expect(world.pushes.length).toBe(40);
    expect(new Set(world.pushes).size).toBe(40);
  });

  it('does not send a morning reminder long after its time', async () => {
    world.devices = [device(1)];
    await tick('2026-12-11T09:00:00Z');
    expect(world.pushes).toEqual([]);
    expect(world.runs).toEqual([]);
  });

  it('never claims a task whose owner has no device, so they cannot starve the morning', async () => {
    world.tasks = Array.from({ length: 40 }, (_, i) => task(i, uid(50 + (i % 5))));
    world.devices = Array.from({ length: 5 }, (_, i) => device(i));

    expect(await tick('2026-12-11T07:00:00Z')).toBeLessThanOrEqual(50);
    expect(world.pushes.length).toBe(5);
    expect(world.tasks.every((t) => t.reminder_sent_at === null)).toBe(true);
  });

  it('serves both kinds in one tick when both are over budget', async () => {
    world.devices = Array.from({ length: 40 }, (_, i) => device(i));
    // Owners who are not due this morning, so every one of these is a task send.
    world.devices.push(device(70, { reminder_time: '18:00:00' }));
    world.tasks = Array.from({ length: 40 }, (_, i) => task(i, uid(70)));

    await tick('2026-12-11T07:00:00Z');

    const taskSends = world.pushes.filter((p) => p.endsWith('/70')).length;
    expect(taskSends).toBeGreaterThanOrEqual(4);
    expect(world.pushes.length - taskSends).toBeGreaterThanOrEqual(4);
    // Claimed tasks are exactly the sent ones; the rest wait for the next tick.
    expect(world.tasks.filter((t) => t.reminder_sent_at !== null).length).toBe(taskSends);
  });

  it('still sends a task to a teacher with more devices than one tick can reach', async () => {
    world.devices = Array.from({ length: 10 }, (_, i) =>
      device(i, { user_id: uid(1), reminder_time: '18:00:00' }));
    world.tasks = [task(1, uid(1))];

    await tick('2026-12-11T07:00:00Z');

    expect(world.pushes.length).toBe(8);
    expect(world.tasks[0]!.reminder_sent_at).not.toBeNull();
  });

  it('puts a task back when the send fails, and carries on past a broken key', async () => {
    world.devices = [device(1, { p256dh: 'AAAA' }), device(2)];
    world.tasks = [task(1, uid(1))];

    await tick('2026-12-11T07:00:00Z');

    expect(world.pushes).toEqual(['https://push.example.test/2']);
    expect(world.tasks[0]!.reminder_sent_at).toBeNull();
  });
});

describe('late-evening reminder times', () => {
  it.each(['23:46:00', '23:50:00', '23:59:00'])('fires %s on the first tick after midnight', async (time) => {
    world.devices = [device(1, { reminder_time: time })];

    await tick('2026-12-11T23:45:00Z');
    expect(world.pushes).toEqual([]);

    await tick('2026-12-12T00:00:00Z');
    await tick('2026-12-12T00:15:00Z');

    expect(world.pushes.length).toBe(1);
    // Recorded against the day it was due, not the day it went out.
    expect(world.runs.map((r) => r.run_date)).toEqual(['2026-12-11']);
  });
});
