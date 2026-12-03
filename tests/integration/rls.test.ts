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

  /*
   * REWRITTEN for 0028, not deleted.
   *
   * This test asserted that the Super Admin could read NONE of a teacher's
   * work, which was true of every role until the school's owner decided
   * otherwise: the head of the school reads teachers' lessons, results, class
   * logs and syllabus; the office does not. The test that now holds the line
   * is `an ordinary administrator still cannot`, further down -- the office is
   * where the boundary actually sits.
   *
   * Kept here rather than removed so that a reader of the old suite sees the
   * rule change rather than a missing test.
   */
  it('CAN read a teacher lessons and class logs, because the owner chose that', async () => {
    expect(await countAs(USERS.admin, 'lessons')).toBeGreaterThan(0);
    expect(await countAs(USERS.admin, 'class_logs')).toBeGreaterThan(0);
  });

  it('still cannot WRITE them', async () => {
    // The widening is SELECT only; the detailed version is in the 0028 block.
    await db.asUser(USERS.admin, `update class_logs set what_was_taught = 'rewritten'`);
    const [row] = await db.asService<{ n: number }>(
      `select count(*)::int as n from class_logs where what_was_taught = 'rewritten'`,
    );
    expect(row!.n).toBe(0);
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

  /*
   * 0022. The head of the school may LOOK at what every teacher is teaching,
   * and may not touch it. The three tests below are the whole of that decision:
   * one says the eye works, two say it is an eye and not a hand.
   */
  it('the super admin can see a teacher private subject (0022)', async () => {
    const seen = await db.asUser<{ code: string; owner_id: string }>(
      USERS.admin,
      `select code, owner_id from subjects where code = 'robotics'`,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.owner_id).toBe(USERS.teacherB);
  });

  it('an ordinary administrator still cannot: this is the owner\'s business', async () => {
    // `app_is_super_admin`, deliberately, not `app_is_admin`. The office runs
    // the timetable; it has no reason to read what a teacher invented.
    const seen = await db.asUser<{ code: string }>(
      USERS.officeAdmin,
      `select code from subjects where code = 'robotics'`,
    );
    expect(seen).toHaveLength(0);
  });

  it('the super admin cannot rename, archive or delete it', async () => {
    /*
     * A widened SELECT must not become a widened write. `subjects_admin_all` is
     * pinned to `visibility = 'shared'` in both USING and WITH CHECK, so these
     * three statements affect nothing. They do not raise: an UPDATE or DELETE
     * that matches no row under RLS simply reports zero rows, which is the
     * failure mode this project has called "the hardest one to notice". So the
     * row is read back with the service role to prove it is untouched.
     */
    await db.asUser(
      USERS.admin,
      `update subjects set name = 'Renamed by the head' where code = 'robotics'`,
    );
    await db.asUser(USERS.admin, `update subjects set archived = true where code = 'robotics'`);
    await db.asUser(USERS.admin, `delete from subjects where code = 'robotics'`);

    const [row] = await db.asService<{ name: string; archived: boolean }>(
      `select name, archived from subjects where code = 'robotics'`,
    );
    expect(row).toBeDefined();
    expect(row!.name).toBe('Robotics Club');
    expect(row!.archived).toBe(false);
  });

  it('the super admin still cannot make a private subject of their own look shared', async () => {
    // The CHECK constraint pairs visibility with owner_id; this guards against
    // 0022 having loosened the pairing by accident.
    await expect(
      db.asUser(
        USERS.admin,
        `insert into subjects (workspace_id, owner_id, code, name, visibility)
         values ($1, $2, 'mixed', 'Mixed', 'shared')`,
        [ws.id, USERS.admin],
      ),
    ).rejects.toThrow();
  });
});

describe('explicit sharing', () => {
  it('a shared lesson becomes discoverable, and nothing else does', async () => {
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

    // The resource becomes visible — that is what sharing means.
    expect(await countAs(USERS.teacherB, 'resources')).toBe(1);

    // But the lesson ROW stays unreadable. Since migration 0009 the content
    // comes only from `app_shared_lesson()`, which strips the assessment and
    // teacher-notes sections inside the database. Reading the row directly
    // would have handed over both.
    expect(await countAs(USERS.teacherB, 'lessons')).toBe(0);

    const sanitised = await db.asUser(USERS.teacherB, 'select id from app_shared_lesson($1)', [
      ws.teacherALessonId,
    ]);
    expect(sanitised).toHaveLength(1);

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

describe('sharing does not expose answers or teacher notes', () => {
  /*
   * The important property: this is enforced in the DATABASE, not in the route.
   *
   * `GET /api/config` hands the browser the Supabase URL and anon key, because
   * the client talks to Supabase Auth directly. A teacher can therefore query
   * PostgREST themselves. An owner filter in a route handler would not stop
   * them; only RLS and the sanitising functions do. These tests query the
   * database the way that teacher would.
   */
  let sharedQuizId: string;
  let sharedLessonId: string;

  beforeAll(async () => {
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
              answer: {
                choiceId: 'b',
                expected: null,
                rationale: { en: 'Three groups of four.', te: '' },
                criteria: [],
              },
            },
          ],
        }),
      ],
    );
    sharedQuizId = quiz!.id;
    sharedLessonId = ws.teacherALessonId;

    for (const [kind, column, id] of [
      ['quiz', 'quiz_id', sharedQuizId],
      ['lesson', 'lesson_id', sharedLessonId],
    ] as const) {
      const [resource] = await db.asService<{ id: string }>(
        `insert into resources (workspace_id, owner_id, kind, title, ${column})
         values ($1, $2, $3, 'Shared item', $4) returning id`,
        [ws.id, USERS.teacherA, kind, id],
      );
      await db.asService(
        `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
        [ws.id, resource!.id, USERS.teacherA],
      );
    }
  });

  it('a colleague cannot read the shared quiz row at all', async () => {
    // The row-level share policy was removed precisely so that `body` — which
    // holds the answer key — is unreachable however the query is made.
    const rows = await db.asUser(USERS.teacherB, 'select * from quizzes where id = $1', [
      sharedQuizId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('a colleague cannot read the shared lesson row at all', async () => {
    const rows = await db.asUser(USERS.teacherB, 'select * from lessons where id = $1', [
      sharedLessonId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('the sanitised quiz function returns the questions without any answer', async () => {
    const [shared] = await db.asUser<{ title: string; body: { questions: Record<string, unknown>[] } }>(
      USERS.teacherB,
      'select title, body from app_shared_quiz($1)',
      [sharedQuizId],
    );
    expect(shared!.title).toBe('Shared starter quiz');
    expect(shared!.body.questions).toHaveLength(1);
    // The question and its choices survive; the key does not.
    expect(shared!.body.questions[0]!.prompt).toBeDefined();
    expect(shared!.body.questions[0]!.choices).toBeDefined();
    expect('answer' in shared!.body.questions[0]!).toBe(false);
    expect(JSON.stringify(shared)).not.toContain('Three groups of four');
  });

  it('the sanitised lesson function strips assessment and teacher notes', async () => {
    const [shared] = await db.asUser<{ body: { sections: Record<string, unknown> } }>(
      USERS.teacherB,
      'select body from app_shared_lesson($1)',
      [sharedLessonId],
    );
    const sections = shared!.body.sections;
    expect(sections.explanation).toBeDefined();
    expect(sections.practice).toBeDefined();
    // The two teacher-only sections are gone, matching shared/present.ts.
    expect('assessment' in sections).toBe(false);
    expect('teacher_notes' in sections).toBe(false);
    // And the marking guidance really is absent from the payload.
    expect(JSON.stringify(shared)).not.toContain('accept a drawing of two groups');
  });

  it('a teacher who is not a member of the workspace gets nothing', async () => {
    const rows = await db.asUser(USERS.outsider, 'select * from app_shared_quiz($1)', [
      sharedQuizId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('a suspended teacher gets nothing from the sanitised functions either', async () => {
    const rows = await db.asUser(USERS.suspended, 'select * from app_shared_lesson($1)', [
      sharedLessonId,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('a colleague can still PROJECT a shared lesson, via the sanitised function', async () => {
    /*
     * Regression guard. Removing the share policies made the raw row
     * owner-only, which silently broke Class Mode for shared content: the
     * presentation route selected the raw row and got nothing. It fails
     * closed, so it was lost functionality rather than exposure — and nothing
     * caught it, because no test covered that route's data access.
     *
     * This asserts both halves: the raw query a colleague would make returns
     * nothing, and the path the route now takes returns the lesson.
     */
    const raw = await db.asUser(
      USERS.teacherB,
      'select id, title, body from lessons where id = $1 and workspace_id = $2',
      [sharedLessonId, ws.id],
    );
    expect(raw).toHaveLength(0);

    const [viaFunction] = await db.asUser<{ title: string }>(
      USERS.teacherB,
      'select title from app_shared_lesson($1)',
      [sharedLessonId],
    );
    expect(viaFunction?.title).toBe('Multiplication as repeated addition');
  });

  it('a colleague can still PROJECT a shared quiz, via the sanitised function', async () => {
    const raw = await db.asUser(
      USERS.teacherB,
      'select id from quizzes where id = $1 and workspace_id = $2',
      [sharedQuizId, ws.id],
    );
    expect(raw).toHaveLength(0);

    const [viaFunction] = await db.asUser<{ title: string }>(
      USERS.teacherB,
      'select title from app_shared_quiz($1)',
      [sharedQuizId],
    );
    expect(viaFunction?.title).toBe('Shared starter quiz');
  });

  it('an unshared lesson is not reachable through the function', async () => {
    const [unshared] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body)
       values ($1, $2, $3, 'Private lesson', $4::jsonb) returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths, JSON.stringify({ version: 1, language: 'en', sections: {}, sources: [], assumptions: [] })],
    );
    const rows = await db.asUser(USERS.teacherB, 'select * from app_shared_lesson($1)', [
      unshared!.id,
    ]);
    expect(rows).toHaveLength(0);
    await db.asService('delete from lessons where id = $1', [unshared!.id]);
  });
});

describe('publishing someone else\'s work', () => {
  it('a teacher cannot create a resource pointing at a colleague lesson', async () => {
    // Without the ownership check in resources_insert_own, a teacher who knew a
    // colleague's lesson id could publish and share it workspace-wide.
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
         values ($1, $2, 'lesson', 'Not mine', $3)`,
        [ws.id, USERS.teacherB, ws.teacherALessonId],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('a teacher cannot repoint their own resource at a colleague lesson', async () => {
    const [mine] = await db.asUser<{ id: string }>(
      USERS.teacherB,
      `insert into resources (workspace_id, owner_id, kind, title, url)
       values ($1, $2, 'link', 'My link', 'https://example.test') returning id`,
      [ws.id, USERS.teacherB],
    );
    await expect(
      db.asUser(USERS.teacherB, `update resources set kind = 'lesson', lesson_id = $1 where id = $2`, [
        ws.teacherALessonId,
        mine!.id,
      ]),
    ).rejects.toSatisfy(isPermissionDenied);
    await db.asService('delete from resources where id = $1', [mine!.id]);
  });

  it('cannot repoint a resource at a colleague attachment on UPDATE either', async () => {
    // The insert policy checked all three referenced ids; the update policy
    // originally omitted attachment_id, so a link could be created and then
    // converted into a file pointing at someone else's upload.
    const path = `${ws.id}/${USERS.teacherA}/${crypto.randomUUID()}`;
    const [theirs] = await db.asService<{ id: string }>(
      `insert into attachments (workspace_id, owner_id, storage_path, content_type, size_bytes)
       values ($1, $2, $3, 'application/pdf', 1024) returning id`,
      [ws.id, USERS.teacherA, path],
    );

    const [mine] = await db.asUser<{ id: string }>(
      USERS.teacherB,
      `insert into resources (workspace_id, owner_id, kind, title, url)
       values ($1, $2, 'link', 'Innocent link', 'https://example.test') returning id`,
      [ws.id, USERS.teacherB],
    );

    await expect(
      db.asUser(
        USERS.teacherB,
        `update resources set kind = 'file', attachment_id = $1 where id = $2`,
        [theirs!.id, mine!.id],
      ),
    ).rejects.toSatisfy(isPermissionDenied);

    await db.asService('delete from resources where id = $1', [mine!.id]);
    await db.asService('delete from attachments where id = $1', [theirs!.id]);
  });

  it('a teacher can still publish their own lesson', async () => {
    const [own] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body)
       values ($1, $2, $3, 'Teacher B lesson', $4::jsonb) returning id`,
      [ws.id, USERS.teacherB, ws.subjects.maths, JSON.stringify({ version: 1, language: 'en', sections: {}, sources: [], assumptions: [] })],
    );
    const created = await db.asUser(
      USERS.teacherB,
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Mine', $3) returning id`,
      [ws.id, USERS.teacherB, own!.id],
    );
    expect(created).toHaveLength(1);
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
    await db.asService(
      'insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now())',
      [INVITEE, 'late.joiner@example.test'],
    );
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

  it('refuses an account whose address is not confirmed', async () => {
    /*
     * The hole migration 0011 closes. `app_claim_invitation` matches an
     * outstanding invitation on the caller's own address, which is only safe
     * while nobody can hold an account for an address they do not control.
     *
     * The deployed project was found with public signup enabled AND
     * autoconfirm on, and the anon key is public by design (GET /api/config).
     * So a stranger could sign up as a pending invitee and claim a teacher's
     * membership -- which carries quiz answer keys and class results.
     *
     * An unconfirmed address is an unproven claim to an inbox, and claiming an
     * invitation is precisely where that distinction decides access.
     */
    const UNCONFIRMED = '77777777-7777-7777-7777-777777777777';
    await db.asService('insert into auth.users (id, email) values ($1, $2)', [
      UNCONFIRMED,
      'impostor.target@example.test',
    ]);
    await db.asService(
      `insert into memberships (workspace_id, invited_email, role, status)
       values ($1, 'impostor.target@example.test', 'teacher', 'invited')`,
      [ws.id],
    );

    const [result] = await db.asUser<{ claimed: boolean; workspace_id: string | null }>(
      UNCONFIRMED,
      'select * from app_claim_invitation()',
    );
    expect(result!.claimed).toBe(false);
    expect(result!.workspace_id).toBeNull();
    expect(await countAs(UNCONFIRMED, 'subjects')).toBe(0);

    // The invitation is untouched, so the real teacher can still claim it.
    const [invitation] = await db.asService<{ user_id: string | null; status: string }>(
      `select user_id, status from memberships
        where invited_email = 'impostor.target@example.test'`,
    );
    expect(invitation!.user_id).toBeNull();
    expect(invitation!.status).toBe('invited');
  });

  it('accepts the same account once its address is confirmed', async () => {
    // The other half of the check: confirmation is what was missing, not the
    // invitation. This also proves 0011 did not simply break the feature.
    const UNCONFIRMED = '77777777-7777-7777-7777-777777777777';
    await db.asService('update auth.users set email_confirmed_at = now() where id = $1', [
      UNCONFIRMED,
    ]);

    const [result] = await db.asUser<{ claimed: boolean; workspace_id: string | null }>(
      UNCONFIRMED,
      'select * from app_claim_invitation()',
    );
    expect(result!.claimed).toBe(true);
    expect(result!.workspace_id).toBe(ws.id);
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

describe('the administrator role', () => {
  /*
   * Migration 0014 added a third role so a school's office staff are not the
   * owner. These tests are almost all about what an administrator CANNOT do,
   * because that is the half that makes the role a rung rather than a synonym
   * for the owner.
   *
   * They run against the real migrations, which is how two holes in 0014 were
   * found before it shipped: a Postgres policy cannot restrict which COLUMNS an
   * UPDATE writes, so guarding a column in a route handler guards nothing --
   * the browser holds the public anon key and can call PostgREST directly.
   */

  it('may edit the school settings', async () => {
    await expect(
      db.asUser(USERS.officeAdmin, `update workspaces set name = 'Renamed School' where id = $1`, [
        ws.id,
      ]),
    ).resolves.toBeDefined();
  });

  it('may NOT change the AI provider', async () => {
    // The provider decides what the school spends. An administrator switching
    // it, or raising a ceiling, is a financial decision and not an
    // administrative one.
    await expect(
      db.asUser(USERS.officeAdmin, `update workspaces set ai_provider = 'gemini' where id = $1`, [
        ws.id,
      ]),
    ).rejects.toThrow(/owner/i);
  });

  it('may NOT raise the AI quota', async () => {
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `update workspaces set ai_per_teacher_per_day = 500 where id = $1`,
        [ws.id],
      ),
    ).rejects.toThrow(/owner/i);
  });

  it('may NOT promote themselves to owner', async () => {
    /*
     * The escalation 0015 closed. `0010_grants.sql` grants UPDATE on
     * memberships to `authenticated`, and 0014 briefly added an UPDATE policy
     * so an administrator could suspend a teacher -- which also admitted
     * PATCHing their own `role`. The policy was dropped (the suspension route
     * uses the service-role client and never needed it) and a trigger backs it
     * up.
     */
    const before = await db.asService<{ role: string }>(
      `select role from memberships where user_id = $1`,
      [USERS.officeAdmin],
    );
    expect(before[0]!.role).toBe('admin');

    // Either outcome is acceptable: refused outright, or admitted but matching
    // no rows. What must NOT happen is the role changing.
    await db
      .asUser(USERS.officeAdmin, `update memberships set role = 'super_admin' where user_id = $1`, [
        USERS.officeAdmin,
      ])
      .catch(() => undefined);

    const after = await db.asService<{ role: string }>(
      `select role from memberships where user_id = $1`,
      [USERS.officeAdmin],
    );
    expect(after[0]!.role).toBe('admin');
  });

  it('may NOT promote a teacher', async () => {
    await db
      .asUser(USERS.officeAdmin, `update memberships set role = 'admin' where user_id = $1`, [
        USERS.teacherA,
      ])
      .catch(() => undefined);

    const after = await db.asService<{ role: string }>(
      `select role from memberships where user_id = $1`,
      [USERS.teacherA],
    );
    expect(after[0]!.role).toBe('teacher');
  });

  it('may NOT read a teacher lessons', async () => {
    /*
     * The guarantee the role system must not quietly widen. `0006_rls.sql`
     * names super_admin nine times -- settings, memberships, the shared
     * catalogue -- and zero times on lessons. Teacher content is
     * owner_id-scoped and no role bypasses it.
     */
    expect(await countAs(USERS.officeAdmin, 'lessons')).toBe(0);
  });

  it('may NOT read a teacher quizzes or results', async () => {
    expect(await countAs(USERS.officeAdmin, 'quizzes')).toBe(0);
    expect(await countAs(USERS.officeAdmin, 'quiz_results')).toBe(0);
  });

  it('SEES THE ROSTER — without which suspension is unreachable', async () => {
    /*
     * The bug 0017 fixed. 0014 widened the routes to `requireAdmin` but left
     * `memberships_select_admin` on `app_is_super_admin`, so an administrator
     * passed every authorisation check and then read ONE row -- their own, via
     * memberships_select_self. They could never obtain the membership id that
     * PATCH /api/admin/teachers/:id/status needs, so the role's headline power
     * was unreachable through the interface. No error; the screen was blank.
     *
     * A widened route over an unwidened policy fails by returning NOTHING,
     * which is the hardest failure to notice.
     */
    const rows = await db.asUser<{ id: string }>(
      USERS.officeAdmin,
      'select id from memberships',
    );
    expect(rows.length).toBeGreaterThan(1);
  });

  it('reads the audit log and the AI usage it is told it can read', async () => {
    // Migration 0014's comment promised both. Before 0017 an administrator read
    // zero rows from each.
    await expect(
      db.asUser(USERS.officeAdmin, 'select count(*) from audit_events'),
    ).resolves.toBeDefined();
    await expect(
      db.asUser(USERS.officeAdmin, 'select count(*) from ai_usage'),
    ).resolves.toBeDefined();
  });

  it('may set term dates and holidays, which its routes already allow', async () => {
    // POST /api/terms and POST /api/calendar were switched to requireAdmin,
    // so before 0017 an administrator passed the route and then hit
    // "new row violates row-level security policy".
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into terms (workspace_id, name, start_date, end_date)
         values ($1, 'Admin-created term', '2027-01-05', '2027-03-20')`,
        [ws.id],
      ),
    ).resolves.toBeDefined();
  });

  it('may NOT suspend the owner, even by direct SQL', async () => {
    /*
     * 0015 kept a trigger as defence in depth but only guarded `role`. The
     * grant on memberships is permanent, so the day an UPDATE policy returns --
     * which is exactly what 0014 did, for a real reason -- an administrator
     * could suspend the owner with one direct call and only the route stood in
     * the way. 0017 guards `status` for non-teacher rows too.
     */
    await db
      .asUser(
        USERS.officeAdmin,
        `update memberships set status = 'suspended' where user_id = $1`,
        [USERS.admin],
      )
      .catch(() => undefined);

    const rows = await db.asService<{ status: string }>(
      `select status from memberships where user_id = $1`,
      [USERS.admin],
    );
    expect(rows[0]!.status).toBe('active');
  });

  it('sees the shared catalogue, like any member', async () => {
    // The role restricts; it does not take away what every teacher has.
    expect(await countAs(USERS.officeAdmin, 'subjects')).toBeGreaterThan(0);
  });

  it('the owner MAY change the AI provider', async () => {
    // The other half: the guard must not lock the owner out of their own setting.
    await expect(
      db.asUser(USERS.admin, `update workspaces set ai_provider = 'gemini' where id = $1`, [ws.id]),
    ).resolves.toBeDefined();
  });

  it('nobody may move a membership to another user', async () => {
    /*
     * Asserted as "the row does not change", not "it throws". With no UPDATE
     * policy on memberships the statement matches zero rows and the trigger
     * never fires, so RLS refuses it silently -- two different mechanisms, one
     * outcome. Testing the outcome means the test still holds if a future
     * migration re-adds a policy and the trigger becomes the thing that stops
     * it.
     */
    await db
      .asUser(USERS.admin, `update memberships set user_id = $1 where user_id = $2`, [
        USERS.outsider,
        USERS.teacherA,
      ])
      .catch(() => undefined);

    const rows = await db.asService<{ user_id: string }>(
      `select user_id from memberships where user_id = $1`,
      [USERS.teacherA],
    );
    expect(rows).toHaveLength(1);
  });

  it('a suspended administrator loses administration at once', async () => {
    // `app_is_admin` tests status, so revoking access does not wait for a
    // session to expire.
    await db.asService(`update memberships set status = 'suspended' where user_id = $1`, [
      USERS.officeAdmin,
    ]);
    await expect(
      db.asUser(USERS.officeAdmin, `update workspaces set name = 'Nope' where id = $1`, [ws.id]),
    ).resolves.toHaveLength(0);
    await db.asService(`update memberships set status = 'active' where user_id = $1`, [
      USERS.officeAdmin,
    ]);
  });
});

describe('the columns the view-as route selects', () => {
  /*
   * These exist because two of them did not.
   *
   * `GET /api/admin/view-as/:id` shipped selecting `tasks.status` and
   * `quiz_results.recorded_on`. Neither column exists -- they are `completed`
   * and `taken_on` -- so PostgREST returned 42703, the Worker mapped it to a
   * 500, and the feature was broken for every administrator from the moment it
   * deployed. TypeScript cannot catch it: a select list is a string.
   *
   * My own live verification missed it because it exercised the REFUSAL paths
   * (own account, unknown uuid, malformed uuid) and never the success path,
   * since the workspace has one member. Proving something is correctly refused
   * is not proving it works.
   *
   * Running the literal column lists against the real migrations is the
   * cheapest guard: a renamed or dropped column fails here rather than in
   * front of a head teacher.
   */
  const SELECTS: [string, string][] = [
    ['lessons', 'id,title,status,period_date,subject_id,class_id,updated_at'],
    ['schedule_slots', 'id,weekday,start_time,end_time,subject_id,class_id,period_label,room'],
    ['syllabus_topics', 'id,title,unit,status,subject_id,class_id,sequence'],
    ['tasks', 'id,title,due_date,completed'],
    ['quiz_results', 'id,quiz_id,class_id,present_count,average_percent,taken_on'],
    ['memberships', 'id,user_id,role,status,invited_email'],
    ['profiles', 'display_name'],
  ];

  it.each(SELECTS)('every column view-as reads from %s exists', async (table, columns) => {
    await expect(
      db.asService(`select ${columns} from ${table} limit 1`),
    ).resolves.toBeDefined();
  });

  it('orders by columns that exist', async () => {
    // `order: 'taken_on.desc'` was `recorded_on.desc`, which would have failed
    // even after the select list was corrected.
    await expect(
      db.asService('select id from quiz_results order by taken_on desc limit 1'),
    ).resolves.toBeDefined();
    await expect(
      db.asService('select id from tasks order by due_date asc limit 1'),
    ).resolves.toBeDefined();
  });
});

describe('the school timetable', () => {
  /*
   * Migration 0019 lets the office enter the timetable once instead of forty
   * teachers entering it forty times. The risk it introduces is specific: an
   * administrator policy over `schedule_slots` admits writing ANY `owner_id`,
   * because a policy cannot restrict which COLUMNS a statement writes. So the
   * tests below are mostly about who may put a period on whose timetable.
   */

  it('an administrator may create a period for a teacher', async () => {
    const rows = await db.asUser<{ id: string }>(
      USERS.officeAdmin,
      `insert into schedule_slots
         (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time)
       values ($1, $2, $3, $4, 'monday', '08:00', '08:40')
       returning id`,
      [ws.id, USERS.teacherA, ws.teacherAClassId, ws.subjects.maths],
    );
    expect(rows).toHaveLength(1);
  });

  it('the teacher SEES the period the office entered', async () => {
    // The whole point. If the office enters it and the teacher cannot see it,
    // nothing has been gained.
    const rows = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `select id from schedule_slots where start_time = '08:00'`,
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it('another teacher does NOT see it', async () => {
    const rows = await db.asUser<{ id: string }>(
      USERS.teacherB,
      `select id from schedule_slots where start_time = '08:00'`,
    );
    expect(rows).toHaveLength(0);
  });

  it('a TEACHER may not put a period on a colleague timetable', async () => {
    /*
     * The hole the trigger closes. The ordinary owner policies plus a crafted
     * PostgREST call would otherwise let one teacher write a row with another
     * teacher's owner_id — the insert policy checks `owner_id = auth.uid()`,
     * but a teacher who is ALSO allowed to write their own rows could not be
     * stopped from naming someone else by RLS alone once an admin policy
     * exists on the same table.
     */
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time)
         values ($1, $2, $3, $4, 'tuesday', '09:00', '09:40')`,
        [ws.id, USERS.teacherA, ws.teacherAClassId, ws.subjects.maths],
      ),
    ).rejects.toThrow();
  });

  it('nobody may assign a period to a non-member', async () => {
    // An outsider's uuid would otherwise silently create a period belonging to
    // someone with no membership at all.
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time)
         values ($1, $2, $3, $4, 'tuesday', '10:00', '10:40')`,
        [ws.id, USERS.outsider, ws.teacherAClassId, ws.subjects.maths],
      ),
    ).rejects.toThrow(/active member/i);
  });

  it('nobody may assign a period to a SUSPENDED member', async () => {
    await db.asService(`update memberships set status = 'suspended' where user_id = $1`, [
      USERS.teacherB,
    ]);
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time)
         values ($1, $2, $3, $4, 'wednesday', '11:00', '11:40')`,
        [ws.id, USERS.teacherB, ws.teacherAClassId, ws.subjects.maths],
      ),
    ).rejects.toThrow(/active member/i);
    await db.asService(`update memberships set status = 'active' where user_id = $1`, [
      USERS.teacherB,
    ]);
  });

  it('an administrator may move a period to a different teacher', async () => {
    const [slot] = await db.asService<{ id: string }>(
      `select id from schedule_slots where start_time = '08:00' limit 1`,
    );
    await expect(
      db.asUser(USERS.officeAdmin, `update schedule_slots set owner_id = $1 where id = $2`, [
        USERS.teacherB,
        slot!.id,
      ]),
    ).resolves.toBeDefined();

    const seen = await db.asUser<{ id: string }>(
      USERS.teacherB,
      `select id from schedule_slots where id = $1`,
      [slot!.id],
    );
    expect(seen).toHaveLength(1);
  });

  it('an administrator still cannot read a teacher LESSON', async () => {
    /*
     * The boundary this change must not move. A timetable says Priya teaches
     * 6A maths at 09:30; it does not say what she plans to teach. Lessons,
     * quizzes and results stay owner-scoped and no policy here touches them.
     */
    expect(await countAs(USERS.officeAdmin, 'lessons')).toBe(0);
    expect(await countAs(USERS.officeAdmin, 'quizzes')).toBe(0);
  });
});

describe('what 0019 missed', () => {
  /*
   * Five HIGH findings from an audit of the school-timetable change, all the
   * same shape: widening WHO MAY READ a table without re-checking every query
   * that reads it. Each of these failed before the fix.
   */

  it('an exception belongs to the teacher who owns the SLOT', async () => {
    /*
     * The route hardcoded the CALLER as owner, so an administrator cancelling
     * teacher A's period created a row owned by the administrator pointing at
     * A's slot. Exceptions are read owner-scoped, so A's Today still showed
     * the period going ahead and the administrator could not see the
     * cancellation either — inert in every view.
     */
    const [slot] = await db.asService<{ id: string; owner_id: string }>(
      `select id, owner_id from schedule_slots where owner_id = $1 limit 1`,
      [USERS.teacherA],
    );
    expect(slot).toBeDefined();

    await db.asService(
      `insert into period_exceptions (workspace_id, owner_id, slot_id, original_date, kind)
       values ($1, $2, $3, '2027-03-01', 'cancelled')`,
      [ws.id, slot!.owner_id, slot!.id],
    );

    const seen = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `select id from period_exceptions where original_date = '2027-03-01'`,
    );
    expect(seen).toHaveLength(1);
  });

  it('one teacher exception cannot block another from cancelling', async () => {
    /*
     * `exceptions_unique` was `(slot_id, original_date)` — global — while
     * reads are owner-scoped. A row the teacher could not see made their own
     * cancellation fail forever. Reachable as a cross-teacher denial of
     * service before 0019, and an everyday accident after it.
     */
    const [slot] = await db.asService<{ id: string }>(
      `select id from schedule_slots where owner_id = $1 limit 1`,
      [USERS.teacherA],
    );

    await db.asService(
      `insert into period_exceptions (workspace_id, owner_id, slot_id, original_date, kind)
       values ($1, $2, $3, '2027-04-01', 'cancelled')`,
      [ws.id, USERS.teacherB, slot!.id],
    );

    // Teacher A must still be able to cancel their own period that day.
    await expect(
      db.asService(
        `insert into period_exceptions (workspace_id, owner_id, slot_id, original_date, kind)
         values ($1, $2, $3, '2027-04-01', 'cancelled')`,
        [ws.id, USERS.teacherA, slot!.id],
      ),
    ).resolves.toBeDefined();
  });

  it('a class created for a teacher is visible TO that teacher', async () => {
    /*
     * The route hardcoded the caller as owner, so a class the office created
     * was invisible to the teacher who teaches it: her pickers stayed empty,
     * her timetable showed a period whose class could not be resolved, and AI
     * generation with that classId would 404 for her.
     */
    await db.asUser(
      USERS.officeAdmin,
      `insert into classes (workspace_id, owner_id, subject_id, name, grade, section)
       values ($1, $2, $3, 'Class 9 Science', '9', 'B')`,
      [ws.id, USERS.teacherA, ws.subjects.science ?? ws.subjects.maths],
    );

    const seen = await db.asUser<{ id: string }>(
      USERS.teacherA,
      `select id from classes where grade = '9' and section = 'B'`,
    );
    expect(seen).toHaveLength(1);
  });
});

/*
 * The office entering a teacher's timetable (0019), end to end at the database.
 *
 * This is the half of the feature that could not be proven against the
 * deployed Worker: the live workspace has ONE member, so acting for ANOTHER
 * teacher had no success path to test. Refusals were testable and were tested;
 * "it actually works" was not — which is precisely how the view-as feature
 * shipped completely broken.
 *
 * Here there are two real teachers and a real office account, so the claim can
 * be checked properly: the office writes the row, the TEACHER can read it, and
 * her colleague cannot.
 */
describe('the office entering a teacher timetable', () => {
  it('an administrator can create a period owned by a teacher', async () => {
    await db.asUser(
      USERS.officeAdmin,
      `insert into schedule_slots
         (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
       values ($1, $2, $3, (select subject_id from classes where id = $3), 'thursday', '14:00', '14:40', 'Office period')`,
      [ws.id, USERS.teacherA, ws.teacherAClassId],
    );

    const [row] = await db.asService<{ owner_id: string }>(
      `select owner_id from schedule_slots where period_label = 'Office period'`,
    );
    // Owned by the TEACHER, not by the office that created it.
    expect(row!.owner_id).toBe(USERS.teacherA);
  });

  it('the teacher can read the period the office created for her', async () => {
    /*
     * The reason ownership matters. `schedule_slots_select_own` is
     * `owner_id = auth.uid()`, so a period the office kept for itself would be
     * invisible to her: her planner would show nothing, and the whole feature
     * would be silently useless.
     */
    const mine = await db.asUser<{ period_label: string }>(
      USERS.teacherA,
      `select period_label from schedule_slots where period_label = 'Office period'`,
    );
    expect(mine).toHaveLength(1);
  });

  it('her colleague cannot', async () => {
    const theirs = await db.asUser<{ period_label: string }>(
      USERS.teacherB,
      `select period_label from schedule_slots where period_label = 'Office period'`,
    );
    expect(theirs).toHaveLength(0);
  });

  it('an administrator can create a class owned by a teacher, and she can read it', async () => {
    await db.asUser(
      USERS.officeAdmin,
      `insert into classes (workspace_id, owner_id, subject_id, name, grade, section)
       values ($1, $2, (select id from subjects where visibility = 'shared' limit 1),
               'Office class', '9', 'Z')`,
      [ws.id, USERS.teacherA],
    );

    const mine = await db.asUser<{ name: string }>(
      USERS.teacherA,
      `select name from classes where name = 'Office class'`,
    );
    expect(mine).toHaveLength(1);

    const theirs = await db.asUser<{ name: string }>(
      USERS.teacherB,
      `select name from classes where name = 'Office class'`,
    );
    expect(theirs).toHaveLength(0);
  });

  it('a TEACHER cannot create a period owned by a colleague', async () => {
    /*
     * The database backstop behind `resolveOwner`. The route refuses this
     * first, but a route check that is the only guard is one refactor from
     * being gone.
     */
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
         values ($1, $2, $3, (select subject_id from classes where id = $3), 'friday', '15:00', '15:40', 'Forged')`,
        [ws.id, USERS.teacherA, ws.teacherAClassId],
      ),
    ).rejects.toThrow();
  });

  it('refuses a period for somebody who is not an active member', async () => {
    // `app_guard_owned_row_membership` (0019): a suspended teacher cannot read
    // what we would write, and an invited one has no account to own it.
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
         values ($1, $2, $3, (select subject_id from classes where id = $3), 'friday', '16:00', '16:40', 'Suspended')`,
        [ws.id, USERS.suspended, ws.teacherAClassId],
      ),
    ).rejects.toThrow();
  });

  it('refuses two periods that overlap for one teacher (0025)', async () => {
    // The clash guard, which the live check found was NOT enforced by
    // `slots_no_duplicate`: same teacher, same weekday, overlapping times, a
    // different class was accepted and produced two periods at once.
    await expect(
      db.asUser(
        USERS.officeAdmin,
        `insert into schedule_slots
           (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
         values ($1, $2, (select id from classes where name = 'Office class'),
                 (select subject_id from classes where name = 'Office class'),
                 'thursday', '14:20', '15:00', 'Clash')`,
        [ws.id, USERS.teacherA],
      ),
    ).rejects.toThrow();
  });

  it('allows a period that merely touches another at the boundary', async () => {
    // Must NOT be refused, or a normal back-to-back timetable is unbuildable.
    await db.asUser(
      USERS.officeAdmin,
      `insert into schedule_slots
         (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
       values ($1, $2, (select id from classes where name = 'Office class'),
               (select subject_id from classes where name = 'Office class'),
               'thursday', '14:40', '15:20', 'Back to back')`,
      [ws.id, USERS.teacherA],
    );
    const [row] = await db.asService<{ n: number }>(
      `select count(*)::int as n from schedule_slots where period_label = 'Back to back'`,
    );
    expect(row!.n).toBe(1);
  });
});

/*
 * 0028: the three-way rule the school owner chose.
 *
 *   super_admin -- reads any teacher's work
 *   admin       -- runs the school, does NOT read teachers' work
 *   teacher     -- their own
 *
 * Before 0028 NOBODY could, whatever their role, which is why a term report
 * could only ever report on the account reading it. The tests below are the
 * whole of that decision, including the half that is easy to lose: the
 * administrator must STILL be refused.
 */
describe('who may read a teacher work (0028)', () => {
  /*
   * Asserted against teacher A's OWN rows by owner_id, not against total
   * counts. Earlier tests in this file create rows of their own, so a total is
   * not stable this far down — and the question here is specifically "can you
   * see somebody ELSE's work", which a total cannot answer.
   *
   * `quiz_results` is left out: `app_seed_demo_teacher` does not seed any, so
   * there is nothing to be visible or hidden, and a test asserting zero would
   * pass whatever the policy said.
   */
  const TABLES = ['lessons', 'class_logs', 'syllabus_topics'] as const;

  const teacherARows = async (actor: string, table: string): Promise<number> => {
    const rows = await db.asUser<{ n: number }>(
      actor,
      `select count(*)::int as n from ${table} where owner_id = $1`,
      [USERS.teacherA],
    );
    return rows[0]!.n;
  };

  it('teacher A really does have rows in each table, so the rest means something', async () => {
    for (const table of TABLES) {
      const rows = await db.asService<{ n: number }>(
        `select count(*)::int as n from ${table} where owner_id = $1`,
        [USERS.teacherA],
      );
      expect(rows[0]!.n, table).toBeGreaterThan(0);
    }
  });

  it('the super admin can read them', async () => {
    for (const table of TABLES) {
      expect(await teacherARows(USERS.admin, table), table).toBeGreaterThan(0);
    }
  });

  it('an ordinary administrator still cannot', async () => {
    // The office runs the school; a teacher's work is the owner's business.
    // This assertion is what stops `app_is_admin` creeping into 0028.
    for (const table of TABLES) {
      expect(await teacherARows(USERS.officeAdmin, table), table).toBe(0);
    }
  });

  it('a colleague still cannot', async () => {
    for (const table of TABLES) {
      expect(await teacherARows(USERS.teacherB, table), table).toBe(0);
    }
  });

  it('the super admin can READ but not WRITE a teacher lesson', async () => {
    /*
     * A widened SELECT must not become a widened write. An UPDATE matching no
     * row under RLS does not raise — it reports zero rows, which this project
     * calls the hardest failure to notice — so the row is read back with the
     * service role to prove it is untouched.
     */
    await db.asUser(USERS.admin, `update lessons set title = 'Edited by the head'`);
    await db.asUser(USERS.admin, `update lessons set status = 'archived'`);
    await db.asUser(USERS.admin, 'delete from lessons where owner_id = $1', [USERS.teacherA]);

    const [row] = await db.asService<{ title: string; status: string }>(
      'select title, status from lessons where id = $1',
      [ws.teacherALessonId],
    );
    expect(row).toBeDefined();
    expect(row!.title).toBe('Multiplication as repeated addition');
    expect(row!.status).not.toBe('archived');
  });

  it('nor a teacher class log', async () => {
    const [before] = await db.asService<{ n: number }>(
      'select count(*)::int as n from class_logs where owner_id = $1',
      [USERS.teacherA],
    );
    await db.asUser(USERS.admin, 'delete from class_logs where owner_id = $1', [USERS.teacherA]);
    const [after] = await db.asService<{ n: number }>(
      'select count(*)::int as n from class_logs where owner_id = $1',
      [USERS.teacherA],
    );
    expect(after!.n).toBe(before!.n);
  });
});

describe('a teacher own provider key (0029)', () => {
  /*
   * The owner-only claim, tested rather than asserted.
   *
   * This table is unlike every other one 0028 touches: it holds a credential
   * belonging to a PERSON, not school work, so the super admin's widened read
   * deliberately does NOT extend to it. That omission is invisible in the
   * migration — it is the absence of an `app_is_super_admin` clause — which is
   * exactly the kind of thing a later edit restores "for consistency". These
   * tests are what makes that edit fail.
   *
   * The ciphertext and iv here are placeholders, shaped to satisfy 0029's
   * base64 and length checks; the sealing itself is tested in
   * tests/unit/crypto.test.ts. What is under test is who can reach the row.
   */
  const seal = async (owner: string, hint: string): Promise<void> => {
    await db.asService(
      `insert into teacher_ai_keys (workspace_id, owner_id, provider, ciphertext, iv, hint)
       values ($1, $2, 'groq', 'c2VhbGVkYnl0ZXNzZWFs', 'aXYxMjM0NTY3OA==', $3)
       on conflict (workspace_id, owner_id) do update set hint = excluded.hint`,
      [ws.id, owner, hint],
    );
  };

  const keysVisibleTo = async (actor: string): Promise<string[]> => {
    const rows = await db.asUser<{ hint: string }>(actor, 'select hint from teacher_ai_keys');
    return rows.map((r) => r.hint).sort();
  };

  beforeAll(async () => {
    await seal(USERS.teacherA, 'AAAA');
    await seal(USERS.teacherB, 'BBBB');
  });

  it('a teacher sees their own key and only their own', async () => {
    expect(await keysVisibleTo(USERS.teacherA)).toEqual(['AAAA']);
    expect(await keysVisibleTo(USERS.teacherB)).toEqual(['BBBB']);
  });

  it('the SUPER ADMIN cannot read a teacher key', async () => {
    // The one place the owner's widened read must not reach. A provider key is
    // billed to the teacher's own account and is not school work.
    expect(await keysVisibleTo(USERS.admin)).toEqual([]);
  });

  it('an office administrator cannot read a teacher key', async () => {
    expect(await keysVisibleTo(USERS.officeAdmin)).toEqual([]);
  });

  it('an anonymous visitor is refused at the privilege layer', async () => {
    // 0029 revokes everything from `anon`, so this fails before RLS is asked.
    await expect(db.asAnon('select * from teacher_ai_keys')).rejects.toSatisfy(isPermissionDenied);
  });

  it('a teacher cannot read a colleague key by naming the owner directly', async () => {
    const rows = await db.asUser(
      USERS.teacherB,
      'select * from teacher_ai_keys where owner_id = $1',
      [USERS.teacherA],
    );
    expect(rows).toHaveLength(0);
  });

  it('a teacher cannot OVERWRITE a colleague row', async () => {
    /*
     * The write half, and the reason it matters is not obvious: an UPDATE that
     * matches no row under RLS does not raise. If the policy were widened, this
     * would silently replace another teacher's sealed key — so the row is read
     * back with the service role rather than trusting the statement's silence.
     */
    await db.asUser(
      USERS.teacherB,
      `update teacher_ai_keys set ciphertext = 'cGxhbnRlZHBsYW50ZWQ='`,
    );
    const [row] = await db.asService<{ ciphertext: string }>(
      'select ciphertext from teacher_ai_keys where owner_id = $1',
      [USERS.teacherA],
    );
    expect(row!.ciphertext).toBe('c2VhbGVkYnl0ZXNzZWFs');
  });

  it('a teacher cannot DELETE a colleague key', async () => {
    await db.asUser(USERS.teacherB, 'delete from teacher_ai_keys where owner_id = $1', [
      USERS.teacherA,
    ]);
    const [row] = await db.asService<{ n: number }>(
      'select count(*)::int as n from teacher_ai_keys where owner_id = $1',
      [USERS.teacherA],
    );
    expect(row!.n).toBe(1);
  });

  it('a teacher cannot INSERT a row owned by somebody else', async () => {
    /*
     * The shape of the attack the aad in worker/crypto.ts also guards: write a
     * row that LOOKS like it belongs to a colleague, or plant your own sealed
     * bytes under their id. `with check (owner_id = auth.uid())` refuses it.
     */
    await expect(
      db.asUser(
        USERS.teacherB,
        `insert into teacher_ai_keys (workspace_id, owner_id, provider, ciphertext, iv, hint)
         values ($1, $2, 'groq', 'cGxhbnRlZHBsYW50ZWQ=', 'aXYxMjM0NTY3OA==', 'ZZZZ')`,
        [ws.id, USERS.outsider],
      ),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('a teacher cannot MOVE their own key onto another owner', async () => {
    // Allowed by USING (the row is theirs) and refused by WITH CHECK (the new
    // owner is not). Both halves have to be present for this to fail.
    await expect(
      db.asUser(USERS.teacherB, 'update teacher_ai_keys set owner_id = $1', [USERS.teacherA]),
    ).rejects.toSatisfy(isPermissionDenied);
  });

  it('a SUSPENDED teacher cannot reach their own key', async () => {
    /*
     * `app_is_active_member` is in all four policies. The reason it is here and
     * not only on school work: a suspended account whose session has not yet
     * expired must not keep spending a provider key through the school's
     * Worker.
     */
    await seal(USERS.suspended, 'SSSS');
    expect(await keysVisibleTo(USERS.suspended)).toEqual([]);
  });

  it('an outsider sees nothing', async () => {
    expect(await keysVisibleTo(USERS.outsider)).toEqual([]);
  });
});
