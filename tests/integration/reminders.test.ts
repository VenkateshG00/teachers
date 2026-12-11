/** The database side of reminders (migration 0040), on real Postgres. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, isPermissionDenied, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';

let db: TestDb;
let ws: Workspace;
let n = 0;

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

async function subscribe(userId: string): Promise<{ id: string; endpoint: string }> {
  n += 1;
  const endpoint = `https://push.example.test/${n}`;
  const [row] = await db.asUser<{ id: string }>(
    userId,
    `insert into push_subscriptions (workspace_id, user_id, endpoint, p256dh, auth)
     values ($1, $2, $3, 'key', 'secret') returning id`,
    [ws.id, userId, endpoint],
  );
  return { id: row!.id, endpoint };
}

const exists = async (id: string): Promise<boolean> =>
  (await db.asService('select 1 from push_subscriptions where id = $1', [id])).length === 1;

const release = (userId: string, endpoint: string, p256dh: string, auth: string) =>
  db.asUser(userId, 'select app_release_push_endpoint($1, $2, $3)', [endpoint, p256dh, auth]);

describe('releasing a browser another account used', () => {
  it('needs the endpoint and both keys', async () => {
    const theirs = await subscribe(USERS.teacherA);

    await release(USERS.teacherB, theirs.endpoint, 'wrong', 'secret');
    await release(USERS.teacherB, theirs.endpoint, 'key', 'wrong');
    expect(await exists(theirs.id)).toBe(true);

    await release(USERS.teacherB, theirs.endpoint, 'key', 'secret');
    expect(await exists(theirs.id)).toBe(false);
  });

  it('does nothing for somebody outside the school or suspended', async () => {
    const theirs = await subscribe(USERS.teacherA);
    await release(USERS.outsider, theirs.endpoint, 'key', 'secret');
    await release(USERS.suspended, theirs.endpoint, 'key', 'secret');
    expect(await exists(theirs.id)).toBe(true);
  });
});

describe('claiming and recording', () => {
  const claim = async (ids: string[], date: string): Promise<string[]> => {
    const [row] = await db.asService<{ claimed: string[] }>(
      'select app_claim_reminders($1, $2::uuid[], $3::date[]) as claimed',
      [ws.id, ids, ids.map(() => date)],
    );
    return row!.claimed;
  };

  it('claims each device once per date', async () => {
    const one = await subscribe(USERS.teacherA);
    const two = await subscribe(USERS.teacherB);

    expect(await claim([one.id], '2026-12-11')).toEqual([one.id]);
    expect(await claim([one.id, two.id], '2026-12-11')).toEqual([two.id]);
    expect(await claim([one.id], '2026-12-12')).toEqual([one.id]);
  });

  it('records success, expiry and failure in one call', async () => {
    const ok = await subscribe(USERS.teacherA);
    const gone = await subscribe(USERS.teacherA);
    const flaky = await subscribe(USERS.teacherA);
    await claim([flaky.id], '2026-12-11');
    await db.asService('update push_subscriptions set failure_count = 9 where id = $1', [flaky.id]);

    await db.asService('select app_record_push_results($1::jsonb)', [JSON.stringify([
      { id: ok.id, ok: true, expired: false, status: 201, run_date: null },
      { id: gone.id, ok: false, expired: true, status: 410, run_date: null },
      { id: flaky.id, ok: false, expired: false, status: 500, run_date: '2026-12-11' },
    ])]);

    const rows = await db.asService<{ id: string; enabled: boolean; failure_count: number; sent: boolean }>(
      `select id, enabled, failure_count, last_success_at is not null as sent
         from push_subscriptions where id = any($1::uuid[])`,
      [[ok.id, gone.id, flaky.id]],
    );
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by(ok.id)).toMatchObject({ enabled: true, failure_count: 0, sent: true });
    expect(by(gone.id).enabled).toBe(false);
    expect(by(flaky.id)).toMatchObject({ enabled: false, failure_count: 10 });

    const [run] = await db.asService<{ status: string; detail: string }>(
      'select status, detail from reminder_runs where subscription_id = $1',
      [flaky.id],
    );
    expect(run).toEqual({ status: 'failed', detail: 'status 500' });
  });

  it('counts one outage once, however many sends it broke in the tick', async () => {
    const device = await subscribe(USERS.teacherA);
    await db.asService('update push_subscriptions set failure_count = 8 where id = $1', [device.id]);
    const failure = { id: device.id, ok: false, expired: false, status: 503, run_date: null };

    await db.asService('select app_record_push_results($1::jsonb)', [JSON.stringify([failure, failure, failure])]);

    const [row] = await db.asService('select enabled, failure_count from push_subscriptions where id = $1', [device.id]);
    expect(row).toEqual({ enabled: true, failure_count: 9 });
  });

  it('is closed to a signed-in teacher', async () => {
    for (const sql of [
      `select app_claim_reminders('${ws.id}', '{}'::uuid[], '{}'::date[])`,
      `select app_record_push_results('[]'::jsonb)`,
    ]) {
      await expect(db.asUser(USERS.teacherA, sql)).rejects.toSatisfy(isPermissionDenied);
    }
  });
});
