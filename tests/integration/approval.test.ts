/**
 * The approval gate and the trash, at the database (migration 0038).
 *
 * Real Postgres, real migrations. A teacher holds the anon key and their own
 * token, so everything here is asked of the database directly: a check that
 * lives only in a Worker route would pass none of it.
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

type Kind = 'lesson' | 'quiz';
type Status = 'draft' | 'approved' | 'archived';

const TABLE: Record<Kind, string> = { lesson: 'lessons', quiz: 'quizzes' };

const BODY: Record<Kind, string> = {
  lesson: JSON.stringify({ version: 1, language: 'en', sections: {} }),
  quiz: JSON.stringify({ version: 1, language: 'en', questions: [] }),
};

async function makeMaterial(kind: Kind, title: string, status: Status = 'approved'): Promise<string> {
  const [row] = await db.asService<{ id: string }>(
    `insert into ${TABLE[kind]} (workspace_id, owner_id, subject_id, title, body, status)
     values ($1, $2, $3, $4, $5::jsonb, $6::content_status) returning id`,
    [ws.id, USERS.teacherA, ws.subjects.maths, title, BODY[kind], status],
  );
  return row!.id;
}

/** A library entry for the material, shared with the school, made by its owner. */
async function shareMaterial(kind: Kind, materialId: string): Promise<string> {
  const [resource] = await db.asUser<{ id: string }>(
    USERS.teacherA,
    `insert into resources (workspace_id, owner_id, kind, title, ${kind}_id)
     values ($1, $2, $3, 'Entry', $4) returning id`,
    [ws.id, USERS.teacherA, kind, materialId],
  );
  await db.asUser(
    USERS.teacherA,
    `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
    [ws.id, resource!.id, USERS.teacherA],
  );
  return resource!.id;
}

const setStatus = (kind: Kind, id: string, status: Status): Promise<unknown> =>
  db.asUser(USERS.teacherA, `update ${TABLE[kind]} set status = $2::content_status where id = $1`, [
    id,
    status,
  ]);

const opens = async (userId: string, kind: Kind, id: string): Promise<number> =>
  (await db.asUser(userId, `select id from app_shared_${kind}($1)`, [id])).length;

const lists = async (userId: string, resourceId: string): Promise<number> =>
  (await db.asUser(userId, 'select id from resources where id = $1', [resourceId])).length;

async function trash(kind: Kind | 'resource', id: string): Promise<void> {
  const [row] = await db.asUser<{ ok: boolean }>(
    USERS.teacherA,
    'select app_trash_item($1, $2) as ok',
    [kind, id],
  );
  expect(row!.ok).toBe(true);
}

const restore = async (userId: string, kind: Kind | 'resource', id: string): Promise<string> => {
  const [row] = await db.asUser<{ result: string }>(
    userId,
    'select app_restore_item($1, $2) as result',
    [kind, id],
  );
  return row!.result;
};

describe.each(['lesson', 'quiz'] as const)('a shared %s and its status', (kind) => {
  it('is open to a colleague while it is approved', async () => {
    const id = await makeMaterial(kind, `Approved ${kind}`);
    const resource = await shareMaterial(kind, id);

    expect(await opens(USERS.teacherB, kind, id)).toBe(1);
    expect(await lists(USERS.teacherB, resource)).toBe(1);
  });

  it.each(['draft', 'archived'] as const)(
    'is withheld from colleagues once returned to %s, and kept by its owner',
    async (status) => {
      const id = await makeMaterial(kind, `Pulled back ${kind} ${status}`);
      const resource = await shareMaterial(kind, id);
      await setStatus(kind, id, status);

      expect(await opens(USERS.teacherB, kind, id)).toBe(0);
      expect(await lists(USERS.teacherB, resource)).toBe(0);
      expect(await lists(USERS.admin, resource)).toBe(0);
      expect(await lists(USERS.teacherA, resource)).toBe(1);

      // The share is paused, not destroyed: approving again brings it back.
      await setStatus(kind, id, 'approved');
      expect(await opens(USERS.teacherB, kind, id)).toBe(1);
      expect(await lists(USERS.teacherB, resource)).toBe(1);
    },
  );

  it('cannot be shared as a draft by writing to the database directly', async () => {
    // `POST /api/resources/publish` refuses a draft; PostgREST does not ask it.
    const id = await makeMaterial(kind, `Never approved ${kind}`, 'draft');
    const resource = await shareMaterial(kind, id);

    expect(await opens(USERS.teacherB, kind, id)).toBe(0);
    expect(await lists(USERS.teacherB, resource)).toBe(0);
  });

  it('stays closed to a suspended teacher, an outsider and a visitor', async () => {
    const id = await makeMaterial(kind, `Members only ${kind}`);
    const resource = await shareMaterial(kind, id);

    for (const userId of [USERS.suspended, USERS.outsider]) {
      expect(await opens(userId, kind, id)).toBe(0);
      expect(await lists(userId, resource)).toBe(0);
    }
    await expect(db.asAnon(`select * from app_shared_${kind}($1)`, [id])).rejects.toSatisfy(
      isPermissionDenied,
    );
    await expect(
      db.asAnon('select app_library_material_approved($1, $2, null)', [ws.id, id]),
    ).rejects.toSatisfy(isPermissionDenied);
  });
});

it('a shared link, which names no material, is still listed', async () => {
  const [resource] = await db.asUser<{ id: string }>(
    USERS.teacherA,
    `insert into resources (workspace_id, owner_id, kind, title, url)
     values ($1, $2, 'link', 'A link', 'https://example.test') returning id`,
    [ws.id, USERS.teacherA],
  );
  await db.asUser(
    USERS.teacherA,
    `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
    [ws.id, resource!.id, USERS.teacherA],
  );

  expect(await lists(USERS.teacherB, resource!.id)).toBe(1);
});

/** Moves a trashed row's timestamp into the past, so no test relies on the clock ticking. */
const age = (table: string, id: string, by: string): Promise<unknown> =>
  db.asService(`update ${table} set deleted_at = deleted_at - $2::interval where id = $1`, [id, by]);

describe('emptying the trash', () => {
  it('leaves every row due at once, none forced, and emptying again changes nothing', async () => {
    const fresh = await makeMaterial('lesson', 'Emptied fresh');
    const old = await makeMaterial('lesson', 'Emptied late');
    await trash('lesson', fresh);
    await trash('lesson', old);
    await age('lessons', old, '6 days 23 hours');

    await db.asUser(USERS.teacherA, 'select app_empty_trash()');

    const due = await db.asService<{ id: string; force: boolean }>(
      'select id, force from app_trash_due(100)',
    );
    // `force` purges without confirming the files were deleted, so emptying must
    // not use up the retry window.
    for (const id of [fresh, old]) {
      expect(due.find((row) => row.id === id)?.force).toBe(false);
    }

    const stamp = async (): Promise<unknown> =>
      (await db.asService('select deleted_at from lessons where id = $1', [fresh]))[0];
    const first = await stamp();
    await db.asUser(USERS.teacherA, 'select app_empty_trash()');
    expect(await stamp()).toEqual(first);
  });

  it('is refused to a visitor and does nothing for a colleague', async () => {
    const id = await makeMaterial('lesson', 'Not theirs to empty');
    await trash('lesson', id);

    await db.asUser(USERS.teacherB, 'select app_empty_trash()');
    expect(await restore(USERS.teacherA, 'lesson', id)).toBe('restored');
    await expect(db.asAnon('select app_empty_trash()')).rejects.toSatisfy(isPermissionDenied);
  });
});

describe.each(['lesson', 'quiz'] as const)('restoring a trashed %s', (kind) => {
  it('brings back the library entry that was trashed with it', async () => {
    const id = await makeMaterial(kind, `Binned together ${kind}`);
    const resource = await shareMaterial(kind, id);

    await trash(kind, id);
    expect(await lists(USERS.teacherA, resource)).toBe(0);

    expect(await restore(USERS.teacherA, kind, id)).toBe('restored');
    expect(await lists(USERS.teacherA, resource)).toBe(1);
    expect(await opens(USERS.teacherB, kind, id)).toBe(1);
  });

  it('does not re-share an entry the owner had removed earlier', async () => {
    const id = await makeMaterial(kind, `Unshared first ${kind}`);
    const removed = await shareMaterial(kind, id);
    await trash('resource', removed);
    await age('resources', removed, '1 hour');
    const kept = await shareMaterial(kind, id);

    await trash(kind, id);
    expect(await restore(USERS.teacherA, kind, id)).toBe('restored');

    expect(await lists(USERS.teacherA, kept)).toBe(1);
    expect(await lists(USERS.teacherA, removed)).toBe(0);
    expect(await lists(USERS.teacherB, removed)).toBe(0);
    // Still in the trash, and still the owner's to restore on purpose.
    expect(await restore(USERS.teacherA, 'resource', removed)).toBe('restored');
    expect(await lists(USERS.teacherB, removed)).toBe(1);
  });

  it('still tells the two apart after the trash is emptied', async () => {
    // Emptying back-dates rows that are not yet purged. Giving them all one
    // timestamp made an old removal look like part of the later trash.
    const id = await makeMaterial(kind, `Emptied ${kind}`);
    const removed = await shareMaterial(kind, id);
    await trash('resource', removed);
    await age('resources', removed, '1 hour');
    const kept = await shareMaterial(kind, id);
    await trash(kind, id);

    await db.asUser(USERS.teacherA, 'select app_empty_trash()');
    expect(await restore(USERS.teacherA, kind, id)).toBe('restored');

    expect(await lists(USERS.teacherA, kept)).toBe(1);
    expect(await lists(USERS.teacherB, removed)).toBe(0);
  });

  it('is refused to anybody but the owner', async () => {
    const id = await makeMaterial(kind, `Not yours ${kind}`);
    await trash(kind, id);

    expect(await restore(USERS.teacherB, kind, id)).toBe('not_found');
    expect(await restore(USERS.suspended, kind, id)).toBe('not_found');
    await expect(db.asAnon('select app_restore_item($1, $2)', [kind, id])).rejects.toSatisfy(
      isPermissionDenied,
    );
  });
});
