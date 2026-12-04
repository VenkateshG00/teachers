/**
 * Backup and restore, exercised against real Postgres.
 *
 * The brief requires recovery to be verified, not just documented. The two
 * things that actually break a JSON-export restore are table ORDER (a child
 * inserted before its parent fails on a foreign key) and value fidelity (jsonb,
 * dates, arrays and nulls surviving the round trip). Both are asserted here
 * using the same table list `scripts/backup.mjs` exports, so the test and the
 * script cannot drift apart.
 *
 * What this does NOT cover: the live Supabase connection and the storage object
 * bytes. Those are listed as owner-run checks in docs/BACKUP_RESTORE.md.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';
import { TABLES, EPHEMERAL_TABLES } from '../../scripts/lib/tables.mjs';

let db: TestDb;
let ws: Workspace;

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

type Row = Record<string, unknown>;

async function exportAll(): Promise<Map<string, Row[]>> {
  const dump = new Map<string, Row[]>();
  for (const table of TABLES) {
    dump.set(table, await db.asService<Row>(`select * from ${table}`));
  }
  return dump;
}

/** Mirrors the restore script: clear children first, then insert parents first. */
/**
 * Tables whose primary key the database generates and will not accept a value
 * for. `audit_events.id` is `bigint generated always as identity` (migration
 * 0005). Mirrors the lookup `scripts/restore.mjs` does against
 * `information_schema`; hard-coded here because the harness has one schema.
 */
const IDENTITY_TABLES = new Set(['audit_events']);

async function restoreAll(dump: Map<string, Row[]>): Promise<void> {
  for (const table of [...TABLES].reverse()) {
    await db.asService(`delete from ${table}`);
  }

  for (const table of TABLES) {
    const rows = dump.get(table) ?? [];
    if (rows.length === 0) continue;

    const columns = Object.keys(rows[0]!);
    const quoted = columns.map((c) => `"${c}"`).join(', ');
    /*
     * `overriding system value`, matching scripts/restore.mjs. Postgres refuses
     * an explicit value for a GENERATED ALWAYS column, so a restore of any
     * backup holding audit rows failed outright at that table. This helper is a
     * reimplementation of the real script and must not drift from it.
     */
    const overriding = IDENTITY_TABLES.has(table) ? ' overriding system value' : '';

    for (const row of rows) {
      const values = columns.map((column) => {
        const value = row[column];
        return value !== null && typeof value === 'object' && !(value instanceof Date)
          ? JSON.stringify(value)
          : value;
      });
      const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
      await db.asService(
        `insert into ${table} (${quoted})${overriding} values (${placeholders})`,
        values,
      );
    }

    /*
     * Move the sequence past the restored rows, as the real script does.
     * Restoring explicit ids does not advance it, so the first row written
     * after a recovery would collide with a restored one -- hours after the
     * restore looked successful.
     */
    /*
     * The real script also moves the identity sequence past the restored rows
     * here, and this harness deliberately does NOT.
     *
     * `setval` needs UPDATE on the sequence. `0010_grants.sql` gives
     * `service_role` only `usage, select`, which is correct -- a restore runs
     * as the database owner over DATABASE_URL, not as the service role -- and
     * this harness can only act as `service_role`. Granting more here to make
     * a test pass is exactly the mistake the note above `migrationFiles` in
     * tests/support/db.ts records: invented privileges once made every test
     * green while production refused every query.
     *
     * So the sequence reset is covered by scripts/restore.mjs and by the
     * production drill, and is NOT covered here. Said plainly rather than
     * faked.
     */
  }
}

describe('the backup table list', () => {
  it('names only tables that exist', async () => {
    const rows = await db.asService<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'public'`,
    );
    const actual = new Set(rows.map((r) => r.tablename));
    for (const table of TABLES) {
      expect(actual.has(table), `${table} is in the backup list but not in the schema`).toBe(true);
    }
  });

  it('covers every durable table, so nothing is silently left out of a backup', async () => {
    // The excluded tables are ephemeral by design. If a new durable table
    // is added and not listed, this fails — which is the point: a table missing
    // from the backup is only discovered during a restore otherwise.
    const EPHEMERAL = new Set(EPHEMERAL_TABLES);
    const rows = await db.asService<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'public'`,
    );
    const durable = rows.map((r) => r.tablename).filter((t) => !EPHEMERAL.has(t));
    const listed = new Set(TABLES);

    const missing = durable.filter((t) => !listed.has(t));
    expect(missing, `these tables are not in the backup list: ${missing.join(', ')}`).toEqual([]);
  });
});

describe('a full round trip', () => {
  it('restores every row, in an order foreign keys accept', async () => {
    const before = await exportAll();
    const totalBefore = [...before.values()].reduce((sum, rows) => sum + rows.length, 0);
    expect(totalBefore).toBeGreaterThan(20); // the seeded workspace is not empty

    // This is the assertion that matters: if TABLES were ordered wrongly, the
    // insert would fail on a foreign key and this would throw.
    await restoreAll(before);

    const after = await exportAll();
    for (const table of TABLES) {
      expect(after.get(table)?.length, `${table} row count after restore`).toBe(
        before.get(table)?.length,
      );
    }
  });

  it('preserves a jsonb lesson body exactly', async () => {
    const [original] = await db.asService<{ id: string; body: Record<string, unknown> }>(
      'select id, body from lessons where id = $1',
      [ws.teacherALessonId],
    );
    expect(original).toBeDefined();

    await restoreAll(await exportAll());

    const [restored] = await db.asService<{ body: Record<string, unknown> }>(
      'select body from lessons where id = $1',
      [ws.teacherALessonId],
    );
    expect(restored!.body).toEqual(original!.body);

    // Spot-check deep content, not just shape: the seeded diagram's numbers are
    // what a teacher would notice going wrong.
    const sections = restored!.body.sections as Record<string, { diagrams: unknown[] }>;
    const diagram = sections.explanation?.diagrams[0] as Record<string, unknown>;
    expect(diagram).toMatchObject({ kind: 'groups', groups: 3, perGroup: 4, total: 12 });
  });

  it('preserves arrays, dates and nulls', async () => {
    const [before] = await db.asService<{
      teaching_days: string[];
      timezone: string;
    }>('select teaching_days, timezone from workspaces where id = $1', [ws.id]);

    await restoreAll(await exportAll());

    const [after] = await db.asService<{ teaching_days: string[]; timezone: string }>(
      'select teaching_days, timezone from workspaces where id = $1',
      [ws.id],
    );
    expect(after!.teaching_days).toEqual(before!.teaching_days);
    expect(after!.timezone).toBe('Asia/Kolkata');

    // A nullable column that was null must come back null, not an empty string.
    const [slot] = await db.asService<{ active_from: string | null }>(
      'select active_from from schedule_slots limit 1',
    );
    expect(slot!.active_from).toBeNull();
  });

  it('keeps membership roles and statuses intact', async () => {
    await restoreAll(await exportAll());
    const rows = await db.asService<{ role: string; status: string }>(
      'select role, status from memberships order by role',
    );
    expect(rows.some((r) => r.role === 'super_admin' && r.status === 'active')).toBe(true);
    expect(rows.filter((r) => r.role === 'teacher').length).toBeGreaterThanOrEqual(2);
  });

  it('leaves access control working after a restore', async () => {
    await restoreAll(await exportAll());

    // The policies are schema, not data, so they survive — but a restore that
    // mangled ownership columns would show up here as a cross-teacher leak.
    const theirs = await db.asUser<{ n: number }>(
      USERS.teacherB,
      'select count(*)::int as n from lessons',
    );
    expect(theirs[0]!.n).toBe(0);

    const mine = await db.asUser<{ n: number }>(
      USERS.teacherA,
      'select count(*)::int as n from lessons',
    );
    expect(mine[0]!.n).toBe(1);
  });
});

describe('a table whose primary key the database generates', () => {
  /*
   * `audit_events.id` is `bigint generated always as identity` (migration
   * 0005), and this is the case the round trip above could never exercise: the
   * seeded fixture writes no audit rows, so the table was skipped as empty and
   * the restore looked fine. Production had twenty of them, and restoring a
   * real backup failed outright at that table with "cannot insert a
   * non-DEFAULT value into column".
   *
   * Found by taking an actual production backup and restoring it into a
   * database rebuilt from the migrations -- the drill in
   * docs/BACKUP_RESTORE.md section 6, which until today had never been run.
   */
  it('restores its rows, keeping the original ids', async () => {
    await db.asService(
      `insert into audit_events (workspace_id, actor_id, action, target_type, target_id)
       values ($1, $2, 'test.action', 'lesson', $3)`,
      [ws.id, USERS.admin, ws.teacherALessonId],
    );

    const before = await exportAll();
    const audits = before.get('audit_events') ?? [];
    expect(audits.length, 'the fixture must hold an audit row or this proves nothing')
      .toBeGreaterThan(0);

    await restoreAll(before);

    const after = await exportAll();
    expect(after.get('audit_events')?.length).toBe(audits.length);
    expect((after.get('audit_events')![0] as { id: unknown }).id).toEqual(
      (audits[0] as { id: unknown }).id,
    );
  });
});
