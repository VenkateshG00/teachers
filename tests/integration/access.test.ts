/**
 * Migration 0039: classes cannot be hard-deleted from a user session, and an
 * invitation is claimed only by a confirmed address.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, isPermissionDenied, type TestDb } from '../support/db.js';
import { seedWorkspace, USERS, type Workspace } from '../support/fixtures.js';

let db: TestDb;
let ws: Workspace;

beforeAll(async () => {
  db = await createTestDb();
  ws = await seedWorkspace(db);
});

afterAll(async () => {
  await db.close();
});

/** What a hard delete of the class would take with it. */
const recordsOf = async (classId: string): Promise<Record<string, number>> => {
  const [row] = await db.asService<Record<string, number>>(
    `select (select count(*) from classes        where id = $1)::int       as classes,
            (select count(*) from class_logs     where class_id = $1)::int as class_logs,
            (select count(*) from quiz_results   where class_id = $1)::int as quiz_results,
            (select count(*) from schedule_slots where class_id = $1)::int as schedule_slots,
            (select count(*) from extra_periods  where class_id = $1)::int as extra_periods`,
    [classId],
  );
  return row!;
};

describe('a class cannot be hard-deleted from a user session', () => {
  let before: Record<string, number>;

  beforeAll(async () => {
    const params = [ws.id, USERS.teacherA, ws.teacherAClassId, ws.subjects.maths];
    await db.asService(
      `insert into class_logs (workspace_id, owner_id, class_id, subject_id, taught_on)
       values ($1, $2, $3, $4, '2026-01-12')`,
      params,
    );
    const [quiz] = await db.asService<{ id: string }>(
      `insert into quizzes (workspace_id, owner_id, subject_id, title, body)
       values ($1, $2, $3, 'Fractions check', '{"version":1,"questions":[]}') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths],
    );
    await db.asService(
      `insert into quiz_results (workspace_id, owner_id, class_id, quiz_id, taken_on, present_count)
       values ($1, $2, $3, $4, '2026-01-12', 30)`,
      [ws.id, USERS.teacherA, ws.teacherAClassId, quiz!.id],
    );
    await db.asService(
      `insert into extra_periods (workspace_id, owner_id, class_id, subject_id, date, start_time, end_time)
       values ($1, $2, $3, $4, '2026-01-17', '15:00', '15:40')`,
      params,
    );
    before = await recordsOf(ws.teacherAClassId);
  });

  it('has records of every cascading kind to lose', () => {
    for (const [table, count] of Object.entries(before)) {
      expect(count, table).toBeGreaterThan(0);
    }
  });

  it.each([
    ['the teacher whose class it is', USERS.teacherA],
    ['an administrator', USERS.officeAdmin],
    ['the school owner', USERS.admin],
  ])('refuses %s, and every record survives', async (_who, userId) => {
    await expect(
      db.asUser(userId, 'delete from classes where id = $1', [ws.teacherAClassId]),
    ).rejects.toSatisfy(isPermissionDenied);
    expect(await recordsOf(ws.teacherAClassId)).toEqual(before);
  });

  it('refuses a signed-out visitor', async () => {
    await expect(
      db.asAnon('delete from classes where id = $1', [ws.teacherAClassId]),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it.each([
    ['the teacher', USERS.teacherA],
    ['an administrator', USERS.officeAdmin],
  ])('still lets %s archive it, which is what the app does', async (_who, userId) => {
    const rows = await db.asUser(
      userId,
      'update classes set archived = true where id = $1 returning id',
      [ws.teacherAClassId],
    );
    expect(rows).toHaveLength(1);
    await db.asService('update classes set archived = false where id = $1', [ws.teacherAClassId]);
  });

  it('still lets the office create and correct a class for a teacher', async () => {
    const [row] = await db.asUser<{ id: string }>(
      USERS.officeAdmin,
      `insert into classes (workspace_id, owner_id, subject_id, name, grade)
       values ($1, $2, $3, '9C', '9') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths],
    );
    const updated = await db.asUser(
      USERS.officeAdmin,
      `update classes set name = '9D' where id = $1 returning id`,
      [row!.id],
    );
    expect(updated).toHaveLength(1);
  });

  it('still lets the table owner delete, as the restore script does', async () => {
    const [row] = await db.asService<{ id: string }>(
      `insert into classes (workspace_id, owner_id, subject_id, name, grade)
       values ($1, $2, $3, 'Restore scratch', '10') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths],
    );
    await db.raw.query('delete from classes where id = $1', [row!.id]);
    expect((await recordsOf(row!.id)).classes).toBe(0);
  });

  /* Subjects need no such change: every table holding a record RESTRICTS. */
  it('cannot take records away by deleting a subject in use', async () => {
    await expect(
      db.asUser(USERS.admin, 'delete from subjects where id = $1', [ws.subjects.maths]),
    ).rejects.toThrow(/foreign key/i);
    expect(await recordsOf(ws.teacherAClassId)).toEqual(before);
  });
});

describe('an invitation is claimed only by a confirmed address', () => {
  let next = 0;
  const person = (): { id: string; email: string } => {
    next += 1;
    const tail = String(next).padStart(12, '0');
    return { id: `aaaaaaaa-0000-4000-8000-${tail}`, email: `invitee${next}@example.test` };
  };

  const invite = async (email: string): Promise<string> => {
    const [row] = await db.asService<{ id: string }>(
      `insert into memberships (workspace_id, invited_email, role, status)
       values ($1, $2, 'teacher', 'invited') returning id`,
      [ws.id, email],
    );
    return row!.id;
  };

  /* What GoTrue's /invite leaves behind: an account nobody has proven yet. */
  const createAccount = async (id: string, email: string): Promise<void> => {
    await db.asService(
      `insert into auth.users (id, email, raw_user_meta_data)
       values ($1, $2, '{"display_name":"Asha"}')`,
      [id, email],
    );
  };

  const confirm = async (id: string): Promise<void> => {
    await db.asService('update auth.users set email_confirmed_at = now() where id = $1', [id]);
  };

  const membership = async (
    id: string,
  ): Promise<
    { user_id: string | null; status: string; invited_email: string | null } | undefined
  > => {
    const [row] = await db.asService<{
      user_id: string | null;
      status: string;
      invited_email: string | null;
    }>('select user_id, status, invited_email from memberships where id = $1', [id]);
    return row;
  };

  const subjectsSeenBy = async (userId: string): Promise<number> =>
    (await db.asUser(userId, 'select id from subjects')).length;

  it('stays invited, and revocable, while the address is unconfirmed', async () => {
    const { id, email } = person();
    const row = await invite(email);
    await createAccount(id, email);

    expect(await membership(row)).toEqual({
      user_id: null,
      status: 'invited',
      invited_email: email,
    });
    expect(await subjectsSeenBy(id)).toBe(0);
    // The profile is still created at once, with the name the office typed.
    const [profile] = await db.asService<{ display_name: string }>(
      'select display_name from profiles where id = $1',
      [id],
    );
    expect(profile!.display_name).toBe('Asha');
  });

  it('is not claimed by some other change to the account', async () => {
    const { id, email } = person();
    const row = await invite(email);
    await createAccount(id, email);
    await db.asService(`update auth.users set raw_user_meta_data = '{}' where id = $1`, [id]);
    await db.asService('update auth.users set email_confirmed_at = null where id = $1', [id]);

    expect((await membership(row))!.status).toBe('invited');
  });

  it('is claimed when the emailed link confirms the address', async () => {
    const { id, email } = person();
    const row = await invite(email);
    await createAccount(id, email);
    await confirm(id);

    expect(await membership(row)).toEqual({ user_id: id, status: 'active', invited_email: null });
    expect(await subjectsSeenBy(id)).toBeGreaterThan(0);
  });

  it('is claimed at once by an account created already confirmed', async () => {
    const { id, email } = person();
    const row = await invite(email);
    await db.asService(
      'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now())',
      [id, email.toUpperCase()],
    );

    expect(await membership(row)).toMatchObject({ user_id: id, status: 'active' });
  });

  it('gives nothing to a revoked invitee who opens the link afterwards', async () => {
    const { id, email } = person();
    const row = await invite(email);
    await createAccount(id, email);
    await db.asService('delete from memberships where id = $1', [row]);
    await confirm(id);

    expect(await subjectsSeenBy(id)).toBe(0);
  });

  it('is claimed after an expired invitation is revoked and sent again', async () => {
    const { id, email } = person();
    const first = await invite(email);
    await createAccount(id, email);
    await db.asService('delete from memberships where id = $1', [first]);
    const second = await invite(email);
    await confirm(id);

    expect(await membership(second)).toMatchObject({ user_id: id, status: 'active' });
  });

  it('does not claim an invitation sent to a different address', async () => {
    const { id, email } = person();
    const mistyped = await invite('typo@example.test');
    await createAccount(id, email);
    await confirm(id);

    expect((await membership(mistyped))!.status).toBe('invited');
    expect(await subjectsSeenBy(id)).toBe(0);
  });

  /*
   * Rows claimed under the old trigger are left alone. Confirming such an
   * account must still succeed even if the office has since invited the same
   * address again: claiming that second row would break the one-membership
   * constraint and fail the confirmation itself.
   */
  it('leaves a membership claimed before 0039 as it was, and still confirms', async () => {
    const { id, email } = person();
    await createAccount(id, email);
    const [legacy] = await db.asService<{ id: string }>(
      `insert into memberships (workspace_id, user_id, role, status, activated_at)
       values ($1, $2, 'teacher', 'active', now()) returning id`,
      [ws.id, id],
    );
    const again = await invite(email);

    await confirm(id);

    expect(await membership(legacy!.id)).toEqual({
      user_id: id,
      status: 'active',
      invited_email: null,
    });
    expect(await membership(again)).toMatchObject({ user_id: null, status: 'invited' });
  });
});
