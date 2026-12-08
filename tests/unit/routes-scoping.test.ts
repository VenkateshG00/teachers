/**
 * The first tests of a route HANDLER in this codebase.
 *
 * docs/STATUS.md calls this the largest gap in the suite, and the reason is in
 * the bug history rather than in the architecture. The access model is tested
 * against real RLS, and the guards are tested as functions — but the layer that
 * chooses WHICH QUERY to send has only ever been reviewed. Every one of these
 * shipped:
 *
 *   - `GET /api/slots`, `GET /api/classes` and `loadTeachingDays` returned every
 *     teacher's rows, because `classes_select_admin` (0019) widened the policy
 *     and the queries above it still assumed the old one. Five HIGH findings.
 *   - `POST /api/exceptions` wrote `owner_id` = the caller instead of the named
 *     teacher, so the row it created was invisible to her.
 *   - `GET /api/topics`, `/api/quiz-results` and `/api/class-logs` had NO owner
 *     filter at all and relied entirely on RLS — which stopped being enough the
 *     moment 0028 let a Super Admin read every teacher's work.
 *
 * Not one of those is visible in the response body of a passing request, and
 * not one of them is a database defect. They are all the same mistake: the
 * wrong query. So these tests assert the query — the filters, the table, the
 * ceiling on `limit`, and for a write the `owner_id` and `workspace_id` that
 * actually go into the row.
 */

import { describe, expect, it } from 'vitest';
import { callRoute, filterValue, filterValues, IDS } from '../support/route-harness.js';
import { aiKeyAad, decryptSecret, encryptSecret } from '../../worker/crypto.js';
import { LIMITS } from '../../shared/constants.js';
import { ROLES } from '../../shared/constants.js';
import type { Capture } from '../support/route-harness.js';
import type { Role } from '../../shared/constants.js';

/** The four list routes that read teacher content through `scopeToOwner`. */
const OWNED_READS: readonly { path: string; table: string }[] = [
  { path: '/api/lessons', table: 'lessons' },
  { path: '/api/topics', table: 'syllabus_topics' },
  { path: '/api/quiz-results', table: 'quiz_results' },
  { path: '/api/class-logs', table: 'class_logs' },
];

describe('scopeToOwner at the route — the owner filter is in the query', () => {
  for (const { path, table } of OWNED_READS) {
    /*
     * Parameterised over EVERY role on purpose. The 0028 regression was not
     * "the filter is missing"; it was "the filter is missing for the one role
     * whose policy changed". A test written for a teacher only would have
     * passed throughout.
     */
    for (const role of ROLES as readonly Role[]) {
      it(`GET ${path} filters by owner_id for a ${role}`, async () => {
        const result = await callRoute({ path, role });

        expect(result.status).toBe(200);
        const call = result.one(table);
        expect(filterValue(call, 'owner_id')).toBe(`eq.${IDS.caller}`);
        // The workspace is pinned too, and from the session rather than the query.
        expect(filterValue(call, 'workspace_id')).toBe(`eq.${IDS.workspace}`);
      });
    }

    it(`GET ${path}?scope=mine still filters by owner_id`, async () => {
      // `mine` is the schema default, so this asserts the explicit form takes
      // the same path rather than falling through to a bare RLS read.
      const result = await callRoute({ path: `${path}?scope=mine`, role: 'super_admin' });
      expect(filterValue(result.one(table), 'owner_id')).toBe(`eq.${IDS.caller}`);
    });

    it(`GET ${path}?scope=all omits owner_id for the school owner`, async () => {
      // What 0028 and `*_select_super_admin` exist for: the owner's term report
      // reads the whole school.
      const result = await callRoute({ path: `${path}?scope=all`, role: 'super_admin' });

      expect(result.status).toBe(200);
      const call = result.one(table);
      expect(filterValues(call, 'owner_id')).toEqual([]);
      // Unfiltered by owner, never unfiltered by workspace.
      expect(filterValue(call, 'workspace_id')).toBe(`eq.${IDS.workspace}`);
    });

    for (const role of ['admin', 'teacher'] as const) {
      it(`GET ${path}?scope=all is REFUSED for a ${role}`, async () => {
        /*
         * Refused, not silently narrowed. An administrator who asks for the
         * school must be told they may not have it — handing them their own
         * rows would leave them believing that is the school, which is worse
         * than an error. And no query may be sent at all: an unfiltered read
         * that RLS happens to narrow is the exact arrangement 0028 broke.
         */
        const result = await callRoute({ path: `${path}?scope=all`, role });

        expect(result.status).toBe(403);
        expect((result.json as { error?: { code?: string } }).error?.code).toBe('forbidden');
        expect(result.calls).toHaveLength(0);
      });
    }

    it(`GET ${path}?scope=shared keeps the owner filter`, async () => {
      // `shared` is in the schema's enum but `scopeToOwner` only special-cases
      // `all`, so it must fall through to the owner filter rather than to
      // nothing. If a future change gives `shared` its own branch, this fails
      // and whoever writes it has to decide deliberately.
      const result = await callRoute({ path: `${path}?scope=shared`, role: 'super_admin' });
      expect(filterValue(result.one(table), 'owner_id')).toBe(`eq.${IDS.caller}`);
    });
  }
});

describe('the pagination ceiling reaches the query', () => {
  const ceilings: readonly { path: string; table: string }[] = [
    ...OWNED_READS,
    { path: '/api/classes', table: 'classes' },
  ];

  for (const { path, table } of ceilings) {
    it(`GET ${path} sends the default limit`, async () => {
      const result = await callRoute({ path, role: 'teacher' });
      expect(Number(result.one(table).limit)).toBe(50);
    });

    it(`GET ${path} never sends a limit above LIMITS.pageSize`, async () => {
      /*
       * The ceiling is in the Zod schema, but what matters is that it is the
       * number that reaches PostgREST. A route that read `limit` from the raw
       * search params instead of the parsed query would pass a schema test and
       * fail this one.
       */
      const result = await callRoute({ path: `${path}?limit=${LIMITS.pageSize + 1}`, role: 'teacher' });
      expect(result.status).toBe(400);
      expect(result.calls).toHaveLength(0);

      const allowed = await callRoute({ path: `${path}?limit=${LIMITS.pageSize}`, role: 'teacher' });
      expect(Number(allowed.one(table).limit)).toBe(LIMITS.pageSize);
      expect(Number(allowed.one(table).limit)).toBeLessThanOrEqual(LIMITS.pageSize);
    });

    it(`GET ${path} passes offset through`, async () => {
      const result = await callRoute({ path: `${path}?offset=40`, role: 'teacher' });
      expect(Number(result.one(table).offset)).toBe(40);
    });
  }
});

describe('GET /api/classes — teacherId resolves through resolveOwner', () => {
  it('absent teacherId means the caller', async () => {
    const result = await callRoute({ path: '/api/classes', role: 'teacher' });
    expect(filterValue(result.one('classes'), 'owner_id')).toBe(`eq.${IDS.caller}`);
  });

  it('an administrator may name a teacher', async () => {
    // The office looking at the week it entered for her.
    const result = await callRoute({
      path: `/api/classes?teacherId=${IDS.teacher}`,
      role: 'admin',
    });
    expect(filterValue(result.one('classes'), 'owner_id')).toBe(`eq.${IDS.teacher}`);
  });

  it('the owner may name a teacher', async () => {
    const result = await callRoute({
      path: `/api/classes?teacherId=${IDS.teacher}`,
      role: 'super_admin',
    });
    expect(filterValue(result.one('classes'), 'owner_id')).toBe(`eq.${IDS.teacher}`);
  });

  it('a teacher naming SOMEBODY ELSE is refused, and no query is sent', async () => {
    const result = await callRoute({
      path: `/api/classes?teacherId=${IDS.teacher}`,
      role: 'teacher',
    });
    expect(result.status).toBe(403);
    expect(result.calls).toHaveLength(0);
  });

  it('a teacher naming themselves is allowed', async () => {
    // The screen sends `teacherId` unconditionally rather than branching.
    const result = await callRoute({
      path: `/api/classes?teacherId=${IDS.caller}`,
      role: 'teacher',
    });
    expect(result.status).toBe(200);
    expect(filterValue(result.one('classes'), 'owner_id')).toBe(`eq.${IDS.caller}`);
  });

  it('there is exactly ONE owner_id filter, not a second that could displace it', async () => {
    /*
     * `buildUrl` APPENDS filters, and PostgREST ANDs them — so a duplicate
     * would not widen the read. But two owner filters means two code paths
     * both think they own the decision, which is how the 0019 regression was
     * missed. One filter, from one place.
     */
    const result = await callRoute({ path: '/api/classes', role: 'admin' });
    expect(filterValues(result.one('classes'), 'owner_id')).toHaveLength(1);
  });

  it('hides archived classes unless they are asked for', async () => {
    // Archiving was a one-way door until this condition existed: DELETE
    // archives rather than deletes, and an archived class that no list can
    // show can never be brought back.
    const hidden = await callRoute({ path: '/api/classes', role: 'teacher' });
    expect(filterValues(hidden.one('classes'), 'archived')).toEqual(['eq.false']);

    const asked = await callRoute({ path: '/api/classes?status=archived', role: 'teacher' });
    expect(filterValues(asked.one('classes'), 'archived')).toEqual([]);
  });
});

describe('POST /api/classes — the row is owned by the teacher, not the caller', () => {
  const newClass = {
    name: 'Class 7 B Science',
    grade: '7',
    section: 'B',
    subjectId: IDS.subject,
  };

  function insertedRow(call: Capture): Record<string, unknown> {
    const body = call.body;
    expect(Array.isArray(body)).toBe(false);
    return body as Record<string, unknown>;
  }

  it('owner_id is the named teacher when the office creates the class', async () => {
    /*
     * THE bug this file exists for, in its most expensive form. A class owned
     * by the office is invisible to the teacher — `classes_select_own` is
     * `owner_id = auth.uid()` — so her Planner shows a period whose class
     * cannot be resolved, her topic pickers are empty, and AI generation with
     * that classId 404s. It shipped once as `POST /api/exceptions`.
     */
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'admin',
      body: { ...newClass, teacherId: IDS.teacher },
      reply: () => ({ rows: [{ id: IDS.classRow }] }),
    });

    expect(result.status).toBe(201);
    const row = insertedRow(result.one('classes'));
    expect(row.owner_id).toBe(IDS.teacher);
    expect(row.owner_id).not.toBe(IDS.caller);
  });

  it('owner_id is the caller when no teacher is named', async () => {
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'teacher',
      body: newClass,
      reply: () => ({ rows: [{ id: IDS.classRow }] }),
    });
    expect(insertedRow(result.one('classes')).owner_id).toBe(IDS.caller);
  });

  it('a teacher naming a colleague is refused before anything is written', async () => {
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'teacher',
      body: { ...newClass, teacherId: IDS.teacher },
    });
    expect(result.status).toBe(403);
    expect(result.calls).toHaveLength(0);
  });

  it('workspace_id comes from the session', async () => {
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'teacher',
      body: newClass,
      reply: () => ({ rows: [{ id: IDS.classRow }] }),
    });
    expect(insertedRow(result.one('classes')).workspace_id).toBe(IDS.workspace);
  });

  it('workspace_id in the BODY is rejected outright, not ignored', async () => {
    /*
     * The mass-assignment guard (AGENTS.md rule 2). Every request schema is
     * `.strict()`, so an unexpected field is a 400 `validation_failed` rather
     * than a field that happens not to be read today — because "happens not to
     * be read" stops being true the first time someone spreads the parsed
     * input into the row.
     */
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'super_admin',
      body: { ...newClass, workspace_id: '99999999-9999-4999-8999-999999999999' },
      reply: () => ({ rows: [{ id: IDS.classRow }] }),
    });

    expect(result.status).toBe(400);
    expect(result.calls).toHaveLength(0);
  });

  it('owner_id in the BODY is rejected outright', async () => {
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'super_admin',
      body: { ...newClass, owner_id: IDS.teacher },
    });
    expect(result.status).toBe(400);
    expect(result.calls).toHaveLength(0);
  });

  it('the write goes out as the signed-in user, so RLS still applies', async () => {
    /*
     * `userClient` forwards the teacher's own JWT; `serviceClient` would send
     * the service-role key and bypass RLS entirely (AGENTS.md rule 6). The two
     * differ by one identifier at the call site, and only the outgoing header
     * can tell them apart.
     */
    const result = await callRoute({
      method: 'POST',
      path: '/api/classes',
      role: 'admin',
      body: { ...newClass, teacherId: IDS.teacher },
      reply: () => ({ rows: [{ id: IDS.classRow }] }),
    });

    const call = result.one('classes');
    expect(call.headers.authorization).toBe('Bearer header.payload.signature');
    expect(call.headers.apikey).toBe('anon-key');
    expect(call.headers.apikey).not.toBe('service-role-key');
  });
});

describe('the owner-scoped reads go to the table they claim to', () => {
  // Cheap, and it catches the other recurring defect: a screen that queried
  // `tasks.status` and `quiz_results.recorded_on`, neither of which exists.
  // The column names in `select` are asserted here as a contract against
  // supabase/migrations, which the RLS suite checks for real.
  it('each route selects from one table and names its columns', async () => {
    for (const { path, table } of OWNED_READS) {
      const result = await callRoute({ path, role: 'teacher' });
      const call = result.one(table);
      expect(call.method).toBe('GET');
      expect(call.select).toBeTruthy();
      expect(call.select).toContain('id');
      expect(call.order).toBeTruthy();
    }
  });
});

/*
 * `GET /api/review` — the seventh instance of this codebase's recurring defect,
 * found by audit and fixed in the same commit as this test.
 *
 * Its four reads were filtered by workspace alone, relying on RLS to return
 * only the caller's rows. Migration 0028 made that false: it gave the Super
 * Admin a SELECT policy on syllabus_topics, class_logs and quiz_results, so
 * the owner's own weekly Review began aggregating forty teachers' coverage,
 * averages and recurring mistakes and showing them as their own. Silently —
 * the numbers still look like numbers.
 *
 * 0028 shipped with a header enumerating six prior instances of exactly this
 * shape. It then added the seventh, because `/api/review` was not in the list
 * of routes anybody thought to check. This test is here so there is no eighth
 * in this handler: it asserts on EVERY outgoing query rather than on named
 * tables, so a read added to the handler later is covered the day it is
 * written.
 */
describe('GET /api/review is one teacher week, for every role', () => {
  for (const role of ROLES) {
    it(`owner-scopes every query it makes, as ${role}`, async () => {
      const result = await callRoute({
        path: '/api/review?from=2026-12-01&to=2026-12-07',
        role,
      });
      expect(result.status).toBe(200);

      const reads = result.calls.filter((c) => c.method === 'GET' && c.table !== '');
      expect(reads.length, 'the handler should still be making its reads').toBeGreaterThan(0);

      for (const read of reads) {
        expect(
          filterValues(read, 'owner_id'),
          `${read.table} is not scoped to the caller — it would return the whole school`,
        ).toEqual([`eq.${IDS.caller}`]);
        expect(filterValues(read, 'workspace_id')).toEqual([`eq.${IDS.workspace}`]);
      }
    });
  }
});


describe('weekly period batches', () => {
  const body = {
    weekdays: ['saturday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    startTime: '09:00', endTime: '09:45', activeFrom: '2026-12-07',
    classId: IDS.classRow, subjectId: IDS.subject,
  };

  it('sends one ordered insert for all six weekdays under the caller', async () => {
    const result = await callRoute({ path: '/api/slots/batch', method: 'POST', body });
    expect(result.status).toBe(201);
    expect(result.calls).toHaveLength(1);
    const insert = result.one('schedule_slots');
    expect(insert.method).toBe('POST');
    expect(insert.body).toEqual(
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((weekday) =>
        ({ weekday, owner_id: IDS.caller, workspace_id: IDS.workspace,
          class_id: body.classId, subject_id: body.subjectId, period_label: '', room: null,
          active_from: body.activeFrom, start_time: '09:00', end_time: '09:45' }),
      ),
    );
  });

  it.each([{ weekdays: ['monday', 'monday'] }, { owner_id: IDS.teacher }, { teacherId: IDS.teacher }])(
    'rejects invalid selection or ownership fields before writing',
    async (invalid) => {
      const result = await callRoute({ path: '/api/slots/batch', method: 'POST', body: { ...body, ...invalid } });
      expect(result.status).toBe(400);
      expect(result.calls).toHaveLength(0);
    },
  );

  it('identifies a conflicting weekday using the caller-scoped timetable', async () => {
    const result = await callRoute({
      path: '/api/slots/batch', method: 'POST', body,
      reply: (call) => call.method === 'POST'
        ? { status: 409, rows: { message: 'database detail' } }
        : { rows: [{ weekday: 'wednesday', start_time: '09:15:00', end_time: '10:00:00',
          class_id: IDS.classRow, active_until: null }] },
    });
    expect(result.status).toBe(409);
    const resultBody = result.json as { error: { fields: { weekdays: string } } };
    expect(resultBody.error.fields.weekdays).toContain('Wednesday 9:15 am–10:00 am');
    const read = result.calls[1]!;
    expect(filterValue(read, 'owner_id')).toBe(`eq.${IDS.caller}`);
    expect(filterValue(read, 'weekday')).toBe('in.(monday,tuesday,wednesday,thursday,friday,saturday)');
  });
});


describe('personal NVIDIA key setup', () => {
  const key = 'synthetic:key-for-the=test-2026';
  const secret = 'synthetic-secret-for-the-test-2026';
  const endpoint = 'https://inference.example.test/v1/chat/completions';
  const model = 'approved-model';
  const updatedAt = '2026-12-07T12:00:00+00:00';
  const env = { ENVIRONMENT: 'production', AI_ENABLED: 'true', AI_KEY_SECRET: secret };

  it('saves a pending key without sending it to any NVIDIA endpoint', async () => {
    const saved = await callRoute({
      method: 'POST',
      path: '/api/me/ai-key',
      env: { ...env, NVIDIA_PRODUCTION_CHAT_URL: endpoint, NVIDIA_PRODUCTION_MODEL: model },
      body: { provider: 'nvidia', apiKey: `“\u200B${key}”`, deferVerification: true },
      reply: () => ({ rows: [{ hint: '2026', updated_at: updatedAt, pending_verification: true }] }),
    });
    expect(saved.status).toBe(200);
    expect(saved.calls).toHaveLength(1);
    const row = saved.one('teacher_ai_keys').body as {
      provider: string; pending_verification: boolean; ciphertext: string; iv: string;
    };
    expect(row).toMatchObject({ provider: 'nvidia_production', pending_verification: true });
    expect(JSON.stringify(row)).not.toContain(key);
    expect(JSON.stringify(saved.json)).not.toContain(key);
    const aad = aiKeyAad(IDS.workspace, IDS.caller, 'nvidia_production', 'pending');
    await expect(decryptSecret(row.ciphertext, row.iv, secret, aad)).resolves.toBe(key);
    expect(saved.json).toMatchObject({ hint: '2026', pendingVerification: true });
  });

  it('checks the confirmed destination before reading a pending credential', async () => {
    const result = await callRoute({
      method: 'POST',
      path: '/api/me/ai-key/nvidia/verify',
      env: { ...env, NVIDIA_PRODUCTION_CHAT_URL: endpoint, NVIDIA_PRODUCTION_MODEL: model },
      body: { endpoint: 'https://different.example.test/v1/chat/completions', model },
    });
    expect(result.status).toBe(409);
    expect(result.calls).toHaveLength(0);
  });

  it('verifies with the approved endpoint and updates only the unchanged pending row', async () => {
    const pending = await encryptSecret(key, secret, aiKeyAad(IDS.workspace, IDS.caller, 'nvidia_production', 'pending'));
    const result = await callRoute({
      method: 'POST',
      path: '/api/me/ai-key/nvidia/verify',
      env: { ...env, NVIDIA_PRODUCTION_CHAT_URL: endpoint, NVIDIA_PRODUCTION_MODEL: model },
      body: { endpoint, model },
      reply: (call) => {
        if (call.rpc === 'app_rate_limit_hit') return { rows: true };
        if (call.method === 'GET') return { rows: [{ ...pending, updated_at: updatedAt }] };
        if (call.method === 'PATCH') return { rows: [{ updated_at: updatedAt }] };
        return { rows: { choices: [{ message: { content: 'OK' } }] } };
      },
    });
    expect(result.status).toBe(204);
    const providerCall = result.calls.find((call) => call.url.href === endpoint);
    expect(providerCall?.headers.authorization).toBe(`Bearer ${key}`);
    expect(providerCall?.body).toMatchObject({ model, messages: [{ role: 'user', content: 'Reply OK.' }] });
    const write = result.calls.find((call) => call.method === 'PATCH');
    if (!write) throw new Error('Expected verified key update');
    expect(filterValue(write, 'owner_id')).toBe(`eq.${IDS.caller}`);
    expect(filterValue(write, 'pending_verification')).toBe('eq.true');
    expect(filterValue(write, 'updated_at')).toBe(`eq.${updatedAt}`);
    const row = write.body as { pending_verification: boolean; ciphertext: string; iv: string };
    expect(row.pending_verification).toBe(false);
    const aad = aiKeyAad(IDS.workspace, IDS.caller, 'nvidia_production', JSON.stringify([endpoint, model]));
    await expect(decryptSecret(row.ciphertext, row.iv, secret, aad)).resolves.toBe(key);
  });
});

describe('PATCH /api/tasks/:id — the reminder business logic in the handler', () => {
  function patchedRow(call: Capture): Record<string, unknown> {
    const body = call.body;
    expect(Array.isArray(body)).toBe(false);
    return body as Record<string, unknown>;
  }

  it('a new remindAt resets reminder_sent_at, so an edited reminder can fire again', async () => {
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { remindAt: '2026-12-10T09:00:00.000Z' },
      reply: () => ({ rows: [{ id: IDS.task }] }),
    });
    expect(result.status).toBe(200);
    const row = patchedRow(result.one('tasks'));
    expect(row.remind_at).toBe('2026-12-10T09:00:00.000Z');
    expect(row.reminder_sent_at).toBeNull();
  });

  it('clearing a reminder also clears reminder_sent_at', async () => {
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { remindAt: null },
      reply: () => ({ rows: [{ id: IDS.task }] }),
    });
    const row = patchedRow(result.one('tasks'));
    expect(row.remind_at).toBeNull();
    expect(row.reminder_sent_at).toBeNull();
  });

  it('completing a task drops any pending reminder', async () => {
    /*
     * Without this, a reminder set before the task was completed sits
     * dormant and fires -- for a time that is by then stale -- the moment
     * the task is reopened. See worker/routes/work.ts.
     */
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { completed: true },
      reply: () => ({ rows: [{ id: IDS.task }] }),
    });
    const row = patchedRow(result.one('tasks'));
    expect(row.completed).toBe(true);
    expect(row.remind_at).toBeNull();
    expect(row.reminder_sent_at).toBeNull();
  });

  it('completing a task does not clobber a reminder also set in the same request', async () => {
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { completed: true, remindAt: '2026-12-10T09:00:00.000Z' },
      reply: () => ({ rows: [{ id: IDS.task }] }),
    });
    const row = patchedRow(result.one('tasks'));
    expect(row.remind_at).toBe('2026-12-10T09:00:00.000Z');
    expect(row.reminder_sent_at).toBeNull();
  });

  it('reopening a task touches neither reminder column', async () => {
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { completed: false },
      reply: () => ({ rows: [{ id: IDS.task }] }),
    });
    const row = patchedRow(result.one('tasks'));
    expect('remind_at' in row).toBe(false);
    expect('reminder_sent_at' in row).toBe(false);
  });

  it('reminderSentAt in the body is rejected outright, not ignored', async () => {
    /*
     * The mass-assignment guard (AGENTS.md rule 2): a teacher must not be able
     * to forge "this reminder was already sent" themselves. UpdateTaskSchema
     * has no such field, and it is `.strict()`.
     */
    const result = await callRoute({
      method: 'PATCH',
      path: `/api/tasks/${IDS.task}`,
      role: 'teacher',
      body: { reminderSentAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(result.status).toBe(400);
    expect(result.calls).toHaveLength(0);
  });
});
