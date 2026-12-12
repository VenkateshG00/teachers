/**
 * The two "set together or cleared together" CHECK constraints added for the
 * header weather: `workspaces` (0042, the school) and `profiles` (0043, a
 * teacher's own "home"). The zod refine in shared/api.ts and
 * worker/routes/core.ts enforces the same rule before a request reaches the
 * database; this is the database's own backstop, proven against real
 * Postgres rather than assumed from reading the migration.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, type TestDb } from '../support/db.js';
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

describe('the school location (workspaces)', () => {
  it('accepts both coordinates, or neither', async () => {
    await db.asUser(USERS.admin, 'update workspaces set latitude = 16.5, longitude = 80.6 where id = $1', [ws.id]);
    await db.asUser(USERS.admin, 'update workspaces set latitude = null, longitude = null where id = $1', [ws.id]);
  });

  it('refuses one half of the pair', async () => {
    await expect(
      db.asUser(USERS.admin, 'update workspaces set latitude = 16.5, longitude = null where id = $1', [ws.id]),
    ).rejects.toThrow();
  });

  it('refuses a latitude outside -90..90', async () => {
    await expect(
      db.asUser(USERS.admin, 'update workspaces set latitude = 91, longitude = 0 where id = $1', [ws.id]),
    ).rejects.toThrow();
  });
});

describe("a teacher's home location (profiles)", () => {
  it('accepts both coordinates, or neither', async () => {
    await db.asUser(USERS.teacherA, 'update profiles set home_latitude = 12.9, home_longitude = 77.6 where id = $1', [
      USERS.teacherA,
    ]);
    await db.asUser(USERS.teacherA, 'update profiles set home_latitude = null, home_longitude = null where id = $1', [
      USERS.teacherA,
    ]);
  });

  it('refuses one half of the pair', async () => {
    await expect(
      db.asUser(USERS.teacherA, 'update profiles set home_longitude = 77.6 where id = $1', [USERS.teacherA]),
    ).rejects.toThrow();
  });

  it('refuses a longitude outside -180..180', async () => {
    await expect(
      db.asUser(USERS.teacherA, 'update profiles set home_latitude = 0, home_longitude = 181 where id = $1', [
        USERS.teacherA,
      ]),
    ).rejects.toThrow();
  });
});
