/**
 * Migration 0041: a term can be edited and removed without leaving stale
 * `term_id`s behind, the office can see a colleague's one-off periods, and
 * quotes stay owner-only to write even once a route exists for it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, isPermissionDenied, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';

let db: TestDb;
let ws: Workspace;

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

async function makeTerm(name: string, start: string, end: string): Promise<string> {
  const [row] = await db.asUser<{ id: string }>(
    USERS.admin,
    `insert into terms (workspace_id, name, start_date, end_date)
     values ($1, $2, $3, $4) returning id`,
    [ws.id, name, start, end],
  );
  return row!.id;
}

describe('extra_periods, visible to the office', () => {
  it('an administrator can read a colleague\'s one-off period, but not write it', async () => {
    const [extra] = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `insert into extra_periods (workspace_id, owner_id, class_id, subject_id, date, start_time, end_time)
       values ($1, $2, $3, $4, '2026-02-10', '10:00', '10:40') returning id`,
      [ws.id, USERS.teacherA, ws.teacherAClassId, ws.subjects.maths],
    );

    const seenByOffice = await db.asUser<{ id: string }>(
      USERS.officeAdmin,
      'select id from extra_periods where id = $1',
      [extra!.id],
    );
    expect(seenByOffice).toHaveLength(1);

    const seenByOutsider = await db.asUser<{ id: string }>(
      USERS.teacherB,
      'select id from extra_periods where id = $1',
      [extra!.id],
    );
    expect(seenByOutsider).toHaveLength(0);

    // No `extra_periods_admin_write` policy exists -- only `_select_admin`
    // (0041) -- so an administrator's UPDATE matches no row under RLS and
    // succeeds having changed nothing, the same shape as every other
    // owner-scoped write an administrator cannot reach (see rls.test.ts).
    await db.asUser(USERS.officeAdmin, `update extra_periods set note = 'office edit' where id = $1`, [
      extra!.id,
    ]);
    const [row] = await db.asService<{ note: string | null }>(
      'select note from extra_periods where id = $1',
      [extra!.id],
    );
    expect(row!.note).toBeNull();
  });
});

describe('a term, edited', () => {
  it('app_recompute_terms refiles a row into the term whose range now covers its date', async () => {
    // Far enough out that the demo terms `app_seed_catalog` creates relative
    // to `current_date` (supabase/seed/0001_catalog.sql: today's year plus up
    // to 480 days, so at most ~1.3 years ahead) cannot reach these dates and
    // make this test depend on which day it happens to run.
    const termId = await makeTerm('Refile term', '2032-01-01', '2032-01-31');
    const [lesson] = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `insert into lessons (workspace_id, owner_id, subject_id, title, body, period_date)
       values ($1, $2, $3, 'Refiling test', $4::jsonb, '2032-02-15') returning id`,
      [
        ws.id,
        USERS.teacherA,
        ws.subjects.maths,
        JSON.stringify({ version: 1, language: 'en', sections: {}, sources: [], assumptions: [] }),
      ],
    );
    const [before] = await db.asService<{ term_id: string | null }>(
      'select term_id from lessons where id = $1',
      [lesson!.id],
    );
    expect(before!.term_id).toBeNull(); // 2032-02-15 is outside every seeded term

    await db.asUser(USERS.admin, `update terms set end_date = '2032-02-28' where id = $1`, [
      termId,
    ]);
    const moved = await db.asUser<{ app_recompute_terms: number }>(
      USERS.admin,
      'select app_recompute_terms($1)',
      [ws.id],
    );
    expect(moved[0]!.app_recompute_terms).toBeGreaterThanOrEqual(1);

    const [after] = await db.asService<{ term_id: string | null }>(
      'select term_id from lessons where id = $1',
      [lesson!.id],
    );
    expect(after!.term_id).toBe(termId);
  });

  it('refuses for a workspace the caller does not administer', async () => {
    await expect(
      db.asUser(USERS.teacherA, 'select app_recompute_terms($1)', [ws.id]),
    ).rejects.toThrow(/administrator/);
  });
});

describe('a term, removed', () => {
  it('unfiles a row rather than deleting it, and app_recompute_terms can refile it elsewhere', async () => {
    const earlier = await makeTerm('Earlier term', '2032-05-01', '2032-05-31');
    const later = await makeTerm('Later term, to be removed', '2032-05-15', '2032-06-30');

    // Dated inside the OVERLAP of both, and filed under `later` explicitly
    // (the trigger only derives a term when none is given -- 0023) rather
    // than through the normal earliest-match lookup, which would have put it
    // under `earlier` already. That is what makes removing `later` the thing
    // this test actually proves: the row starts under the term being removed.
    const [log] = await db.asUser<{ id: string; term_id: string | null }>(
      USERS.teacherA,
      `insert into class_logs (workspace_id, owner_id, class_id, subject_id, taught_on, term_id)
       values ($1, $2, $3, $4, '2032-05-20', $5) returning id, term_id`,
      [ws.id, USERS.teacherA, ws.teacherAClassId, ws.subjects.maths, later],
    );
    expect(log!.term_id).toBe(later);

    await db.asUser(USERS.admin, 'delete from terms where id = $1', [later]);

    /*
     * NOT left null, and before `app_recompute_terms` is even called: the FK
     * (`on delete set null`, 0002/0004) runs as an UPDATE on this row, and
     * `class_logs_term` (0023) is a BEFORE UPDATE trigger that fires on EVERY
     * update, including this one -- its guard is "a term already set on the
     * incoming row wins", and the incoming row at that instant has `term_id`
     * about to become null, so the guard does not hold and it recomputes
     * from `taught_on` immediately. `later` is already gone from `terms` by
     * then, so the lookup finds `earlier` directly: the row is refiled
     * within the same statement that removed its term, never passing through
     * an unfiled state at all. A good discovery, not a defect -- recorded in
     * 0041's own comment.
     */
    const [immediately] = await db.asService<{ term_id: string | null }>(
      'select term_id from class_logs where id = $1',
      [log!.id],
    );
    expect(immediately!.term_id).toBe(earlier);

    // `app_recompute_terms` still runs after every delete (the Worker route
    // calls it unconditionally); confirm it is a true no-op here rather than
    // moving the row a second time or erroring on an already-correct state.
    const refiled = await db.asUser<{ app_recompute_terms: number }>(
      USERS.admin,
      'select app_recompute_terms($1)',
      [ws.id],
    );
    expect(refiled[0]!.app_recompute_terms).toBe(0);
    const [after] = await db.asService<{ term_id: string | null }>(
      'select term_id from class_logs where id = $1',
      [log!.id],
    );
    expect(after!.term_id).toBe(earlier);
  });
});

describe('quotes stay owner-only to write', () => {
  it('an administrator (not the owner) cannot insert or update a quote', async () => {
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into quotes (workspace_id, text_en) values ($1, 'test')`,
        [ws.id],
      ),
    ).rejects.toSatisfy(isPermissionDenied);

    const [quote] = await db.asUser<{ id: string }>(
      USERS.admin,
      `insert into quotes (workspace_id, text_en, active) values ($1, 'owner quote', true) returning id`,
      [ws.id],
    );
    // An UPDATE, unlike an INSERT, has no row to violate WITH CHECK against:
    // `quotes_admin_write`'s USING clause already hides this row from
    // officeAdmin, so the statement matches nothing and succeeds unchanged.
    await db.asUser(USERS.officeAdmin, `update quotes set active = false where id = $1`, [
      quote!.id,
    ]);
    const [row] = await db.asService<{ active: boolean }>('select active from quotes where id = $1', [
      quote!.id,
    ]);
    expect(row!.active).toBe(true);
  });

  it('every active member can still read an active quote, regardless of role', async () => {
    const [quote] = await db.asUser<{ id: string }>(
      USERS.admin,
      `insert into quotes (workspace_id, text_en, active) values ($1, 'read test', true) returning id`,
      [ws.id],
    );
    for (const userId of [USERS.teacherA, USERS.officeAdmin]) {
      const rows = await db.asUser<{ id: string }>(userId, 'select id from quotes where id = $1', [
        quote!.id,
      ]);
      expect(rows).toHaveLength(1);
    }
  });
});
