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

  it('rolls back the whole recurring batch if one weekday clashes', async () => {
    await expect(db.asUser(
      USERS.teacherA,
      `insert into schedule_slots
         (workspace_id, owner_id, class_id, subject_id, weekday, start_time, end_time, period_label)
       select $1, auth.uid(), $2, (select subject_id from classes where id = $2),
              day, '14:20', '15:00', 'Batch rollback fixture'
       from unnest(array['monday','tuesday','wednesday','thursday','friday','saturday']::weekday[]) day`,
      [ws.id, ws.teacherAClassId],
    )).rejects.toThrow(/already has a period/i);
    const rows = await db.asUser(
      USERS.teacherA,
      "select id from schedule_slots where period_label = 'Batch rollback fixture'",
    );
    expect(rows).toHaveLength(0);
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
       on conflict (workspace_id, owner_id, provider) do update set hint = excluded.hint`,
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

  it('stores, replaces and removes NVIDIA independently of the Groq key', async () => {
    const putNvidia = (hint: string): Promise<unknown> => db.asUser(
      USERS.teacherA,
      `insert into teacher_ai_keys (workspace_id, owner_id, provider, ciphertext, iv, hint)
       values ($1, $2, 'nvidia', 'c2VhbGVkYnl0ZXNzZWFs', 'aXYxMjM0NTY3OA==', $3)
       on conflict (workspace_id, owner_id, provider) do update
       set ciphertext = excluded.ciphertext, iv = excluded.iv, hint = excluded.hint`,
      [ws.id, USERS.teacherA, hint],
    );
    await putNvidia('NV01');
    await putNvidia('NV02');
    expect(await keysVisibleTo(USERS.teacherA)).toEqual(['AAAA', 'NV02']);
    expect(await keysVisibleTo(USERS.teacherB)).toEqual(['BBBB']);
    expect(await keysVisibleTo(USERS.admin)).toEqual([]);
    await db.asUser(USERS.teacherA, "delete from teacher_ai_keys where provider = 'nvidia'");
    expect(await keysVisibleTo(USERS.teacherA)).toEqual(['AAAA']);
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

describe('the trash (0030)', () => {
  /*
   * The property the whole feature rests on: a trashed row is invisible
   * through ORDINARY reads, enforced by the policy rather than by every query
   * remembering a filter.
   *
   * This codebase's other reversible removal, `archived`, is filtered in the
   * route handlers -- three hand-written copies, and it has already failed
   * twice. A trash has around thirty readers. These tests exist so the policy
   * is what is relied upon, and so a migration that later drops the predicate
   * fails here rather than on a teacher's screen.
   */
  const BODY = JSON.stringify({
    version: 1,
    language: 'en',
    sections: {},
    sources: [],
    assumptions: [],
  });

  const makeLesson = async (title: string, extra = ''): Promise<string> => {
    const [row] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body${extra ? ', ' + extra.split('=')[0] : ''})
       values ($1, $2, $3, $4, $5::jsonb${extra ? ', ' + extra.split('=')[1] : ''}) returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths, title, BODY],
    );
    return row!.id;
  };

  /*
   * Through the function, because an ordinary UPDATE cannot do it: Postgres
   * requires the new row to satisfy the SELECT policy, and `deleted_at` is
   * exactly what that policy tests. Writing this helper as a direct UPDATE is
   * how the behaviour was found -- every trash test failed with "new row
   * violates row-level security policy" while `set title = ...` on the same
   * row succeeded.
   */
  const KIND_OF: Record<string, string> = {
    lessons: 'lesson',
    quizzes: 'quiz',
    syllabus_topics: 'topic',
    resources: 'resource',
  };

  const trash = async (table: string, id: string): Promise<void> => {
    const [row] = await db.asUser<{ trashed: boolean }>(
      USERS.teacherA,
      `select app_trash_item($1, $2) as trashed`,
      [KIND_OF[table], id],
    );
    expect(row!.trashed, `app_trash_item should have trashed the ${table} row`).toBe(true);
  };

  const ownerSees = async (table: string, id: string): Promise<number> => {
    const rows = await db.asUser<{ n: number }>(
      USERS.teacherA,
      `select count(*)::int as n from ${table} where id = $1`,
      [id],
    );
    return rows[0]!.n;
  };

  it('hides a trashed lesson from its OWNER, not just from everybody else', async () => {
    const id = await makeLesson('Doomed lesson');
    expect(await ownerSees('lessons', id)).toBe(1);

    await trash('lessons', id);
    expect(await ownerSees('lessons', id)).toBe(0);

    // Still there, which is the entire point of a trash.
    const [actual] = await db.asService<{ n: number }>(
      'select count(*)::int as n from lessons where id = $1',
      [id],
    );
    expect(actual!.n).toBe(1);
  });

  it('hides a trashed lesson from the SUPER ADMIN too', async () => {
    /*
     * 0028 lets the owner read any teacher's work. 0030 narrows that to live
     * rows: running the school is not a reason to look through somebody's bin.
     */
    const id = await makeLesson('Private to the bin');
    await trash('lessons', id);

    const rows = await db.asUser<{ n: number }>(
      USERS.admin,
      'select count(*)::int as n from lessons where id = $1',
      [id],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('refuses a direct UPDATE of deleted_at, which is why the function exists', async () => {
    /*
     * The PostgreSQL behaviour this feature nearly shipped past: an UPDATE
     * requires the NEW row to satisfy the SELECT policy, and `deleted_at` is
     * what that policy tests. So a teacher cannot hand-trash a row through
     * PostgREST with the anon key either -- the only way in is the audited
     * function.
     */
    const id = await makeLesson('Cannot be hand-trashed');
    await expect(
      db.asUser(USERS.teacherA, `update lessons set deleted_at = now() where id = $1`, [id]),
    ).rejects.toThrow(/row-level security/);
    expect(await ownerSees('lessons', id)).toBe(1);
  });

  it('refuses to EDIT a trashed row, so an invisible row cannot be changed', async () => {
    /*
     * The UPDATE policy's USING clause requires `deleted_at is null`. A row
     * nobody can see must not be quietly editable through a direct PostgREST
     * call -- and the browser holds the anon key, which 0009's header is
     * explicit is a real surface rather than a theoretical one.
     */
    const id = await makeLesson('In the bin');
    await trash('lessons', id);

    await db.asUser(USERS.teacherA, `update lessons set title = 'Edited' where id = $1`, [id]);

    const [after] = await db.asService<{ title: string }>(
      'select title from lessons where id = $1',
      [id],
    );
    expect(after!.title).toBe('In the bin');
  });

  it('frees the period slot, so a replacement lesson can be written', async () => {
    /*
     * A showstopper this feature would have shipped with. `lessons_period_unique`
     * kept the slot while the row sat in the trash, so a teacher deleted
     * Monday's lesson, wrote a replacement for the same period, and was told
     * "That already exists" about a lesson they could no longer see.
     */
    const periodKey = 'slot:11111111-1111-4111-8111-111111111111:2026-12-07';
    const [first] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body, period_key, period_date)
       values ($1, $2, $3, 'First', $4::jsonb, $5, '2026-12-07') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths, BODY, periodKey],
    );
    await trash('lessons', first!.id);

    await expect(
      db.asService(
        `insert into lessons (workspace_id, owner_id, subject_id, title, body, period_key, period_date)
         values ($1, $2, $3, 'Replacement', $4::jsonb, $5, '2026-12-07')`,
        [ws.id, USERS.teacherA, ws.subjects.maths, BODY, periodKey],
      ),
    ).resolves.not.toThrow();
  });

  it('frees a topic identity, so re-importing a syllabus can recreate it', async () => {
    // The same shape on syllabus_topics_identity_idx, where the consequence was
    // worse: the importer reports the row as a duplicate and silently skips it.
    const [first] = await db.asService<{ id: string }>(
      `insert into syllabus_topics (workspace_id, owner_id, subject_id, unit, title)
       values ($1, $2, $3, 'Unit 1', 'Photosynthesis') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths],
    );
    await trash('syllabus_topics', first!.id);

    await expect(
      db.asService(
        `insert into syllabus_topics (workspace_id, owner_id, subject_id, unit, title)
         values ($1, $2, $3, 'Unit 1', 'Photosynthesis')`,
        [ws.id, USERS.teacherA, ws.subjects.maths],
      ),
    ).resolves.not.toThrow();
  });

  it('stops a trashed lesson reaching a colleague through the shared-library path', async () => {
    /*
     * The other showstopper, and the one that could have put a deleted lesson
     * on a projector. Hard deleting cascaded resources -> resource_shares and
     * revoked access; a soft delete fires NEITHER cascade. And the sharing path
     * does not go through the policies at all -- `app_shared_lesson` is
     * `security definer` and reads past RLS by design.
     */
    const lessonId = await makeLesson('Shared then binned');
    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Shared then binned', $3) returning id`,
      [ws.id, USERS.teacherA, lessonId],
    );
    await db.asService(
      `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    const before = await db.asUser(USERS.teacherB, 'select * from app_shared_lesson($1)', [
      lessonId,
    ]);
    expect(before.length, 'the share must work first or this proves nothing').toBe(1);

    await trash('lessons', lessonId);

    const after = await db.asUser(USERS.teacherB, 'select * from app_shared_lesson($1)', [
      lessonId,
    ]);
    expect(after.length).toBe(0);
  });

  it('stops a trashed LIBRARY ENTRY sharing a lesson that is still live', async () => {
    // Trashing the library entry is how a teacher un-shares. The lesson stays;
    // the colleague's access must not.
    const lessonId = await makeLesson('Still mine');
    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Still mine', $3) returning id`,
      [ws.id, USERS.teacherA, lessonId],
    );
    await db.asService(
      `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    await trash('resources', resource!.id);

    const after = await db.asUser(USERS.teacherB, 'select * from app_shared_lesson($1)', [
      lessonId,
    ]);
    expect(after.length).toBe(0);
    expect(await ownerSees('lessons', lessonId)).toBe(1);
  });

  it('takes the library entry with the lesson, and brings it back on restore', async () => {
    /*
     * Found by an adversarial review. A hard delete used to cascade
     * `resources` -> `resource_shares` and revoke a colleague's access; a soft
     * delete fires neither, so the entry stayed LISTED in the owner's library
     * and in every colleague's while opening it returned 404 -- and the delete
     * dialog's promise that the library entry goes with the lesson was false.
     *
     * This is the only soft delete that cascades, and deliberately so: a
     * lesson's class log stays, because it records a class that really
     * happened, but a library entry exists only to point at the lesson and
     * cannot outlive it.
     */
    const lessonId = await makeLesson('Published then binned');
    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Published then binned', $3) returning id`,
      [ws.id, USERS.teacherA, lessonId],
    );

    await trash('lessons', lessonId);

    // The entry went with it, without being asked for separately.
    expect(await ownerSees('resources', resource!.id)).toBe(0);

    const [outcome] = await db.asUser<{ result: string }>(
      USERS.teacherA,
      `select app_restore_item('lesson', $1) as result`,
      [lessonId],
    );
    expect(outcome!.result).toBe('restored');

    // ...and came back with it, or trashing would be a one-way un-share.
    expect(await ownerSees('resources', resource!.id)).toBe(1);
  });

  it('tells a teacher when the period was reused, instead of "That already exists."', async () => {
    /*
     * The commonest recovery the design describes, and it failed with a
     * sentence about a lesson the teacher could not see. Trashing frees the
     * period slot on purpose so a replacement can be written; restoring then
     * collides with that replacement, Postgres raises 23505 and PostgREST
     * turns it into a 409. The function now names the case so the route can
     * explain it.
     */
    const periodKey = 'slot:22222222-2222-4222-8222-222222222222:2026-12-08';
    const [first] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body, period_key, period_date)
       values ($1, $2, $3, 'Original', $4::jsonb, $5, '2026-12-08') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths, BODY, periodKey],
    );
    await trash('lessons', first!.id);

    await db.asService(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body, period_key, period_date)
       values ($1, $2, $3, 'Replacement', $4::jsonb, $5, '2026-12-08')`,
      [ws.id, USERS.teacherA, ws.subjects.maths, BODY, periodKey],
    );

    const [outcome] = await db.asUser<{ result: string }>(
      USERS.teacherA,
      `select app_restore_item('lesson', $1) as result`,
      [first!.id],
    );
    expect(outcome!.result).toBe('slot_taken');

    // And the original is still in the trash, not half-restored.
    const [still] = await db.asService<{ deleted_at: string | null }>(
      'select deleted_at from lessons where id = $1',
      [first!.id],
    );
    expect(still!.deleted_at).not.toBeNull();
  });

  it('shows a teacher their own trash, and nobody else theirs', async () => {
    const id = await makeLesson('Mine alone');
    await trash('lessons', id);

    const mine = await db.asUser<{ id: string }>(USERS.teacherA, 'select * from app_trash_list()');
    expect(mine.some((r) => r.id === id)).toBe(true);

    const theirs = await db.asUser<{ id: string }>(
      USERS.teacherB,
      'select * from app_trash_list()',
    );
    expect(theirs.some((r) => r.id === id)).toBe(false);
  });

  it('restores a row, keeps its status, and refuses a colleague', async () => {
    const [row] = await db.asService<{ id: string }>(
      `insert into lessons (workspace_id, owner_id, subject_id, title, body, status, deleted_at)
       values ($1, $2, $3, 'Back from the bin', $4::jsonb, 'archived', now()) returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths, BODY],
    );

    const refused = await db.asUser<{ restored: string }>(
      USERS.teacherB,
      `select app_restore_item('lesson', $1) as restored`,
      [row!.id],
    );
    expect(refused[0]!.restored).toBe('not_found');

    const ok = await db.asUser<{ restored: string }>(
      USERS.teacherA,
      `select app_restore_item('lesson', $1) as restored`,
      [row!.id],
    );
    expect(ok[0]!.restored).toBe('restored');
    expect(await ownerSees('lessons', row!.id)).toBe(1);

    /*
     * And it comes back ARCHIVED, not as a draft. Archive and trash are
     * different states -- "taught, no longer current" versus "thrown away" --
     * and restoring must not quietly promote a retired lesson back into use.
     */
    const [after] = await db.asService<{ status: string }>(
      'select status from lessons where id = $1',
      [row!.id],
    );
    expect(after!.status).toBe('archived');
  });

  it('empties early AND the row leaves the list at once', async () => {
    /*
     * The lie an adversarial review caught: `app_empty_trash` back-dates
     * `deleted_at`, and the list returned everything non-null -- so the screen
     * said "Trash emptied, 7 items removed" and then listed the same seven,
     * each with a working Restore button. Three separate pieces of copy
     * asserted the opposite of what the SQL did.
     */
    const id = await makeLesson('Gone at once');
    await trash('lessons', id);

    const before = await db.asUser<{ id: string }>(USERS.teacherA, 'select * from app_trash_list()');
    expect(before.some((r) => r.id === id)).toBe(true);

    await db.asUser(USERS.teacherA, `select app_empty_trash('lesson', $1)`, [id]);

    const after = await db.asUser<{ id: string }>(USERS.teacherA, 'select * from app_trash_list()');
    expect(after.some((r) => r.id === id), 'an emptied row must leave the list').toBe(false);
  });

  it('forces a purge past the grace period, so a phantom file cannot stick forever', async () => {
    /*
     * Supabase does not name back an object that is already absent, so an
     * attachment row whose upload never finished -- routine on a weak phone
     * connection -- could never be confirmed, and its lesson would wait in the
     * purge queue for ever while the teacher watched it sit in their trash.
     */
    const id = await makeLesson('Stuck on a phantom file');
    await trash('lessons', id);

    await db.asService(`update lessons set deleted_at = now() - interval '8 days' where id = $1`, [id]);
    const normal = await db.asService<{ id: string; force: boolean }>(
      'select id, force from app_trash_due(100)',
    );
    expect(normal.find((r) => r.id === id)?.force, 'not yet past the grace period').toBe(false);

    await db.asService(`update lessons set deleted_at = now() - interval '15 days' where id = $1`, [id]);
    const forced = await db.asService<{ id: string; force: boolean }>(
      'select id, force from app_trash_due(100)',
    );
    expect(forced.find((r) => r.id === id)?.force).toBe(true);
  });

  it('empties early by back-dating, so one code path still owns destruction', async () => {
    /*
     * `app_empty_trash` must NOT delete: it cannot remove the storage objects,
     * and a second destruction path is how files leak into a 1 GB bucket. It
     * back-dates instead, and the ordinary purge collects them.
     */
    const id = await makeLesson('Empty me');
    await trash('lessons', id);

    const emptied = await db.asUser<{ n: number }>(
      USERS.teacherA,
      `select app_empty_trash('lesson', $1) as n`,
      [id],
    );
    expect(emptied[0]!.n).toBe(1);

    const due = await db.asService<{ id: string }>(`select id from app_trash_due(100)`);
    expect(due.some((r) => r.id === id)).toBe(true);
  });

  it('purges only what is really trashed, never a live row passed by id', async () => {
    /*
     * `app_purge_trash` is a hard delete behind a definer function and the ids
     * arrive over the wire. It re-checks `deleted_at is not null` rather than
     * trusting the caller, so a live lesson cannot be destroyed by passing its
     * id to the purge.
     */
    const id = await makeLesson('Very much alive');
    const purged = await db.asService<{ n: number }>(
      `select app_purge_trash('lesson', array[$1]::uuid[]) as n`,
      [id],
    );
    expect(purged[0]!.n).toBe(0);
    expect(await ownerSees('lessons', id)).toBe(1);
  });

  it('refuses to trash a quiz that has recorded results, through the FUNCTION', async () => {
    /*
     * The route refuses this, and an earlier version of the migration cited
     * that route as the reason the cascade is safe. It was not: this function
     * is granted to `authenticated`, and the browser holds the anon key and
     * the teacher's JWT, so `rpc/app_trash_item` reaches it with no route in
     * the way. Thirty days later `quiz_results`'s ON DELETE CASCADE would have
     * destroyed the school's record of a sitting that really happened.
     *
     * This test is the route-independent one. Deleting the `exists` guard in
     * app_trash_item makes it fail.
     */
    const [quiz] = await db.asService<{ id: string }>(
      `insert into quizzes (workspace_id, owner_id, subject_id, title, body)
       values ($1, $2, $3, 'Has results', $4::jsonb) returning id`,
      [
        ws.id,
        USERS.teacherA,
        ws.subjects.maths,
        JSON.stringify({ version: 1, language: 'en', instructions: { en: '', te: '' }, questions: [] }),
      ],
    );
    await db.asService(
      `insert into quiz_results (workspace_id, owner_id, quiz_id, class_id, taken_on, present_count)
       values ($1, $2, $3, $4, current_date, 20)`,
      [ws.id, USERS.teacherA, quiz!.id, ws.teacherAClassId],
    );

    const [attempt] = await db.asUser<{ trashed: boolean }>(
      USERS.teacherA,
      `select app_trash_item('quiz', $1) as trashed`,
      [quiz!.id],
    );
    expect(attempt!.trashed).toBe(false);

    const [after] = await db.asService<{ deleted_at: string | null }>(
      'select deleted_at from quizzes where id = $1',
      [quiz!.id],
    );
    expect(after!.deleted_at, 'the quiz must still be live').toBeNull();
  });

  it('hides a trashed QUIZ, which no test covered until a review said so', async () => {
    /*
     * The suite trashed lessons, topics and resources and never a quiz, so
     * deleting `and deleted_at is null` from the quizzes arm of the policy
     * loop broke nothing. Named as a surviving mutation by an adversarial
     * review; this is the test that kills it.
     */
    const [quiz] = await db.asService<{ id: string }>(
      `insert into quizzes (workspace_id, owner_id, subject_id, title, body)
       values ($1, $2, $3, 'Binned quiz', $4::jsonb) returning id`,
      [
        ws.id,
        USERS.teacherA,
        ws.subjects.maths,
        JSON.stringify({ version: 1, language: 'en', instructions: { en: '', te: '' }, questions: [] }),
      ],
    );
    await trash('quizzes', quiz!.id);
    expect(await ownerSees('quizzes', quiz!.id)).toBe(0);
  });

  it('stops a trashed QUIZ reaching a colleague through the sharing function', async () => {
    // The same mutation, on the other definer function: `app_shared_quiz` had
    // three tests, all of them older than the trash and none of them trashing.
    const [quiz] = await db.asService<{ id: string }>(
      `insert into quizzes (workspace_id, owner_id, subject_id, title, body, status)
       values ($1, $2, $3, 'Shared quiz', $4::jsonb, 'approved') returning id`,
      [
        ws.id,
        USERS.teacherA,
        ws.subjects.maths,
        JSON.stringify({ version: 1, language: 'en', instructions: { en: '', te: '' }, questions: [] }),
      ],
    );
    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, quiz_id)
       values ($1, $2, 'quiz', 'Shared quiz', $3) returning id`,
      [ws.id, USERS.teacherA, quiz!.id],
    );
    await db.asService(
      `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    const before = await db.asUser(USERS.teacherB, 'select * from app_shared_quiz($1)', [quiz!.id]);
    expect(before.length, 'the share must work first or this proves nothing').toBe(1);

    await trash('quizzes', quiz!.id);

    const after = await db.asUser(USERS.teacherB, 'select * from app_shared_quiz($1)', [quiz!.id]);
    expect(after.length).toBe(0);
  });

  it('takes a trashed library entry out of a COLLEAGUE list, not just out of the share function', async () => {
    /*
     * Another named surviving mutation: the existing test asserted through
     * `app_shared_lesson` and never selected from `resources` as the
     * colleague, so deleting the predicate from `resources_select_shared`
     * broke nothing.
     */
    const lessonId = await makeLesson('Library listing');
    const [resource] = await db.asService<{ id: string }>(
      `insert into resources (workspace_id, owner_id, kind, title, lesson_id)
       values ($1, $2, 'lesson', 'Library listing', $3) returning id`,
      [ws.id, USERS.teacherA, lessonId],
    );
    await db.asService(
      `insert into resource_shares (workspace_id, resource_id, shared_by) values ($1, $2, $3)`,
      [ws.id, resource!.id, USERS.teacherA],
    );

    const before = await db.asUser<{ n: number }>(
      USERS.teacherB,
      'select count(*)::int as n from resources where id = $1',
      [resource!.id],
    );
    expect(before[0]!.n).toBe(1);

    await trash('resources', resource!.id);

    const after = await db.asUser<{ n: number }>(
      USERS.teacherB,
      'select count(*)::int as n from resources where id = $1',
      [resource!.id],
    );
    expect(after[0]!.n).toBe(0);
  });

  it('hides a trashed TOPIC from the Super Admin, not only a trashed lesson', async () => {
    // The super-admin test covered lessons only, so the topic policy's
    // predicate was another mutation nothing detected.
    const [topic] = await db.asService<{ id: string }>(
      `insert into syllabus_topics (workspace_id, owner_id, subject_id, unit, title)
       values ($1, $2, $3, 'Unit 9', 'Hidden from the head') returning id`,
      [ws.id, USERS.teacherA, ws.subjects.maths],
    );
    await trash('syllabus_topics', topic!.id);

    const rows = await db.asUser<{ n: number }>(
      USERS.admin,
      'select count(*)::int as n from syllabus_topics where id = $1',
      [topic!.id],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('purges for real, and takes exactly what it should', async () => {
    /*
     * `app_purge_trash` had one test, which passed a LIVE id and asserted
     * zero -- so nothing in the repo demonstrated that the purge deletes
     * anything at all, or what its cascades take.
     */
    const lessonId = await makeLesson('Due for purging');
    await trash('lessons', lessonId);
    await db.asService(`update lessons set deleted_at = now() - interval '31 days' where id = $1`, [
      lessonId,
    ]);

    const due = await db.asService<{ id: string }>('select id from app_trash_due(100)');
    expect(due.some((r) => r.id === lessonId)).toBe(true);

    const [purged] = await db.asService<{ n: number }>(
      `select app_purge_trash('lesson', array[$1]::uuid[]) as n`,
      [lessonId],
    );
    expect(purged!.n).toBe(1);

    const [gone] = await db.asService<{ n: number }>(
      'select count(*)::int as n from lessons where id = $1',
      [lessonId],
    );
    expect(gone!.n).toBe(0);
  });

  it('keeps the trash functions away from anonymous and ordinary callers', async () => {
    await expect(db.asAnon('select * from app_trash_list()')).rejects.toSatisfy(isPermissionDenied);
    // Service role only: one asks what is due across the whole school, the
    // other destroys rows.
    await expect(db.asUser(USERS.teacherA, 'select * from app_trash_due(10)')).rejects.toSatisfy(
      isPermissionDenied,
    );
    await expect(
      db.asUser(USERS.teacherA, `select app_purge_trash('lesson', '{}'::uuid[])`),
    ).rejects.toSatisfy(isPermissionDenied);
  });
});

describe('task reminders (0036)', () => {
  /*
   * `app_claim_task_reminder` is this feature's whole correctness argument,
   * the same way `app_claim_reminder` (0005) is the morning reminder's: the
   * 15-minute cron can overlap or retry, and exactly one caller must win so a
   * teacher is not pushed the same reminder twice.
   */
  // `extra`'s values are interpolated into the statement as SQL EXPRESSIONS,
  // not bound parameters -- the one place in this file that pattern is needed,
  // because a due time has to be computed by Postgres itself (`now() -
  // interval ...`) to survive clock drift between this test and the database.
  // Every value passed here is a hard-coded literal in this file, never
  // caller input, which is what makes that safe.
  const makeTask = async (title: string, extra: Record<string, string> = {}): Promise<string> => {
    const columns = ['workspace_id', 'owner_id', 'title', ...Object.keys(extra)];
    const values = ['$1', '$2', '$3', ...Object.values(extra)];
    const [row] = await db.asService<{ id: string }>(
      `insert into tasks (${columns.join(', ')}) values (${values.join(', ')}) returning id`,
      [ws.id, USERS.teacherA, title],
    );
    return row!.id;
  };

  it('claims a due reminder exactly once, however many cron ticks overlap', async () => {
    const id = await makeTask('Call a parent', { remind_at: "now() - interval '5 minutes'" });
    const [first] = await db.asService<{ claimed: boolean }>(
      'select app_claim_task_reminder($1) as claimed', [id],
    );
    expect(first!.claimed).toBe(true);

    const [second] = await db.asService<{ claimed: boolean }>(
      'select app_claim_task_reminder($1) as claimed', [id],
    );
    expect(second!.claimed).toBe(false);

    const [row] = await db.asService<{ reminder_sent_at: string | null }>(
      'select reminder_sent_at from tasks where id = $1',
      [id],
    );
    expect(row!.reminder_sent_at).not.toBeNull();
  });

  it('does not claim a reminder that is not yet due', async () => {
    const id = await makeTask('Future reminder', { remind_at: "now() + interval '1 hour'" });
    const [row] = await db.asService<{ claimed: boolean }>(
      'select app_claim_task_reminder($1) as claimed', [id],
    );
    expect(row!.claimed).toBe(false);
  });

  it('does not claim a reminder on a task that is already completed', async () => {
    const id = await makeTask('Completed with a stale reminder', {
      remind_at: "now() - interval '5 minutes'",
      completed: 'true',
      completed_at: 'now()',
    });
    const [row] = await db.asService<{ claimed: boolean }>(
      'select app_claim_task_reminder($1) as claimed', [id],
    );
    expect(row!.claimed).toBe(false);
  });

  it('does not claim a reminder that was already sent', async () => {
    const id = await makeTask('Already notified', {
      remind_at: "now() - interval '1 day'",
      reminder_sent_at: 'now()',
    });
    const [row] = await db.asService<{ claimed: boolean }>(
      'select app_claim_task_reminder($1) as claimed', [id],
    );
    expect(row!.claimed).toBe(false);
  });

  it('keeps the claim function away from anonymous and ordinary callers', async () => {
    const id = await makeTask('Not yours to claim', { remind_at: "now() - interval '5 minutes'" });
    await expect(db.asAnon('select app_claim_task_reminder($1)', [id])).rejects.toSatisfy(
      isPermissionDenied,
    );
    // An ordinary teacher reaching this directly would let them force their own
    // reminder to fire (or silence someone else's, across every workspace --
    // the function takes no workspace filter because the service role is
    // trusted to have already scoped the id). Service role only.
    await expect(
      db.asUser(USERS.teacherA, 'select app_claim_task_reminder($1)', [id]),
    ).rejects.toSatisfy(isPermissionDenied);
  });
});
