/**
 * Access-control tests against real Postgres with the real policies.
 *
 * Covers the brief's required cast — anonymous, Super Admin, two teachers and a
 * suspended teacher — and the specific leaks it names: cross-teacher reads, sharing
 * a lesson implying access to notes or results, and a suspended account continuing
 * to read with an already-issued session.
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

const countAs = async (userId: string, table: string): Promise<number> => {
  const rows = await db.asUser<{ n: number }>(userId, `select count(*)::int as n from ${table}`);
  return rows[0]!.n;
};

describe('anonymous visitors', () => {
  it('cannot read any application table', async () => {
    for (const table of ['lessons', 'quizzes', 'class_logs', 'subjects', 'memberships']) {
      await expect(db.asAnon(`select * from ${table}`)).rejects.toSatisfy(isPermissionDenied);
    }
  });
});

describe('cross-teacher isolation', () => {
  it('teacher B cannot see teacher A lessons', async () => {
    expect(await countAs(USERS.teacherA, 'lessons')).toBe(1);
    expect(await countAs(USERS.teacherB, 'lessons')).toBe(0);
  });

  it('teacher B cannot see teacher A class logs, results, tasks or classes', async () => {
    for (const table of ['class_logs', 'quiz_results', 'tasks', 'classes', 'syllabus_topics']) {
      expect(await countAs(USERS.teacherB, table)).toBe(0);
    }
  });

  it('teacher B cannot update or delete teacher A content', async () => {
    await db.asUser(USERS.teacherB, `update lessons set title = 'taken over'`);
    const [row] = await db.asService<{ title: string }>(
      'select title from lessons where id = $1',
      [ws.teacherALessonId],
    );
    expect(row!.title).toBe('Multiplication as repeated addition');

    await db.asUser(USERS.teacherB, 'delete from lessons');
    expect(await countAs(USERS.teacherA, 'lessons')).toBe(1);
  });

  it('teacher B cannot reach teacher A content by naming its id directly (IDOR)', async () => {
    const rows = await db.asUser(USERS.teacherB, 'select * from lessons where id = $1', [
      ws.teacherALessonId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('a teacher cannot create a row owned by someone else', async () => {
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into tasks (workspace_id, owner_id, title) values ($1, $2, 'planted')`,
        [ws.id, USERS.teacherA],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('a teacher cannot move their own row into another teacher ownership', async () => {
    await db.asUser(
      USERS.teacherB,
      `insert into tasks (workspace_id, owner_id, title) values ($1, $2, 'mine')`,
      [ws.id, USERS.teacherB],
    );
    await expect(
      db.asUser(USERS.teacherB, `update tasks set owner_id = $1`, [USERS.teacherA]),
    ).rejects.toSatisfy(isPermissionDenied);
  });
});

describe('a user who belongs to no workspace', () => {
  it('sees nothing, although they are authenticated', async () => {
    for (const table of ['lessons', 'subjects', 'terms', 'quotes', 'classes']) {
      expect(await countAs(USERS.outsider, table)).toBe(0);
    }
  });
});

describe('suspension takes effect against an existing session', () => {
  it('a suspended teacher reads nothing', async () => {
    for (const table of ['lessons', 'subjects', 'terms', 'quotes', 'tasks']) {
      expect(await countAs(USERS.suspended, table)).toBe(0);
    }
  });

  it('a suspended teacher cannot write', async () => {
    await expect(
      db.asUser(
        USERS.suspended,
        `insert into tasks (workspace_id, owner_id, title) values ($1, $2, 'while suspended')`,
        [ws.id, USERS.suspended],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('reactivating restores access without a new sign-in', async () => {
    const victim = USERS.suspended;
    await db.asService(
      `update memberships set status = 'active' where workspace_id = $1 and user_id = $2`,
      [ws.id, victim],
    );
    expect(await countAs(victim, 'subjects')).toBeGreaterThan(0);

    await db.asService(
      `update memberships set status = 'suspended' where workspace_id = $1 and user_id = $2`,
      [ws.id, victim],
    );
    expect(await countAs(victim, 'subjects')).toBe(0);
  });
});

describe('the Super Admin boundary', () => {
  it('can read the membership roster', async () => {
    expect(await countAs(USERS.admin, 'memberships')).toBeGreaterThan(1);
  });

  it('cannot read a teacher private lessons, class logs or results', async () => {
    expect(await countAs(USERS.admin, 'lessons')).toBe(0);
    expect(await countAs(USERS.admin, 'class_logs')).toBe(0);
    expect(await countAs(USERS.admin, 'quiz_results')).toBe(0);
  });

  it('manages the shared catalog', async () => {
    await db.asUser(
      USERS.admin,
      `insert into subjects (workspace_id, owner_id, code, name, visibility)
       values ($1, null, 'music', 'Music', 'shared')`,
      [ws.id],
    );
    expect(await countAs(USERS.teacherB, 'subjects')).toBeGreaterThanOrEqual(6);
  });

  it('cannot be escalated to by a teacher', async () => {
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into memberships (workspace_id, user_id, role, status)
         values ($1, $2, 'super_admin', 'active')`,
        [ws.id, USERS.teacherB],
      ),
    ).rejects.toSatisfy(isPermissionDenied);

    await db.asUser(USERS.teacherB, `update memberships set role = 'super_admin'`);
    const [row] = await db.asService<{ role: string }>(
      'select role from memberships where user_id = $1',
      [USERS.teacherB],
    );
    expect(row!.role).toBe('teacher');
  });
});

describe('custom subjects', () => {
  it('a teacher may create a private subject but not a shared catalog entry', async () => {
    await db.asUser(
      USERS.teacherB,
      `insert into subjects (workspace_id, owner_id, code, name, visibility)
       values ($1, $2, 'robotics', 'Robotics Club', 'private')`,
      [ws.id, USERS.teacherB],
    );

    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into subjects (workspace_id, owner_id, code, name, visibility)
         values ($1, null, 'forged', 'Forged', 'shared')`,
        [ws.id],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('one teacher private subject is invisible to another teacher', async () => {
    const mine = await db.asUser<{ code: string }>(
      USERS.teacherB,
      `select code from subjects where code = 'robotics'`,
    );
    expect(mine).toHaveLength(1);

    const theirs = await db.asUser<{ code: string }>(
      USERS.teacherA,
      `select code from subjects where code = 'robotics'`,
    );
    expect(theirs).toHaveLength(0);
  });
});

describe('explicit sharing', () => {
  it('a shared lesson becomes readable, and nothing else does', async () => {
    const [resource] = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Multiplication starter', $3) returning id`,
      [ws.id, USERS.teacherA, ws.teacherALessonId],
    );

    // Before sharing, teacher B sees neither the resource nor the lesson.
    expect(await countAs(USERS.teacherB, 'resources')).toBe(0);
    expect(await countAs(USERS.teacherB, 'lessons')).toBe(0);

    await db.asUser(
      USERS.teacherA,
      `insert into resource_shares (workspace_id, resource_id, shared_by)
       values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    expect(await countAs(USERS.teacherB, 'resources')).toBe(1);
    expect(await countAs(USERS.teacherB, 'lessons')).toBe(1);

    // The brief's explicit requirement: the share must not reach anything else.
    expect(await countAs(USERS.teacherB, 'class_logs')).toBe(0);
    expect(await countAs(USERS.teacherB, 'quiz_results')).toBe(0);
    expect(await countAs(USERS.teacherB, 'attachments')).toBe(0);
    expect(await countAs(USERS.teacherB, 'tasks')).toBe(1); // only their own, seeded above
  });

  it('a teacher cannot share content they do not own', async () => {
    const [foreign] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Not yours', $3) returning id`,
      [ws.id, USERS.teacherA, ws.teacherALessonId],
    );
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into resource_shares (workspace_id, resource_id, shared_by)
         values ($1, $2, $3)`,
        [ws.id, foreign!.id, USERS.teacherB],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('unsharing revokes the read immediately', async () => {
    await db.asUser(USERS.teacherA, `delete from resource_shares where shared_by = $1`, [
      USERS.teacherA,
    ]);
    expect(await countAs(USERS.teacherB, 'lessons')).toBe(0);
  });
});

describe('a shared quiz does not expose its answer key', () => {
  it('RLS grants a colleague read on a shared quiz, which is why the route filters by owner', async () => {
    // This records the reason GET /api/quizzes/:id carries an explicit
    // owner_id filter. RLS deliberately allows a colleague to READ a shared
    // quiz row — that is what sharing means — and the row contains `body`,
    // which contains the answer key. The protection is therefore in the route,
    // not in the policy, and this test pins the policy behaviour that makes
    // that filter necessary. Removing the filter would reintroduce the leak.
    const [quiz] = await db.asService<{ id: string }>(
      `insert into quizzes (workspace_id, owner_id, subject_id, title, status, body)
       values ($1, $2, $3, 'Shared starter quiz', 'approved', $4::jsonb) returning id`,
      [
        ws.id,
        USERS.teacherA,
        ws.subjects.maths,
        JSON.stringify({
          version: 1,
          language: 'en',
          instructions: { en: '', te: '' },
          questions: [
            {
              id: 'q1',
              type: 'multiple_choice',
              prompt: { en: 'What is 3 x 4?', te: '' },
              choices: [
                { id: 'a', text: { en: '7', te: '' } },
                { id: 'b', text: { en: '12', te: '' } },
              ],
              diagrams: [],
              points: 1,
              answer: { choiceId: 'b', expected: null, rationale: null, criteria: [] },
            },
          ],
        }),
      ],
    );

    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, quiz_id)
       values ($1, $2, 'quiz', 'Shared starter quiz', $3) returning id`,
      [ws.id, USERS.teacherA, quiz!.id],
    );
    await db.asService(
      `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    // The colleague CAN see the row — sharing works.
    const visible = await db.asUser<{ id: string }>(
      USERS.teacherB,
      'select id from quizzes where id = $1',
      [quiz!.id],
    );
    expect(visible).toHaveLength(1);

    // And the row they can see does contain the key, which is exactly why the
    // API must not hand this row back to a non-owner.
    const [row] = await db.asUser<{ body: { questions: { answer?: unknown }[] } }>(
      USERS.teacherB,
      'select body from quizzes where id = $1',
      [quiz!.id],
    );
    expect(row!.body.questions[0]?.answer).toBeDefined();

    // The owner-scoped query the route actually performs returns nothing for
    // the colleague.
    const ownerScoped = await db.asUser(
      USERS.teacherB,
      'select id from quizzes where id = $1 and owner_id = $2',
      [quiz!.id, USERS.teacherB],
    );
    expect(ownerScoped).toHaveLength(0);

    await db.asService('delete from resource_shares where resource_id = $1', [resource!.id]);
    await db.asService('delete from resources where id = $1', [resource!.id]);
    await db.asService('delete from quizzes where id = $1', [quiz!.id]);
  });
});

describe('private attachments', () => {
  it('are readable only by their owner, by storage path', async () => {
    const path = `${ws.id}/${USERS.teacherA}/${crypto.randomUUID()}`;
    await db.asService(
      `insert into storage.objects (bucket_id, name) values ('attachments', $1)`,
      [path],
    );

    const mine = await db.asUser(
      USERS.teacherA,
      `select name from storage.objects where bucket_id = 'attachments'`,
    );
    expect(mine).toHaveLength(1);

    const theirs = await db.asUser(
      USERS.teacherB,
      `select name from storage.objects where bucket_id = 'attachments'`,
    );
    expect(theirs).toHaveLength(0);
  });

  it('a teacher cannot write an object under another teacher prefix', async () => {
    const foreignPath = `${ws.id}/${USERS.teacherA}/${crypto.randomUUID()}`;
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into storage.objects (bucket_id, name) values ('attachments', $1)`,
        [foreignPath],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });
});

describe('claiming an invitation', () => {
  const INVITEE = '66666666-6666-6666-6666-666666666666';

  it('links an outstanding invitation to an account that already existed', async () => {
    // The case the on_auth_user_created trigger structurally cannot cover: the
    // account exists BEFORE the invitation is written, so the trigger has
    // already fired and will never fire again.
    await db.asService('insert into auth.users (id, email) values ($1, $2)', [
      INVITEE,
      'late.joiner@example.test',
    ]);
    await db.asService(
      `insert into memberships (workspace_id, invited_email, role, status)
       values ($1, 'late.joiner@example.test', 'teacher', 'invited')`,
      [ws.id],
    );

    // Before claiming, they are not a member and see nothing.
    expect(await countAs(INVITEE, 'subjects')).toBe(0);

    const [result] = await db.asUser<{ claimed: boolean; workspace_id: string | null }>(
      INVITEE,
      'select * from app_claim_invitation()',
    );
    expect(result!.claimed).toBe(true);
    expect(result!.workspace_id).toBe(ws.id);

    // Afterwards they are an active member and the shared catalog is visible.
    expect(await countAs(INVITEE, 'subjects')).toBeGreaterThan(0);
    // But still none of another teacher's private work.
    expect(await countAs(INVITEE, 'lessons')).toBe(0);
  });

  it('is idempotent: a second call claims nothing', async () => {
    const [result] = await db.asUser<{ claimed: boolean; workspace_id: string | null }>(
      INVITEE,
      'select * from app_claim_invitation()',
    );
    expect(result!.claimed).toBe(false);
    // It still reports the workspace, so the caller can simply carry on.
    expect(result!.workspace_id).toBe(ws.id);
  });

  it('cannot be used to join a workspace nobody invited you to', async () => {
    // The outsider has an account but no invitation for their address.
    const [result] = await db.asUser<{ claimed: boolean; workspace_id: string | null }>(
      USERS.outsider,
      'select * from app_claim_invitation()',
    );
    expect(result!.claimed).toBe(false);
    expect(result!.workspace_id).toBeNull();
    expect(await countAs(USERS.outsider, 'subjects')).toBe(0);
  });

  it('is not callable by an anonymous visitor', async () => {
    await expect(db.asAnon('select * from app_claim_invitation()')).rejects.toSatisfy(
      isPermissionDenied,
    );
  });
});

describe('observability tables', () => {
  it('a teacher sees their own AI usage but not a colleague usage', async () => {
    await db.asService(
      `insert into ai_usage (workspace_id, user_id, used_on, mode, model, status)
       values ($1, $2, current_date, 'explain', 'test-model', 'ok')`,
      [ws.id, USERS.teacherA],
    );
    expect(await countAs(USERS.teacherA, 'ai_usage')).toBe(1);
    expect(await countAs(USERS.teacherB, 'ai_usage')).toBe(0);
    // The Super Admin sees aggregate usage, which the brief asks for.
    expect(await countAs(USERS.admin, 'ai_usage')).toBe(1);
  });

  it('the audit log is Super Admin only and cannot be written with a user token', async () => {
    await db.asService(
      `insert into audit_events (workspace_id, actor_id, action, target_type)
       values ($1, $2, 'teacher.suspend', 'membership')`,
      [ws.id, USERS.admin],
    );
    expect(await countAs(USERS.admin, 'audit_events')).toBe(1);
    expect(await countAs(USERS.teacherA, 'audit_events')).toBe(0);

    await expect(
      db.asUser(
        USERS.admin,
        `insert into audit_events (workspace_id, actor_id, action, target_type)
         values ($1, $2, 'forged', 'membership')`,
        [ws.id, USERS.admin],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('the rate limit table is unreachable with any user token', async () => {
    await expect(db.asUser(USERS.admin, 'select * from rate_limits')).rejects.toSatisfy(
      isPermissionDenied,
    );
  });
});
