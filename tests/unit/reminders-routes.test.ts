/** The push subscription routes, asserted by the PostgREST requests they send. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../shared/errors.js';
import { Router, errorResponse } from '../../worker/http.js';
import { registerMeRoutes } from '../../worker/routes/core.js';
import type { AuthedContext } from '../../worker/context.js';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc:def';
const BODY = { endpoint: ENDPOINT, keys: { p256dh: 'key', auth: 'secret' }, reminderTime: '07:00' };

interface Sent {
  method: string;
  url: URL;
  body: unknown;
}

async function call(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  answer: (sent: Sent) => Response | undefined = () => undefined,
): Promise<{ status: number; sent: Sent[] }> {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const one: Sent = {
      method: init?.method ?? 'GET',
      url: new URL(input),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(one);
    return answer(one) ?? new Response('[]');
  });

  const router = new Router<AuthedContext>();
  registerMeRoutes(router);
  const url = new URL(`https://school.example.test${path}`);
  const ctx = {
    request: new Request(url, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
    url,
    env: { SUPABASE_URL: 'https://project.supabase.test', SUPABASE_ANON_KEY: 'anon' },
    config: { capabilities: { push: true } },
    principal: { user: { userId: 'me', token: 't' }, membership: { workspaceId: 'ws' } },
  } as unknown as AuthedContext;

  const match = router.match(method, url.pathname)!;
  try {
    return { status: (await match.handler(ctx, match.params)).status, sent };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { status: errorResponse(error, 'test').status, sent };
  }
}

afterEach(() => vi.unstubAllGlobals());

const conflict = () => new Response('{}', { status: 409 });

describe('push subscription routes', () => {
  it('matches an endpoint literally, without quotes around it', async () => {
    const { sent } = await call('DELETE', `/api/push/subscribe?endpoint=${encodeURIComponent(ENDPOINT)}`, undefined);
    expect(sent[0]!.url.searchParams.get('endpoint')).toBe(`eq.${ENDPOINT}`);
    expect(sent[0]!.url.searchParams.get('user_id')).toBe('eq.me');
  });

  it('refuses an empty endpoint rather than deleting every device', async () => {
    const { status, sent } = await call('DELETE', '/api/push/subscribe?endpoint=', undefined);
    expect(status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('releases the previous account only after a conflict, by endpoint and keys', async () => {
    let inserts = 0;
    const { status, sent } = await call('POST', '/api/push/subscribe', BODY, (s) => {
      if (s.method === 'POST' && s.url.pathname.endsWith('/push_subscriptions')) {
        inserts += 1;
        if (inserts === 1) return conflict();
      }
      return undefined;
    });
    expect(status).toBe(201);
    const release = sent.find((s) => s.url.pathname.endsWith('/rpc/app_release_push_endpoint'))!;
    expect(release.body).toEqual({ p_endpoint: ENDPOINT, p_p256dh: 'key', p_auth: 'secret' });
    expect(inserts).toBe(2);
  });

  it('stays a conflict when the keys do not match', async () => {
    const { status } = await call('POST', '/api/push/subscribe', BODY, (s) =>
      s.method === 'POST' && s.url.pathname.endsWith('/push_subscriptions') ? conflict() : undefined,
    );
    expect(status).toBe(409);
  });

  it('returns each device endpoint, so a browser can recognise its own row', async () => {
    const { sent } = await call('GET', '/api/push/status', undefined);
    expect(sent[0]!.url.searchParams.get('select')!.split(',')).toContain('endpoint');
  });
});
