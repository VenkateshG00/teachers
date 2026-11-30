/**
 * The HTTP plumbing in `worker/http.ts`.
 *
 * Everything an untrusted client sends passes through this file before any route
 * handler, any Supabase call and any row-level security policy is reached. Four
 * properties are protected here, and each of them has to hold for the layers
 * behind it to mean anything:
 *
 *  1. A path only reaches the handler it literally names. A router that matched
 *     loosely — a wrong segment count, a parameter swallowing a slash — would
 *     hand one resource's identifier to another resource's handler.
 *  2. A route parameter that the database will treat as a uuid is a uuid before
 *     the query is built. This is the cheapest place to stop identifier probing.
 *  3. A request body is bounded, well-formed JSON, validated against a
 *     `.strict()` schema — so an unknown key such as `ownerId` is an outright
 *     rejection rather than a field that happens to be ignored today.
 *  4. An error reply tells the client a stable code and a sentence written for a
 *     teacher, and never the `detail` we wrote for ourselves. The detail routinely
 *     carries a connection string, a Postgres message or a file path.
 *
 * These tests use real `Request`, `Response` and `URL` objects and the real
 * schemas from `shared/api.ts`, because the bugs worth catching here live in the
 * interaction between those and our code, not in our code alone.
 */

import { describe, it, expect } from 'vitest';
import {
  Router,
  requireUuid,
  readJson,
  parseOrThrow,
  parseQuery,
  json,
  noContent,
  errorResponse,
  withHeaders,
} from '../../worker/http.js';
import type { RouteParams } from '../../worker/http.js';
import { ApiError, ERROR_CODES, ERROR_MESSAGES } from '../../shared/errors.js';
import type { ErrorCode } from '../../shared/errors.js';
import {
  CreateSubjectSchema,
  UpdateSubjectSchema,
  CreateClassSchema,
  CreateTaskSchema,
  UpdateTaskSchema,
  CreateLessonSchema,
  UpdateLessonSchema,
  UpdateTopicProgressSchema,
} from '../../shared/api.js';
import { SECTION_KINDS } from '../../shared/lesson.js';
import { z } from 'zod';

/** A v4 uuid, which is what the database actually stores. */
const UUID = '7f1b8a54-9c2e-4a63-8f51-2b6d0c3e9a77';

/* ----------------------------------------------------------------- test helpers */

type Ctx = { readonly label: string };

/** Records which pattern ran and with which parameters. */
function spyHandler(name: string) {
  return async (_ctx: Ctx, params: RouteParams): Promise<Response> =>
    json({ ran: name, params });
}

function jsonRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request('https://app.test/api/x', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Captures the ApiError a call throws, so each assertion can be specific. */
async function caught(run: () => unknown): Promise<ApiError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw new Error(`expected an ApiError, got ${String(error)}`, { cause: error });
  }
  throw new Error('expected a throw, but the call returned');
}

/** A `CreateLessonSchema` body that passes, so a test can spoil exactly one thing. */
function validLessonPayload(): Record<string, unknown> {
  return {
    title: 'Photosynthesis',
    subjectId: UUID,
    body: {
      version: 1,
      language: 'en',
      sections: Object.fromEntries(
        SECTION_KINDS.map((kind) => [kind, { kind, body: { en: 'text', te: '' } }]),
      ),
    },
  };
}

/* ----------------------------------------------------------------------- router */

describe('Router.match', () => {
  const router = new Router<Ctx>()
    .get('/api/health', spyHandler('health'))
    .get('/api/lessons', spyHandler('lessons.list'))
    .post('/api/lessons', spyHandler('lessons.create'))
    .get('/api/lessons/:id', spyHandler('lessons.get'))
    .patch('/api/lessons/:id', spyHandler('lessons.patch'))
    .delete('/api/lessons/:id', spyHandler('lessons.delete'))
    .get('/api/lessons/:id/sections/:kind', spyHandler('lessons.section'));

  it('matches an exact path and reports the pattern, not the path', () => {
    const match = router.match('GET', '/api/health');
    expect(match?.pattern).toBe('/api/health');
    expect(match?.params).toEqual({});
  });

  it('extracts named parameters', () => {
    const match = router.match('GET', `/api/lessons/${UUID}`);
    expect(match?.pattern).toBe('/api/lessons/:id');
    expect(match?.params).toEqual({ id: UUID });
  });

  it('extracts several parameters in order', () => {
    const match = router.match('GET', `/api/lessons/${UUID}/sections/practice`);
    expect(match?.params).toEqual({ id: UUID, kind: 'practice' });
  });

  it('percent-decodes a parameter', () => {
    // A teacher-facing identifier can legitimately contain a space or a plus.
    const match = router.match('GET', '/api/lessons/term%20one%2Ba');
    expect(match?.params.id).toBe('term one+a');
  });

  it('does not let a parameter swallow a slash', () => {
    // `:id` is one segment. If it spanned several, `/api/lessons/x/sections/y`
    // would reach the single-lesson handler with id `x/sections/y`, and every
    // check written against a lesson id would be looking at the wrong string.
    expect(router.match('GET', '/api/lessons/a/b')).toBeNull();
  });

  it('rejects a path with too few or too many segments', () => {
    expect(router.match('GET', '/api/lessons/a/sections')).toBeNull();
    expect(router.match('GET', '/api')).toBeNull();
    expect(router.match('GET', `/api/lessons/${UUID}/sections/practice/extra`)).toBeNull();
  });

  it('treats a trailing slash as the same path', () => {
    // Empty segments are dropped, so `/api/health/` is `/api/health`. Worth
    // pinning: if the two diverged, a link with a stray slash would 404 and the
    // behaviour would depend on how the client happened to build the URL.
    expect(router.match('GET', '/api/health/')?.pattern).toBe('/api/health');
    expect(router.match('GET', '//api//health//')?.pattern).toBe('/api/health');
  });

  it('does not match a path prefix', () => {
    expect(router.match('GET', '/api/healthz')).toBeNull();
    expect(router.match('GET', '/api/health/deep')).toBeNull();
  });

  it('is case-sensitive on segments and on the method', () => {
    expect(router.match('GET', '/api/Health')).toBeNull();
    expect(router.match('get', '/api/health')).toBeNull();
  });

  it('does not fall through to another method handler', () => {
    // A DELETE answered by the PATCH handler would be a silent, unlogged
    // mutation of the wrong kind.
    expect(router.match('DELETE', '/api/lessons')).toBeNull();
    expect(router.match('POST', `/api/lessons/${UUID}`)).toBeNull();
  });

  it('dispatches each method of one path to its own handler', async () => {
    for (const [method, expected] of [
      ['GET', 'lessons.get'],
      ['PATCH', 'lessons.patch'],
      ['DELETE', 'lessons.delete'],
    ] as const) {
      const match = router.match(method, `/api/lessons/${UUID}`);
      const body = await (await match!.handler({ label: 't' }, match!.params)).json<{
        ran: string;
      }>();
      expect(body.ran).toBe(expected);
    }
  });

  it('returns null for an unknown path', () => {
    expect(router.match('GET', '/api/nothing-here')).toBeNull();
  });
});

describe('Router.allowedMethods', () => {
  const router = new Router<Ctx>()
    .get('/api/lessons/:id', spyHandler('get'))
    .patch('/api/lessons/:id', spyHandler('patch'))
    .delete('/api/lessons/:id', spyHandler('delete'))
    .get('/api/lessons', spyHandler('list'))
    .post('/api/lessons', spyHandler('create'));

  it('lists every method registered at the path', () => {
    // This set becomes the `allow` header. Getting it wrong tells a client a
    // method exists that does not, or hides one that does.
    expect(new Set(router.allowedMethods(`/api/lessons/${UUID}`))).toEqual(
      new Set(['GET', 'PATCH', 'DELETE']),
    );
    expect(new Set(router.allowedMethods('/api/lessons'))).toEqual(new Set(['GET', 'POST']));
  });

  it('is empty for a path no route could serve, so the answer is 404 not 405', () => {
    expect(router.allowedMethods('/api/nothing-here')).toEqual([]);
    expect(router.allowedMethods(`/api/lessons/${UUID}/extra`)).toEqual([]);
  });

  it('does not duplicate a method registered on two patterns of equal length', () => {
    const r = new Router<Ctx>()
      .get('/api/a/:id', spyHandler('one'))
      .get('/api/a/fixed', spyHandler('two'));
    expect(r.allowedMethods('/api/a/fixed')).toEqual(['GET']);
  });
});

/* ------------------------------------------------------------------ requireUuid */

describe('requireUuid', () => {
  /*
   * The first line of defence against identifier probing.
   *
   * Row-level security is what actually stops one teacher reading another's
   * rows, but it only applies to queries that are built at all. Rejecting a
   * malformed identifier here means a probe never becomes a database round trip,
   * never reaches a `.eq()` filter, and never reaches a Storage object path.
   */
  it('accepts a real uuid and returns it unchanged', () => {
    expect(requireUuid({ id: UUID }, 'id')).toBe(UUID);
  });

  it('accepts upper case, because Postgres does', () => {
    expect(requireUuid({ id: UUID.toUpperCase() }, 'id')).toBe(UUID.toUpperCase());
  });

  it('rejects a value that is not a uuid', async () => {
    const error = await caught(() => requireUuid({ id: '42' }, 'id'));
    expect(error.code).toBe('invalid_request');
    expect(error.status).toBe(400);
    // The field name is named so the UI can point at it; the value is not echoed.
    expect(error.fields).toEqual({ id: 'expected an identifier' });
  });

  it('rejects path traversal', async () => {
    // A traversal segment reaching a Storage object key or a file path would be
    // the difference between "not found" and reading something else entirely.
    for (const value of ['../../etc/passwd', '..', `${UUID}/../${UUID}`, `/${UUID}`]) {
      expect((await caught(() => requireUuid({ id: value }, 'id'))).code).toBe('invalid_request');
    }
  });

  it('rejects an empty or missing value rather than querying for it', async () => {
    // An empty id used to build a filter is an unfiltered query, which is the
    // worst possible failure mode here.
    expect((await caught(() => requireUuid({ id: '' }, 'id'))).code).toBe('invalid_request');
    expect((await caught(() => requireUuid({}, 'id'))).code).toBe('invalid_request');
  });

  it('rejects a uuid with anything appended, including injection punctuation', async () => {
    for (const value of [
      `${UUID} `,
      `${UUID}'`,
      `${UUID},${UUID}`,
      `${UUID}%00`,
      `${UUID}\n`,
      `x${UUID}`,
    ]) {
      expect((await caught(() => requireUuid({ id: value }, 'id'))).code).toBe('invalid_request');
    }
  });

  it('checks the named parameter, not whichever one happens to be valid', async () => {
    const error = await caught(() => requireUuid({ id: UUID, quizId: 'nope' }, 'quizId'));
    expect(error.fields).toEqual({ quizId: 'expected an identifier' });
  });
});

/* --------------------------------------------------------------------- readJson */

describe('readJson', () => {
  const Schema = z.object({ title: z.string().min(1) }).strict();

  it('returns parsed, validated data for a well-formed body', async () => {
    const data = await readJson(jsonRequest('{"title":"Fractions"}'), Schema);
    expect(data).toEqual({ title: 'Fractions' });
  });

  it('accepts a content-type with parameters', async () => {
    const request = jsonRequest('{"title":"ok"}', {
      'content-type': 'application/json; charset=utf-8',
    });
    expect(await readJson(request, Schema)).toEqual({ title: 'ok' });
  });

  it('rejects a wrong content-type with unsupported_media_type', async () => {
    // A form post is how CSRF is attempted: a cross-site form can send
    // `application/x-www-form-urlencoded` without a preflight, but it cannot
    // send `application/json`. Refusing on content-type is part of why this API
    // needs no CSRF token.
    for (const contentType of [
      'application/x-www-form-urlencoded',
      'text/plain',
      'multipart/form-data; boundary=x',
      '',
    ]) {
      const request = jsonRequest('{"title":"ok"}', { 'content-type': contentType });
      const error = await caught(() => readJson(request, Schema));
      expect(error.code).toBe('unsupported_media_type');
      expect(error.status).toBe(415);
    }
  });

  it('rejects an oversized body declared in content-length, before reading it', async () => {
    // The declared length is checked first so a large upload is refused without
    // buffering it into the isolate's memory.
    const request = jsonRequest('{"title":"small"}', { 'content-length': String(600 * 1024) });
    const error = await caught(() => readJson(request, Schema));
    expect(error.code).toBe('payload_too_large');
    expect(error.status).toBe(413);
  });

  it('rejects an oversized body even when content-length lies about it', async () => {
    // A client controls its own headers, so the declared size cannot be the only
    // check. The real length is measured after the read and before the parse.
    const body = JSON.stringify({ title: 'x'.repeat(600 * 1024) });
    const request = jsonRequest(body, { 'content-length': '20' });
    const error = await caught(() => readJson(request, Schema));
    expect(error.code).toBe('payload_too_large');
  });

  it('accepts a body just under the ceiling', async () => {
    const title = 'x'.repeat(512 * 1024 - 64);
    const data = await readJson(jsonRequest(JSON.stringify({ title })), Schema);
    expect(data.title).toHaveLength(title.length);
  });

  it('turns malformed JSON into invalid_request, not a server error', async () => {
    // A raw SyntaxError escaping here would be logged and answered as a 500:
    // the server reporting its own fault for a mistake the client made, and an
    // alert firing for every stray byte on a flaky mobile connection.
    for (const body of ['{', '', 'null-ish', '{"title":}', "{'title':'x'}"]) {
      const error = await caught(() => readJson(jsonRequest(body), Schema));
      expect(error.code).toBe('invalid_request');
      expect(error.status).toBe(400);
    }
  });

  it('does not put the offending body in the error', async () => {
    const error = await caught(() =>
      readJson(jsonRequest('{"token":"eyJhbGciOi-secret-token"'), Schema),
    );
    expect(JSON.stringify(error.toBody('req-1'))).not.toContain('secret-token');
  });

  it('rejects valid JSON that is not valid input', async () => {
    const error = await caught(() => readJson(jsonRequest('{"title":""}'), Schema));
    expect(error.code).toBe('validation_failed');
    expect(error.fields).toHaveProperty('title');
  });

  it('rejects valid JSON of the wrong shape, such as an array or a bare string', async () => {
    for (const body of ['[]', '"title"', '42', 'null']) {
      expect((await caught(() => readJson(jsonRequest(body), Schema))).code).toBe(
        'validation_failed',
      );
    }
  });
});

/* --------------------------------------------------- mass assignment (check 34) */

describe('write schemas reject ownership fields', () => {
  /*
   * The mass assignment guard.
   *
   * `workspace_id`, `owner_id`, `role` and `status` are derived from the verified
   * session, never from the body. `.strict()` is what makes that true in
   * practice: a client that adds `ownerId` to a create, or `role` to an update,
   * gets the whole request refused. Were these keys merely ignored, the guard
   * would hold only for as long as nobody spread the parsed object into an
   * insert — and the next person to write `{...input}` would hand a client the
   * ability to choose which workspace a row lands in, or what role it grants.
   *
   * The real schemas are used deliberately. A local `.strict()` schema would
   * prove that Zod works, not that LessonWell's write contracts are strict.
   */
  const smuggled = ['ownerId', 'owner_id', 'workspaceId', 'workspace_id', 'role', 'status'];

  const cases: ReadonlyArray<readonly [string, z.ZodType, Record<string, unknown>]> = [
    ['CreateSubjectSchema', CreateSubjectSchema, { name: 'Biology', code: 'bio' }],
    ['UpdateSubjectSchema', UpdateSubjectSchema, { name: 'Biology' }],
    ['CreateClassSchema', CreateClassSchema, { name: '7A', grade: '7', subjectId: UUID }],
    ['CreateTaskSchema', CreateTaskSchema, { title: 'Mark books' }],
    ['UpdateTaskSchema', UpdateTaskSchema, { completed: true }],
    ['CreateLessonSchema', CreateLessonSchema, validLessonPayload()],
    ['UpdateLessonSchema', UpdateLessonSchema, { title: 'New', expectedVersion: 3 }],
  ];

  for (const [name, schema, base] of cases) {
    it(`${name} accepts its own fields`, () => {
      // The baseline matters: without it, a rejection below would prove nothing.
      expect(() => parseOrThrow(schema, base)).not.toThrow();
    });

    for (const key of smuggled) {
      it(`${name} rejects a body carrying ${key}`, async () => {
        const error = await caught(() => parseOrThrow(schema, { ...base, [key]: 'x' }));
        expect(error.code).toBe('validation_failed');
        expect(error.status).toBe(400);
      });
    }
  }

  it('rejects a status field even where the schema has a status of its own', async () => {
    // `UpdateTopicProgressSchema.status` is teaching progress, not membership
    // status, and it is an enum. A membership value smuggled into it is refused
    // by the enum rather than written through.
    expect(() => parseOrThrow(UpdateTopicProgressSchema, { status: 'taught' })).not.toThrow();
    const error = await caught(() => parseOrThrow(UpdateTopicProgressSchema, { status: 'active' }));
    expect(error.code).toBe('validation_failed');
  });

  it('rejects ownership fields arriving through readJson, not only through the schema', async () => {
    const body = JSON.stringify({ name: 'Biology', code: 'bio', workspaceId: UUID });
    const error = await caught(() => readJson(jsonRequest(body), CreateSubjectSchema));
    expect(error.code).toBe('validation_failed');
  });

  it('rejects a prototype-pollution key as an unknown field', async () => {
    // `__proto__` and `constructor` are unknown keys like any other, so strict
    // parsing refuses them before the object is ever spread or merged.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const error = await caught(() =>
        parseOrThrow(CreateTaskSchema, JSON.parse(`{"title":"t","${key}":{"admin":true}}`)),
      );
      expect(error.code).toBe('validation_failed');
    }
  });
});

/* ----------------------------------------------------------------- parseOrThrow */

describe('parseOrThrow', () => {
  it('turns a Zod failure into validation_failed with per-field messages', async () => {
    const Schema = z
      .object({ title: z.string().min(3), count: z.number().int(), email: z.string().email() })
      .strict();
    const error = await caught(() => parseOrThrow(Schema, { title: 'a', count: 1.5, email: 'no' }));

    expect(error.code).toBe('validation_failed');
    expect(error.status).toBe(400);
    expect(Object.keys(error.fields ?? {}).sort()).toEqual(['count', 'email', 'title']);
    for (const message of Object.values(error.fields ?? {})) {
      expect(typeof message).toBe('string');
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it('never echoes the offending value', async () => {
    // A validation reply is rendered in the UI and written to logs. A rejected
    // value is frequently the thing that should not travel: a pasted token, a
    // pupil's name, a password typed into the wrong box.
    const Schema = z.object({ email: z.string().email(), pin: z.string().length(4) }).strict();
    const error = await caught(() =>
      parseOrThrow(Schema, { email: 'sensitive-pupil-address', pin: '1234-leaked-pin' }),
    );
    const serialised = JSON.stringify(error.toBody('req-7'));
    expect(serialised).not.toContain('sensitive-pupil-address');
    expect(serialised).not.toContain('leaked-pin');
  });

  it('names a nested field by its path', async () => {
    // The client renders these against form inputs, so `keys.p256dh` has to
    // arrive as a path rather than as an opaque whole-body complaint.
    const Schema = z.object({ keys: z.object({ p256dh: z.string().min(1) }) }).strict();
    const error = await caught(() => parseOrThrow(Schema, { keys: { p256dh: '' } }));
    expect(error.fields).toHaveProperty('keys.p256dh');
  });

  it('files a whole-object failure under a placeholder key rather than losing it', async () => {
    const Schema = z.object({ a: z.string() }).strict();
    const error = await caught(() => parseOrThrow(Schema, { a: 'x', unknown: 1 }));
    expect(Object.keys(error.fields ?? {})).toEqual(['_']);
  });

  it('caps the number of reported fields so a huge body cannot inflate the reply', async () => {
    const shape: Record<string, z.ZodType> = {};
    const value: Record<string, unknown> = {};
    for (let i = 0; i < 50; i += 1) {
      shape[`f${i}`] = z.string();
      value[`f${i}`] = i;
    }
    const error = await caught(() => parseOrThrow(z.object(shape).strict(), value));
    expect(Object.keys(error.fields ?? {}).length).toBeLessThanOrEqual(20);
  });

  it('returns the parsed value, with defaults applied', () => {
    const parsed = parseOrThrow(CreateSubjectSchema, { name: 'Biology', code: 'BIO' });
    // Defaults and transforms are the schema's job; the handler must receive the
    // coerced value, not the raw one.
    expect(parsed.code).toBe('bio');
    expect(parsed.visibility).toBe('private');
  });
});

/* ------------------------------------------------------------------- parseQuery */

describe('parseQuery', () => {
  const Schema = z
    .object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), limit: z.coerce.number().max(100) })
    .strict();

  it('reads and validates search parameters', () => {
    const url = new URL('https://app.test/api/lessons?from=2026-01-12&limit=20');
    expect(parseQuery(url, Schema)).toEqual({ from: '2026-01-12', limit: 20 });
  });

  it('rejects an unknown query parameter', async () => {
    // Strictness here too: a filter the server does not implement must not look
    // as though it was applied.
    const url = new URL('https://app.test/api/lessons?from=2026-01-12&limit=1&workspaceId=other');
    expect((await caught(() => parseQuery(url, Schema))).code).toBe('validation_failed');
  });

  it('keeps the last value when a parameter is repeated', () => {
    // Parameter smuggling: two values for one key must resolve to exactly one,
    // and must not reach the schema as an array it might not expect.
    const url = new URL('https://app.test/api/lessons?from=2026-01-12&limit=1&limit=2');
    expect(parseQuery(url, Schema).limit).toBe(2);
  });

  it('rejects an out-of-range value rather than clamping it', async () => {
    const url = new URL('https://app.test/api/lessons?from=2026-01-12&limit=100000');
    expect((await caught(() => parseQuery(url, Schema))).code).toBe('validation_failed');
  });
});

/* -------------------------------------------------------------------- responses */

describe('json and noContent', () => {
  it('serialises with a JSON content-type', async () => {
    const response = json({ ok: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('lets a caller add headers but keeps the content-type', () => {
    const response = json({ ok: true }, 201, { 'x-thing': '1' });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-thing')).toBe('1');
    expect(response.headers.get('content-type')).toContain('application/json');
  });

  it('sends no body for 204', async () => {
    const response = noContent();
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });
});

describe('errorResponse', () => {
  it('derives the HTTP status from the code for every code in the vocabulary', () => {
    // The status is derived rather than chosen per route, so a handler cannot
    // answer 200 with an error body. This asserts the mapping end to end.
    for (const [code, status] of Object.entries(ERROR_CODES) as [ErrorCode, number][]) {
      expect(errorResponse(new ApiError(code), 'req-1').status).toBe(status);
    }
  });

  it('returns a code, a safe message and the request id', async () => {
    const response = errorResponse(new ApiError('not_found'), 'req-abc');
    const body = await response.json<{
      error: { code: string; message: string; requestId: string };
    }>();
    expect(response.status).toBe(404);
    expect(body.error.code).toBe('not_found');
    expect(body.error.message).toBe(ERROR_MESSAGES.not_found);
    // The id correlates a teacher's report with a log line and carries nothing
    // else, which is why it is safe to show.
    expect(body.error.requestId).toBe('req-abc');
  });

  it('never serialises the detail we wrote for ourselves', async () => {
    /*
     * The one assertion in this file that has already mattered twice: `detail`
     * is where a Postgres message, a Supabase URL or a provider response ends
     * up. It belongs in the Worker log, which redacts it, and nowhere else.
     * Asserting on the serialised text rather than on parsed fields means a new
     * key added to the body cannot reintroduce the leak unnoticed.
     */
    const detail =
      'postgres://svc:hunter2@db.project-ref.supabase.co:5432 — relation "memberships" does not exist';
    const response = errorResponse(
      new ApiError('internal_error', { detail, fields: { _: 'Could not save.' } }),
      'req-9',
    );
    const text = await response.text();

    expect(text).not.toContain(detail);
    for (const fragment of ['hunter2', 'postgres://', 'supabase.co', 'memberships', 'svc']) {
      expect(text).not.toContain(fragment);
    }
    expect(JSON.parse(text)).toEqual({
      error: {
        code: 'internal_error',
        message: ERROR_MESSAGES.internal_error,
        fields: { _: 'Could not save.' },
        requestId: 'req-9',
      },
    });
  });

  it('uses the canonical message, not the thrown error message', async () => {
    const error = new ApiError('forbidden');
    (error as { message: string }).message = 'user 7f1b is not an owner of workspace abcd';
    const body = await errorResponse(error, 'req-2').json<{ error: { message: string } }>();
    expect(body.error.message).toBe(ERROR_MESSAGES.forbidden);
  });

  it('sets retry-after when the client is being asked to wait', () => {
    // Without it a client retries immediately and the limiter becomes the load.
    expect(errorResponse(new ApiError('rate_limited'), 'r').headers.get('retry-after')).toBe('60');
    expect(
      errorResponse(new ApiError('ai_quota_exhausted'), 'r').headers.get('retry-after'),
    ).toBe('3600');
  });

  it('does not set retry-after on errors that retrying cannot fix', () => {
    for (const code of ['invalid_request', 'forbidden', 'not_found', 'internal_error'] as const) {
      expect(errorResponse(new ApiError(code), 'r').headers.get('retry-after')).toBeNull();
    }
  });

  it('omits fields entirely when there are none', async () => {
    const body = await errorResponse(new ApiError('not_found'), 'r').json<{
      error: Record<string, unknown>;
    }>();
    expect('fields' in body.error).toBe(false);
  });
});

describe('withHeaders', () => {
  it('adds headers and keeps the status and body', async () => {
    const response = withHeaders(json({ a: 1 }, 201), { 'x-frame-options': 'DENY' });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(await response.json()).toEqual({ a: 1 });
  });

  it('overwrites a header a handler set, because the security headers win', () => {
    // The dispatcher applies these last, on purpose: a route must not be able to
    // weaken the Content-Security-Policy for its own response.
    const original = json({ a: 1 }, 200, { 'content-security-policy': "default-src *" });
    const response = withHeaders(original, { 'content-security-policy': "default-src 'self'" });
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'");
  });

  it('preserves headers it was not asked to change', () => {
    const response = withHeaders(json({ a: 1 }, 200, { 'x-keep': 'yes' }), { 'x-new': 'no' });
    expect(response.headers.get('x-keep')).toBe('yes');
    expect(response.headers.get('x-new')).toBe('no');
  });
});
