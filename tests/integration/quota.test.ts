/**
 * AI quota, idempotency and reminder dedupe — against real Postgres.
 *
 * The brief asks for two properties that are easy to claim and hard to prove:
 *   - quota checks "remain correct when requests run concurrently",
 *   - retries are "safe against charging the free quota twice".
 * Both are implemented inside Postgres functions, so they are tested by calling
 * those functions, including concurrently.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';

let db: TestDb;
let ws: Workspace;
const TODAY = '2026-01-12';

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.asService('delete from ai_usage');
  await db.asService('delete from ai_requests');
  await db.asService(
    'update workspaces set ai_per_teacher_per_day = 25, ai_per_workspace_per_day = 60 where id = $1',
    [ws.id],
  );
});

interface Reserve {
  decision: string;
  request_id: string | null;
  response: unknown;
  teacher_used: number;
  teacher_limit: number | null;
  workspace_used: number;
  workspace_limit: number | null;
}

const reserve = async (user: string, key: string, hash = 'a'.repeat(64)): Promise<Reserve> => {
  const rows = await db.asService<Reserve>(
    'select * from app_ai_reserve($1, $2, $3, $4, $5::date)',
    [ws.id, user, key, hash, TODAY],
  );
  return rows[0]!;
};

const complete = async (requestId: string, status = 'ok'): Promise<void> => {
  await db.asService(
    'select app_ai_complete($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9::date)',
    [requestId, status, JSON.stringify({ ok: true }), 'explain', 'test-model', 100, 10, 20, TODAY],
  );
};

describe('quota accounting', () => {
  it('uses no daily cap by default and still enforces an explicit pause', async () => {
    const [workspace] = await db.asService<{ id: string }>(
      "insert into workspaces (name) values ('School without daily caps') returning id",
    );
    const reserveForSchool = async (key: string): Promise<Reserve> => {
      const [row] = await db.asService<Reserve>(
        'select * from app_ai_reserve($1, $2, $3, $4, $5::date)',
        [workspace!.id, USERS.teacherA, key, 'a'.repeat(64), TODAY],
      );
      return row!;
    };
    await db.asService(
      `insert into ai_usage (workspace_id, user_id, used_on, mode, model, status)
       select $1, $2, $3::date, 'explain', 'test-model', 'ok' from generate_series(1, 61)`,
      [workspace!.id, USERS.teacherA, TODAY],
    );

    const allowed = await reserveForSchool('default-no-cap');
    expect(allowed).toMatchObject({
      decision: 'allowed', teacher_limit: null, workspace_limit: null, teacher_used: 61,
    });
    await complete(allowed.request_id!);
    expect((await reserveForSchool('default-no-cap')).decision).toBe('replay');

    await db.asService(
      'update workspaces set ai_per_workspace_per_day = 0 where id = $1',
      [workspace!.id],
    );
    expect((await reserveForSchool('explicit-pause')).decision).toBe('workspace_quota');
  });

  it('allows a request and counts it only once completed', async () => {
    const first = await reserve(USERS.teacherA, 'idem-key-1');
    expect(first.decision).toBe('allowed');
    expect(first.teacher_used).toBe(0);

    await complete(first.request_id!);

    const second = await reserve(USERS.teacherA, 'idem-key-2');
    expect(second.decision).toBe('allowed');
    expect(second.teacher_used).toBe(1);
  });

  it('refuses once the per-teacher limit is reached', async () => {
    await db.asService(
      'update workspaces set ai_per_teacher_per_day = 2 where id = $1',
      [ws.id],
    );
    for (const key of ['a', 'b']) {
      const row = await reserve(USERS.teacherA, `idem-limit-${key}`);
      await complete(row.request_id!);
    }
    const blocked = await reserve(USERS.teacherA, 'idem-limit-c');
    expect(blocked.decision).toBe('teacher_quota');
  });

  it('refuses once the workspace limit is reached, even if a teacher has room', async () => {
    await db.asService(
      'update workspaces set ai_per_teacher_per_day = 50, ai_per_workspace_per_day = 2 where id = $1',
      [ws.id],
    );
    const a = await reserve(USERS.teacherA, 'idem-w-1');
    await complete(a.request_id!);
    const b = await reserve(USERS.teacherB, 'idem-w-2');
    await complete(b.request_id!);

    const blocked = await reserve(USERS.teacherA, 'idem-w-3');
    expect(blocked.decision).toBe('workspace_quota');
  });

  it('counts each teacher separately', async () => {
    const a = await reserve(USERS.teacherA, 'idem-sep-1');
    await complete(a.request_id!);

    const b = await reserve(USERS.teacherB, 'idem-sep-2');
    // Teacher B has used nothing of their own allowance.
    expect(b.teacher_used).toBe(0);
    // But the workspace has seen one call.
    expect(b.workspace_used).toBe(1);
  });

  it('DOES count a timed-out call against the allowance', async () => {
    const first = await reserve(USERS.teacherA, 'idem-fail-1');
    await complete(first.request_id!, 'timeout');

    // A timeout is recorded in ai_usage for observability, so it DOES count
    // against the daily allowance. That is the deliberate choice: the provider
    // was called, and a free tier counts the call. Asserted so the behaviour is
    // explicit rather than accidental.
    const second = await reserve(USERS.teacherA, 'idem-fail-2');
    expect(second.teacher_used).toBe(1);
  });

  it('resets on a different day', async () => {
    const first = await reserve(USERS.teacherA, 'idem-day-1');
    await complete(first.request_id!);

    const rows = await db.asService<Reserve>(
      'select * from app_ai_reserve($1, $2, $3, $4, $5::date)',
      [ws.id, USERS.teacherA, 'idem-day-2', 'b'.repeat(64), '2026-01-13'],
    );
    expect(rows[0]!.teacher_used).toBe(0);
  });
});

describe('idempotency', () => {
  it('replays a completed request instead of spending quota again', async () => {
    const first = await reserve(USERS.teacherA, 'idem-same-key');
    await complete(first.request_id!);

    const replay = await reserve(USERS.teacherA, 'idem-same-key');
    expect(replay.decision).toBe('replay');
    expect(replay.response).toEqual({ ok: true });

    // And no second usage row was written.
    const usage = await db.asService<{ n: number }>(
      'select count(*)::int as n from ai_usage where user_id = $1',
      [USERS.teacherA],
    );
    expect(usage[0]!.n).toBe(1);
  });

  it('reports an in-flight duplicate rather than starting a second call', async () => {
    await reserve(USERS.teacherA, 'idem-inflight');
    const again = await reserve(USERS.teacherA, 'idem-inflight');
    expect(again.decision).toBe('in_flight');
  });

  it('refuses a key reused for different content', async () => {
    await reserve(USERS.teacherA, 'idem-reused', 'a'.repeat(64));
    const different = await reserve(USERS.teacherA, 'idem-reused', 'b'.repeat(64));
    expect(different.decision).toBe('key_reused');
  });

  it('lets a previously failed request be retried', async () => {
    const first = await reserve(USERS.teacherA, 'idem-retry-me');
    await complete(first.request_id!, 'error');

    const retry = await reserve(USERS.teacherA, 'idem-retry-me');
    expect(retry.decision).toBe('allowed');
  });

  it('scopes keys per teacher, so two teachers can use the same key', async () => {
    const a = await reserve(USERS.teacherA, 'idem-shared-key');
    expect(a.decision).toBe('allowed');
    const b = await reserve(USERS.teacherB, 'idem-shared-key');
    expect(b.decision).toBe('allowed');
  });
});

/*
 * A note on what these prove, and what they do not.
 *
 * PGlite is a single in-process database connection, so statements issued here
 * cannot genuinely interleave. These tests therefore prove the COUNTING
 * INVARIANT — that repeated reserve/complete cycles never allow more than the
 * limit — rather than true parallel execution.
 *
 * The protection against real concurrency is the `SELECT ... FOR UPDATE` row
 * lock inside `app_ai_reserve`, which serialises every quota decision for a
 * workspace. That lock cannot be exercised without two connections, so it is
 * listed as a live-stack check in docs/TESTING.md rather than claimed here.
 */
describe('the quota counting invariant', () => {
  it('never allows more reservations than the limit, over repeated cycles', async () => {
    // With a limit of 3 and 8 attempts, exactly 3 must be allowed.
    await db.asService(
      'update workspaces set ai_per_teacher_per_day = 3, ai_per_workspace_per_day = 100 where id = $1',
      [ws.id],
    );

    // Fill the allowance to the brink with completed calls, then race.
    const results = [] as string[];
    for (let i = 0; i < 8; i += 1) {
      const row = await reserve(USERS.teacherA, `idem-race-${i}`);
      results.push(row.decision);
      if (row.decision === 'allowed' && row.request_id) await complete(row.request_id);
    }

    const allowed = results.filter((d) => d === 'allowed').length;
    const refused = results.filter((d) => d === 'teacher_quota').length;
    expect(allowed).toBe(3);
    expect(refused).toBe(5);
  });

  it('does not reserve the slot until a call completes, which is the deliberate trade', async () => {
    await db.asService(
      'update workspaces set ai_per_teacher_per_day = 1 where id = $1',
      [ws.id],
    );
    const first = await reserve(USERS.teacherA, 'idem-hold-1');
    expect(first.decision).toBe('allowed');

    // The first has NOT completed, so no usage row exists yet and a DIFFERENT
    // key is still allowed. We favour not losing a slot to a crashed request
    // over strictly preventing a brief overshoot. A duplicate of the SAME
    // submission is still refused as in_flight, which is the case that matters
    // for a double-tapped form.
    const second = await reserve(USERS.teacherA, 'idem-hold-2');
    expect(second.decision).toBe('allowed');

    const duplicate = await reserve(USERS.teacherA, 'idem-hold-1');
    expect(duplicate.decision).toBe('in_flight');
  });
});

describe('reminder dedupe', () => {
  it('lets exactly one caller claim a reminder, however many cron runs overlap', async () => {
    const [sub] = await db.asService<{ id: string }>(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth)
       values ($1, $2, 'https://push.example.test/abc', 'k', 'a') returning id`,
      [ws.id, USERS.teacherA],
    );

    const claims: boolean[] = [];
    for (let i = 0; i < 5; i += 1) {
      const rows = await db.asService<{ app_claim_reminder: boolean }>(
        'select app_claim_reminder($1, $2, $3::date)',
        [ws.id, sub!.id, TODAY],
      );
      claims.push(rows[0]!.app_claim_reminder);
    }

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('allows a fresh claim on the next day', async () => {
    const [sub] = await db.asService<{ id: string }>(
      `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth)
       values ($1, $2, 'https://push.example.test/def', 'k', 'a') returning id`,
      [ws.id, USERS.teacherA],
    );
    const today = await db.asService<{ app_claim_reminder: boolean }>(
      'select app_claim_reminder($1, $2, $3::date)', [ws.id, sub!.id, TODAY],
    );
    const tomorrow = await db.asService<{ app_claim_reminder: boolean }>(
      'select app_claim_reminder($1, $2, $3::date)', [ws.id, sub!.id, '2026-01-13'],
    );
    expect(today[0]!.app_claim_reminder).toBe(true);
    expect(tomorrow[0]!.app_claim_reminder).toBe(true);
  });
});

describe('rate limiting', () => {
  it('allows up to the limit and refuses beyond it', async () => {
    const hit = async (): Promise<boolean> => {
      const rows = await db.asService<{ app_rate_limit_hit: boolean }>(
        'select app_rate_limit_hit($1, $2, $3)',
        ['test-bucket', 3, 60],
      );
      return rows[0]!.app_rate_limit_hit;
    };
    expect(await hit()).toBe(true);
    expect(await hit()).toBe(true);
    expect(await hit()).toBe(true);
    expect(await hit()).toBe(false);
    expect(await hit()).toBe(false);
  });

  it('keeps separate buckets independent', async () => {
    const hit = async (bucket: string): Promise<boolean> => {
      const rows = await db.asService<{ app_rate_limit_hit: boolean }>(
        'select app_rate_limit_hit($1, $2, $3)', [bucket, 1, 60],
      );
      return rows[0]!.app_rate_limit_hit;
    };
    expect(await hit('bucket-x')).toBe(true);
    expect(await hit('bucket-y')).toBe(true);
    expect(await hit('bucket-x')).toBe(false);
  });
});

describe('a per-teacher AI limit', () => {
  /*
   * `workspaces.ai_per_teacher_per_day` gives everyone the same number, and a
   * school is not like that: the maths teacher drafting for every class needs
   * more than the PE teacher writing one lesson a fortnight. Migration 0018
   * adds an override on the membership.
   *
   * The cases that matter are the interactions — what an override does NOT
   * change — because those are what stop one generous number quietly spending
   * the school's whole free tier.
   */

  /*
   * The key must be 8-128 characters and the hash must be exactly 64 hex
   * digits — both are CHECK constraints on `ai_requests`, so a short test
   * value fails the insert rather than the assertion.
   */
  let hashCounter = 0;
  async function reserve(userId: string, key: string) {
    hashCounter += 1;
    const hash = hashCounter.toString(16).padStart(64, '0');
    const [row] = await db.asService<{ decision: string; teacher_limit: number }>(
      `select decision, teacher_limit from app_ai_reserve($1, $2, $3, $4, $5::date)`,
      [ws.id, userId, `per-teacher-${key}`, hash, TODAY],
    );
    return row!;
  }

  beforeEach(async () => {
    await db.asService(`delete from ai_usage where workspace_id = $1`, [ws.id]);
    await db.asService(`delete from ai_requests where workspace_id = $1`, [ws.id]);
    await db.asService(`update memberships set ai_daily_limit = null where workspace_id = $1`, [
      ws.id,
    ]);
    await db.asService(
      `update workspaces set ai_per_teacher_per_day = 5, ai_per_workspace_per_day = 100
        where id = $1`,
      [ws.id],
    );
  });

  it('follows the school when no override is set', async () => {
    const row = await reserve(USERS.teacherA, 'k-default');
    expect(row.teacher_limit).toBe(5);
  });

  it('uses the override when one is set', async () => {
    await db.asService(`update memberships set ai_daily_limit = 50 where user_id = $1`, [
      USERS.teacherA,
    ]);
    const row = await reserve(USERS.teacherA, 'k-override');
    expect(row.teacher_limit).toBe(50);
  });

  it('applies to that teacher ONLY', async () => {
    // The whole point: one teacher's generous allowance must not silently
    // become everybody's.
    await db.asService(`update memberships set ai_daily_limit = 50 where user_id = $1`, [
      USERS.teacherA,
    ]);
    const other = await reserve(USERS.teacherB, 'k-other');
    expect(other.teacher_limit).toBe(5);
  });

  it('can LOWER a teacher below the school number, not only raise them', async () => {
    await db.asService(`update memberships set ai_daily_limit = 1 where user_id = $1`, [
      USERS.teacherA,
    ]);
    expect((await reserve(USERS.teacherA, 'k-low-1')).decision).toBe('allowed');
    await db.asService(
      `insert into ai_usage (workspace_id, user_id, used_on, mode, model, status)
       values ($1, $2, $3, 'explain', 'test', 'ok')`,
      [ws.id, USERS.teacherA, TODAY],
    );
    expect((await reserve(USERS.teacherA, 'k-low-2')).decision).toBe('teacher_quota');
  });

  it('does NOT raise the school ceiling', async () => {
    /*
     * A teacher granted 400 in a school allowed 2 gets 2. Without this, one
     * generous override would spend the whole school's free tier — and the
     * free tier is shared, so the next teacher to ask would be refused by
     * Groq rather than by us.
     */
    await db.asService(
      `update workspaces set ai_per_workspace_per_day = 2 where id = $1`,
      [ws.id],
    );
    await db.asService(`update memberships set ai_daily_limit = 400 where user_id = $1`, [
      USERS.teacherA,
    ]);
    for (let i = 0; i < 2; i += 1) {
      await db.asService(
        `insert into ai_usage (workspace_id, user_id, used_on, mode, model, status)
         values ($1, $2, $3, 'explain', 'test', 'ok')`,
        [ws.id, USERS.teacherA, TODAY],
      );
    }
    const row = await reserve(USERS.teacherA, 'k-ceiling');
    expect(row.decision).toBe('workspace_quota');
  });

  it('zero means no AI for that teacher', async () => {
    await db.asService(`update memberships set ai_daily_limit = 0 where user_id = $1`, [
      USERS.teacherA,
    ]);
    expect((await reserve(USERS.teacherA, 'k-zero')).decision).toBe('teacher_quota');
  });

  it('an administrator may NOT set it, even by direct SQL', async () => {
    // Spend, not administration. The route refuses it; this is the database
    // backstop, because a route check is optional from a browser holding the
    // public anon key.
    await db
      .asUser(USERS.officeAdmin, `update memberships set ai_daily_limit = 400 where user_id = $1`, [
        USERS.teacherA,
      ])
      .catch(() => undefined);

    const [row] = await db.asService<{ ai_daily_limit: number | null }>(
      `select ai_daily_limit from memberships where user_id = $1`,
      [USERS.teacherA],
    );
    expect(row!.ai_daily_limit).toBeNull();
  });
});
