/**
 * The read-only "view as" client.
 *
 * This is the one deliberate exception to teacher isolation in the whole
 * product, so what it CANNOT do matters more than what it can. The owner was
 * offered full login and chose read-only after seeing the trade: in a
 * full-login session a teacher's lesson history would record the teacher as
 * having made the edit, so on the day there is a disagreement about a pupil's
 * mark the data could not answer the question.
 *
 * `viewAsClient` therefore goes through the service-role key -- which bypasses
 * RLS, the thing this codebase otherwise refuses to do casually (ADR-002) --
 * and replaces RLS with three narrower guarantees, all tested here:
 *
 *   1. every read is pinned to the target's `owner_id`, built internally and
 *      never taken from the caller;
 *   2. tables are allowlisted, so a table added to the product is invisible
 *      until someone decides otherwise;
 *   3. writes throw, so a view-as session cannot edit a lesson, spend the
 *      teacher's AI quota, or record a mark in their name.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { viewAsClient } from '../../worker/supabase.js';
import type { Env } from '../../worker/env.js';
import { ApiError } from '../../shared/errors.js';

const TARGET = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = '33333333-3333-4333-8333-333333333333';

function env(): Env {
  return {
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  } as unknown as Env;
}

let requests: { url: string; init: RequestInit }[] = [];

function stubFetch(body: unknown = []): void {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  requests = [];
});

describe('reads are pinned to one teacher', () => {
  it('appends the owner filter even when the caller passes none', async () => {
    stubFetch();
    await viewAsClient(TARGET, env()).select('lessons', { select: 'id' });

    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get('owner_id')).toBe(`eq.${TARGET}`);
  });

  it('keeps the caller filters AND adds its own', async () => {
    stubFetch();
    await viewAsClient(TARGET, env()).select('lessons', {
      select: 'id',
      filters: [['workspace_id', 'eq', WORKSPACE]],
    });

    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get('workspace_id')).toBe(`eq.${WORKSPACE}`);
    expect(url.searchParams.get('owner_id')).toBe(`eq.${TARGET}`);
  });

  it('cannot be redirected at another teacher by a caller-supplied owner filter', async () => {
    /*
     * The filter is appended LAST. A route that passed its own `owner_id`
     * cannot displace the pin -- PostgREST ANDs repeated parameters, so a
     * conflicting pair matches nothing rather than widening the result.
     */
    const OTHER = '44444444-4444-4444-8444-444444444444';
    stubFetch();
    await viewAsClient(TARGET, env()).select('lessons', {
      select: 'id',
      filters: [['owner_id', 'eq', OTHER]],
    });

    const url = new URL(requests[0]!.url);
    expect(url.searchParams.getAll('owner_id')).toContain(`eq.${TARGET}`);
  });

  it('does not pin an owner on the shared catalogue, which has none', async () => {
    // Shared subjects have `owner_id IS NULL`. Pinning an owner would return
    // nothing and the view would look empty rather than shared.
    stubFetch();
    await viewAsClient(TARGET, env()).select('subjects', {
      select: 'id',
      filters: [['workspace_id', 'eq', WORKSPACE]],
    });

    const url = new URL(requests[0]!.url);
    expect(url.searchParams.get('owner_id')).toBeNull();
  });
});

describe('the table allowlist fails closed', () => {
  it('refuses a table it does not know', async () => {
    // A table added to the product is invisible to view-as until someone
    // decides it should be visible. The omission denies rather than permits.
    await expect(viewAsClient(TARGET, env()).select('memberships')).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it('refuses the audit log and AI usage', async () => {
    // Administration data, reached through the admin screens as themselves --
    // not through a teacher's eyes.
    await expect(viewAsClient(TARGET, env()).select('audit_events')).rejects.toBeInstanceOf(
      ApiError,
    );
    await expect(viewAsClient(TARGET, env()).select('ai_usage')).rejects.toBeInstanceOf(ApiError);
  });

  it('never issues a request for a refused table', async () => {
    // Refused before the network, so a mistake cannot leak rows into a log.
    stubFetch();
    await viewAsClient(TARGET, env())
      .select('memberships')
      .catch(() => undefined);
    expect(requests).toHaveLength(0);
  });

  it('allows the tables a teacher own screens are built from', async () => {
    stubFetch();
    const db = viewAsClient(TARGET, env());
    for (const table of [
      'lessons',
      'quizzes',
      'quiz_results',
      'class_logs',
      'carry_forwards',
      'tasks',
      'syllabus_topics',
      'schedule_slots',
      'classes',
    ]) {
      await expect(db.select(table, { select: 'id' })).resolves.toBeDefined();
    }
  });
});

describe('a view-as session cannot write', () => {
  it('refuses insert', async () => {
    // Cannot record a mark, a class log or a carry-forward in the teacher's
    // name. This is the entire difference from impersonation.
    await expect(viewAsClient(TARGET, env()).insert('lessons', {})).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it('refuses update', async () => {
    await expect(
      viewAsClient(TARGET, env()).update('lessons', {}, { filters: [] }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('refuses delete', async () => {
    await expect(
      viewAsClient(TARGET, env()).delete('lessons', { filters: [] }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('refuses rpc, so it cannot spend the teacher AI quota', async () => {
    // `app_ai_reserve` is an rpc. Without this, a view-as session could consume
    // a teacher's daily allowance on a free tier.
    await expect(viewAsClient(TARGET, env()).rpc('app_ai_reserve', {})).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it('issues no request at all when a write is attempted', async () => {
    stubFetch();
    const db = viewAsClient(TARGET, env());
    await db.insert('lessons', {}).catch(() => undefined);
    await db.update('lessons', {}, { filters: [] }).catch(() => undefined);
    await db.delete('lessons', { filters: [] }).catch(() => undefined);
    await db.rpc('anything', {}).catch(() => undefined);
    expect(requests).toHaveLength(0);
  });

  it('says WHY it refused, so the message is actionable', async () => {
    try {
      await viewAsClient(TARGET, env()).insert('lessons', {});
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as ApiError).code).toBe('forbidden');
      expect(String((error as ApiError).message)).toBeTruthy();
    }
  });
});
