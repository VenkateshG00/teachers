/**
 * Shared fixtures: one workspace, a Super Admin, two teachers and a suspended
 * teacher — the exact cast the brief requires access to be verified against.
 */

import type { TestDb } from './db.js';

export const USERS = {
  /** The owner: role `super_admin`. */
  admin: '11111111-1111-1111-1111-111111111111',
  teacherA: '22222222-2222-2222-2222-222222222222',
  teacherB: '33333333-3333-3333-3333-333333333333',
  suspended: '44444444-4444-4444-4444-444444444444',
  outsider: '55555555-5555-5555-5555-555555555555',
  /**
   * A principal or office administrator: role `admin` (migration 0014). Exists
   * so the tests can prove what an administrator CANNOT do, which is the half
   * of the role separation that matters.
   */
  officeAdmin: '88888888-8888-8888-8888-888888888888',
} as const;

export interface Workspace {
  readonly id: string;
  readonly subjects: Readonly<Record<string, string>>;
  readonly teacherALessonId: string;
  readonly teacherAClassId: string;
}

export async function seedWorkspace(db: TestDb): Promise<Workspace> {
  const people: [string, string][] = [
    [USERS.admin, 'admin@example.test'],
    [USERS.teacherA, 'teacher.a@example.test'],
    [USERS.teacherB, 'teacher.b@example.test'],
    [USERS.suspended, 'suspended@example.test'],
    // Deliberately belongs to no workspace: proves membership, not authentication,
    // is what grants access.
    [USERS.outsider, 'outsider@example.test'],
    [USERS.officeAdmin, 'office@example.test'],
  ];
  for (const [id, email] of people) {
    // These stand for people who have actually signed in, so their addresses are
    // confirmed. A test that needs an UNCONFIRMED address inserts its own row.
    await db.asService(
      'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now())',
      [id, email],
    );
  }

  const [workspace] = await db.asService<{ id: string }>(
    `insert into workspaces (name, timezone) values ('Demo School', 'Asia/Kolkata') returning id`,
  );
  const workspaceId = workspace!.id;

  const members: [string, string, string][] = [
    [USERS.admin, 'super_admin', 'active'],
    [USERS.officeAdmin, 'admin', 'active'],
    [USERS.teacherA, 'teacher', 'active'],
    [USERS.teacherB, 'teacher', 'active'],
    [USERS.suspended, 'teacher', 'suspended'],
  ];
  for (const [userId, role, status] of members) {
    await db.asService(
      `insert into memberships (workspace_id, user_id, role, status, activated_at)
       values ($1, $2, $3::app_role, $4::membership_status, now())`,
      [workspaceId, userId, role, status],
    );
  }

  await db.asService('select app_seed_catalog($1)', [workspaceId]);
  await db.asService('select app_seed_demo_teacher($1, $2)', [workspaceId, USERS.teacherA]);

  const subjectRows = await db.asService<{ code: string; id: string }>(
    'select code, id from subjects where workspace_id = $1',
    [workspaceId],
  );
  const subjects = Object.fromEntries(subjectRows.map((r) => [r.code, r.id]));

  const [lesson] = await db.asService<{ id: string }>(
    'select id from lessons where workspace_id = $1 and owner_id = $2 limit 1',
    [workspaceId, USERS.teacherA],
  );
  const [cls] = await db.asService<{ id: string }>(
    'select id from classes where workspace_id = $1 and owner_id = $2 limit 1',
    [workspaceId, USERS.teacherA],
  );

  return {
    id: workspaceId,
    subjects,
    teacherALessonId: lesson!.id,
    teacherAClassId: cls!.id,
  };
}
