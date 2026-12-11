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
 * What this does NOT cover: the live Supabase connection, Auth API and Storage.
 * Those are listed as owner-run checks in docs/BACKUP_RESTORE.md.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';
import { TABLES, EPHEMERAL_TABLES } from '../../scripts/lib/tables.mjs';
import { exportTable, importTables, repairLegacyDate } from '../../scripts/lib/dump.mjs';
import type { Row } from '../../scripts/lib/dump.mjs';
import { createAccounts, exportAccounts } from '../../scripts/lib/accounts.mjs';
import type { Account } from '../../scripts/lib/accounts.mjs';
import pg from 'pg';

let db: TestDb;
let ws: Workspace;

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

async function exportAll(): Promise<Map<string, Row[]>> {
  const dump = new Map<string, Row[]>();
  for (const table of TABLES) dump.set(table, await exportTable(db.raw, table));
  return dump;
}

/** The real restore, fed through JSON text as it would be from a file. */
async function restoreAll(dump: Map<string, Row[]>): Promise<void> {
  await importTables(db.raw, (table) => JSON.parse(JSON.stringify(dump.get(table) ?? [])) as Row[]);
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

describe('what a restore must not trip over', () => {
  it('restores a library entry that points at an uploaded file', async () => {
    const [file] = await db.asService<{ id: string }>(
      `insert into attachments (workspace_id, owner_id, storage_path, content_type, size_bytes)
       values ($1, $2, $3, 'application/pdf', 10) returning id`,
      [ws.id, USERS.teacherA, `${ws.id}/${USERS.teacherA}/${ws.teacherALessonId}`],
    );
    await db.asService(
      `insert into resources (workspace_id, owner_id, title, kind, attachment_id)
       values ($1, $2, 'A file', 'file', $3)`,
      [ws.id, USERS.teacherA, file!.id],
    );
    await expect(restoreAll(await exportAll())).resolves.toBeUndefined();
  });

  it('does not let triggers rewrite restored rows, and leaves them switched on', async () => {
    await db.asService(
      `insert into terms (workspace_id, name, start_date, end_date)
       values ($1, 'T', '2030-01-01', '2030-12-31')`,
      [ws.id],
    );
    const dump = await exportAll();
    dump.get('lessons')![0]!.period_date = '2030-06-01';
    dump.get('lessons')![0]!.term_id = null;
    await restoreAll(dump);

    const lesson = dump.get('lessons')![0]!.id;
    const [row] = await db.asService<{ term_id: string | null }>(
      'select term_id from lessons where id = $1',
      [lesson],
    );
    expect(row!.term_id).toBeNull();
    const [off] = await db.asService<{ n: number }>(
      `select count(*)::int as n from pg_trigger where not tgisinternal and tgenabled = 'D'`,
    );
    expect(off!.n).toBe(0);
  });

  it('lets a default apply to a date column the backup predates', async () => {
    await db.raw.query(`alter table tasks add column zz_date date not null default '2030-01-01'`);
    try {
      const dump = await exportAll();
      for (const row of dump.get('tasks')!) delete row.zz_date;
      await expect(restoreAll(dump)).resolves.toBeUndefined();
    } finally {
      await db.raw.query('alter table tasks drop column zz_date');
    }
  });

  it('can write the next audit event afterwards', async () => {
    const insert = () =>
      db.asService(
        `insert into audit_events (workspace_id, actor_id, action, target_type, target_id)
         values ($1, $2, 'after.restore', 'lesson', $3)`,
        [ws.id, USERS.admin, ws.teacherALessonId],
      );
    await insert();
    const dump = await exportAll();
    // A target that has never issued these ids, which is what a new project is.
    await db.raw.query(`select setval(pg_get_serial_sequence('audit_events', 'id'), 1, false)`);
    await restoreAll(dump);
    await expect(insert()).resolves.toBeDefined();
  });
});

describe('dates and times', () => {
  const read = async (): Promise<unknown> => {
    const q = async (sql: string): Promise<unknown> => (await db.raw.query(sql)).rows;
    return {
      calendar: await q('select date::text, kind from calendar_days order by date'),
      tasks: await q('select title, due_date::text, remind_at::text, created_at::text from tasks order by title'),
      slots: await q('select id, start_time::text, active_from::text from schedule_slots order by id'),
      days: await q('select teaching_days::text from workspaces'),
    };
  };

  beforeAll(async () => {
    // Month, year and leap boundaries are where a one-day shift hurts most.
    for (const date of ['2026-01-01', '2026-03-01', '2028-02-29', '2026-12-31']) {
      await db.asService(
        `insert into calendar_days (workspace_id, date, kind, label) values ($1, $2, 'holiday', 'x')`,
        [ws.id, date],
      );
    }
    await db.asService(
      `insert into tasks (workspace_id, owner_id, title, due_date, remind_at, created_at)
       values ($1, $2, 'dated', '2026-01-12', '2026-01-12 00:15:00.123456+05:30', '2026-01-11 23:59:59.999999+00')`,
      [ws.id, USERS.teacherA],
    );
  });

  it('come back identical, to the microsecond', async () => {
    const before = await read();
    await restoreAll(await exportAll());
    expect(await read()).toEqual(before);
  });

  it('are written as calendar days, not instants', async () => {
    const dump = await exportAll();
    expect(dump.get('calendar_days')!.map((r) => r.date)).toContain('2028-02-29');
  });
});

describe('restoring a backup taken before format 2', () => {
  // East of UTC+12 the rounding goes the wrong way, which no school here is.
  const zones = ['Asia/Kolkata', 'UTC', 'America/New_York'];

  it.each(zones)('recovers the day written on a %s machine', (zone) => {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    try {
      // Exactly what the old script did: pg parses, JSON.stringify writes.
      const parse = pg.types.getTypeParser(1082) as (v: string) => Date;
      for (const day of ['2026-01-01', '2028-02-29', '2026-12-31']) {
        expect(repairLegacyDate(JSON.parse(JSON.stringify(parse(day))))).toBe(day);
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('restores shifted dates, array literals and since-dropped columns', async () => {
    const dump = await exportAll();
    const task = dump.get('tasks')!.find((r) => r.title === 'dated')!;
    task.due_date = '2026-01-11T18:30:00.000Z';
    task.a_column_since_dropped = true;
    // pg returned an enum array as its literal text.
    const days = dump.get('workspaces')![0]!.teaching_days as string[];
    expect(days.length).toBeGreaterThan(0);
    dump.get('workspaces')![0]!.teaching_days = `{${days.join(',')}}`;
    dump.set('teacher_ai_keys', [{ provider: 'nvidia', pending_verification: false }]);

    await restoreAll(dump);

    const [row] = await db.asService<{ due_date: string }>(
      `select due_date::text from tasks where title = 'dated'`,
    );
    expect(row!.due_date).toBe('2026-01-12');
    const [w] = await db.asService<{ d: string }>('select teaching_days::text as d from workspaces');
    expect(w!.d).toBe(`{${days.join(',')}}`);
  });

  it('leaves the target untouched when a row cannot be restored', async () => {
    const dump = await exportAll();
    dump.get('tasks')![0]!.owner_id = '00000000-0000-4000-8000-0000000000ff';
    const before = await exportAll();
    await expect(restoreAll(dump)).rejects.toThrow();
    expect((await exportAll()).get('tasks')).toEqual(before.get('tasks'));
  });
});

describe('restoring into a new project', () => {
  it('exports accounts with no password hash or token', async () => {
    const accounts = await exportAccounts(db.raw);
    expect(accounts.map((a) => a.id)).toContain(USERS.teacherA);
    for (const account of accounts) {
      expect(Object.keys(account).sort()).toEqual(['email', 'emailConfirmed', 'id']);
    }
  });

  it('succeeds once the accounts are recreated under their ids', async () => {
    const dump = await exportAll();
    const accounts: Account[] = await exportAccounts(db.raw);
    const fresh = await createTestDb();
    try {
      const load = (table: string): Row[] => JSON.parse(JSON.stringify(dump.get(table))) as Row[];
      await expect(importTables(fresh.raw, load)).rejects.toThrow(/foreign key/);

      // GoTrue's admin API, as far as a restore uses it: the insert fires the
      // same `on_auth_user_created` trigger a real project does.
      const admin = (async (_url: string, init: RequestInit = {}) => {
        if (init.method !== 'POST') return new Response('{}', { status: 404 });
        const user = JSON.parse(init.body as string) as {
          id: string;
          email: string;
          email_confirm: boolean;
        };
        await fresh.raw.query(
          `insert into auth.users (id, email, email_confirmed_at)
           values ($1, $2, case when $3::boolean then now() end)`,
          [user.id, user.email, user.email_confirm],
        );
        return Response.json({ id: user.id });
      }) as typeof fetch;

      const result = await createAccounts({
        accounts,
        url: 'https://target.supabase.co',
        key: 'k',
        fetch: admin,
      });
      expect(result.failed).toEqual([]);
      await expect(importTables(fresh.raw, load)).resolves.toBeGreaterThan(20);
      expect(await exportAccounts(fresh.raw)).toEqual(accounts);
    } finally {
      await fresh.close();
    }
  }, 60_000);
});
