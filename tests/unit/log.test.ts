/**
 * The log redaction boundary.
 *
 * `worker/log.ts` is the last thing between a caller's object and a log
 * aggregator, and it is built as an ALLOWLIST precisely because the cost of
 * missing a field is "a teacher's lesson text or an API key" sitting in that
 * aggregator. Nothing else in the suite imported this module, so a refactor
 * that turned `pick()` into a spread — or that added a new field to
 * `LogFields` and forgot `ALLOWED_FIELDS` — would have leaked, or silently
 * dropped observability, with every test still green.
 *
 * These tests therefore assert on the SERIALISED line, the thing that actually
 * leaves the Worker, not on an intermediate object. A key that never reaches
 * `JSON.stringify` is the guarantee; a key that is present but empty is not.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { actorRef, createLogger } from '../../worker/log.js';
import type { LogFields } from '../../worker/log.js';

/*
 * The console methods are typed with `any[]` arguments, so the spy is narrowed
 * to `unknown[]` here: the tests must inspect what was logged without the lint
 * rules waving `any` through, which is exactly the kind of blindness this file
 * exists to prevent.
 */
type ConsoleSpy = MockInstance<(...args: unknown[]) => void>;

function silence(method: 'log' | 'warn' | 'error'): ConsoleSpy {
  return vi.spyOn(console, method).mockImplementation(() => {});
}

let logSpy: ConsoleSpy;
let warnSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;

beforeEach(() => {
  logSpy = silence('log');
  warnSpy = silence('warn');
  errorSpy = silence('error');
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The raw string handed to a console method — what a log drain would receive. */
function rawLine(spy: ConsoleSpy, index = 0): string {
  const call = spy.mock.calls[index];
  if (!call) throw new Error(`expected a console call at index ${index}`);
  const [first] = call;
  if (typeof first !== 'string') throw new Error('expected a serialised string');
  return first;
}

function parsed(spy: ConsoleSpy, index = 0): Record<string, unknown> {
  return JSON.parse(rawLine(spy, index)) as Record<string, unknown>;
}

/**
 * Every member of `LogFields`, with a value that is recognisable in the output.
 *
 * The mapped type is the point: adding a field to `LogFields` fails the
 * typecheck of this file until a sample value is supplied, so a newly declared
 * field cannot slip past the coverage below the way `aiFallbackProvider` did.
 */
const SAMPLE: { [K in keyof Required<LogFields>]: Required<LogFields>[K] } = {
  requestId: 'req-sample',
  method: 'POST',
  route: '/api/lessons/:id',
  status: 201,
  durationMs: 12,
  code: 'lesson.created',
  actor: 'a1b2c3d4e5',
  workspace: 'ws-sample',
  role: 'teacher',
  aiProvider: 'groq',
  aiFallbackProvider: 'gemini',
  aiModel: 'model-sample',
  aiMode: 'plan',
  aiStatus: 'ok',
  aiLatencyMs: 340,
  inputTokens: 11,
  outputTokens: 22,
  quotaDecision: 'allowed',
  teacherUsed: 3,
  teacherLimit: 20,
  workspaceUsed: 30,
  workspaceLimit: 200,
  count: 7,
  skipped: 1,
  failed: 2,
  note: 'a developer-written note',
};

const DOCUMENTED_FIELDS = Object.keys(SAMPLE) as (keyof LogFields)[];

/*
 * This file caught a real one on its first run.
 *
 * `aiFallbackProvider` was declared in LogFields and left out of
 * ALLOWED_FIELDS, so `ai.failover` in worker/ai/service.ts logged a failover
 * WITHOUT saying which provider it switched to — the single fact that line
 * exists to carry. Nothing else would ever have surfaced it: the field was
 * typed, the call compiled, and the log was quietly poorer than it looked.
 * Fixed; the test below is driven from the type so the next omission fails
 * here instead.
 */

describe('the allowlist decides what may be written', () => {
  it('drops fields that are not on the allowlist, in every shape a caller might pass them', () => {
    /*
     * The leak shapes that matter in this codebase: a raw prompt or lesson
     * body (teacher work), a provider key (a $0 budget depends on it staying
     * secret), and the identity fields. A nested object is included because
     * the natural "just log the request" refactor passes one, and an allowlist
     * that only filtered top-level primitives would re-emit the whole tree.
     */
    const log = createLogger('req-1', false);
    log.info({
      code: 'kept',
      prompt: 'Explain photosynthesis to class 7',
      lessonBody: 'Chapter 3 — teacher notes and answers',
      apiKey: 'gsk_live_do_not_log',
      email: 'teacher@school.test',
      password: 'hunter2',
      token: 'header.payload.signature',
      authorization: 'Bearer gsk_live_do_not_log',
      user: { email: 'teacher@school.test', apiKey: 'gsk_live_do_not_log' },
      body: { sections: { intro: 'lesson text' } },
    } as unknown as LogFields);

    const line = rawLine(logSpy);
    for (const forbidden of [
      'prompt', 'lessonBody', 'apiKey', 'email', 'password', 'token', 'authorization',
      'user', 'body',
      'photosynthesis', 'teacher notes', 'gsk_live_do_not_log', 'teacher@school.test',
      'hunter2', 'header.payload.signature', 'lesson text',
    ]) {
      expect(line).not.toContain(forbidden);
    }
    // The allowed field in the same object still arrives: this is redaction,
    // not refusal.
    expect(parsed(logSpy).code).toBe('kept');
  });

  it('omits an undefined field rather than emitting it as null', () => {
    // `JSON.stringify` would turn an explicit null into `"route":null`, which
    // reads in a drain as "the route was absent" instead of "not recorded".
    // Callers routinely pass optional values straight through.
    const log = createLogger('req-2', false);
    log.info({ code: 'c', route: undefined, status: undefined, note: 'present' });

    const line = rawLine(logSpy);
    expect(line).not.toContain('route');
    expect(line).not.toContain('status');
    expect(line).not.toContain('null');
    // Sorted: `requestId` is serialised last so the logger's own id cannot be
    // overridden by a caller, and key ORDER is not part of the contract.
    expect(Object.keys(parsed(logSpy)).sort()).toEqual(['code', 'level', 'note', 'requestId']);
  });

  it('lets every documented field through, so observability is not silently lost', () => {
    /*
     * The other half of the guarantee. An allowlist that quietly stopped
     * emitting `aiLatencyMs` or `quotaDecision` would leave the brief's §6
     * provider/latency/quota logging unverifiable, and nothing user-facing
     * would break — so only a test catches it.
     */
    const log = createLogger('req-3', false);
    log.info(SAMPLE);

    const out = parsed(logSpy);
    const missing = DOCUMENTED_FIELDS.filter((field) => !(field in out));
    expect(missing).toEqual([]);

    for (const field of DOCUMENTED_FIELDS) {
      /*
       * `requestId` is the one field the logger owns rather than the caller:
       * it is deliberately written last so a caller cannot re-attribute the
       * line to another request. Asserted against the logger's id, not the
       * sample's — see the test at the end of this file.
       */
      expect(out[field], field).toEqual(field === 'requestId' ? 'req-3' : SAMPLE[field]);
    }
  });

  it('keeps numbers as numbers', () => {
    // A drain's numeric filters ("status >= 500", "durationMs > 1000") are the
    // reason these are typed as numbers; stringifying them would break alerts
    // without breaking a test that only searched the text.
    const log = createLogger('req-4', false);
    log.info({ status: 500, durationMs: 1200, inputTokens: 0 });

    const out = parsed(logSpy);
    expect(out.status).toBe(500);
    expect(out.durationMs).toBe(1200);
    // Zero is a real value, not an absence: only `undefined` is dropped.
    expect(out.inputTokens).toBe(0);
  });

  it('stamps the level and the request id the logger was constructed with', () => {
    const log = createLogger('req-5', false);
    log.info({ code: 'c' });
    expect(parsed(logSpy)).toMatchObject({ level: 'info', requestId: 'req-5' });
  });

  it('does not let a caller override the request id', () => {
    /*
     * `requestId` is allowlisted, so with `pick()` spread LAST a caller
     * passing one would re-attribute the line to a different request. Not a
     * leak, but it would quietly break the only thing a request id is for:
     * tying lines together during an incident. The logger's own id wins.
     */
    const log = createLogger('req-real', false);
    log.info({ requestId: 'req-from-caller' });
    expect(parsed(logSpy).requestId).toBe('req-real');
  });
});

describe('actorRef — correlation without an account identifier', () => {
  const userId = '11111111-1111-4111-8111-111111111111';

  it('is stable for the same user, so two lines can be tied together', async () => {
    expect(await actorRef(userId)).toBe(await actorRef(userId));
  });

  it('differs between users, so two teachers are not conflated in an incident', async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    expect(await actorRef(userId)).not.toBe(await actorRef(other));
  });

  it('never contains the raw user id, or any part of it', async () => {
    // The whole purpose: the log may say "the same actor", never "this account".
    const ref = await actorRef(userId);
    expect(ref).not.toContain(userId);
    expect(ref).not.toContain('11111111');
    expect(userId).not.toContain(ref);
  });

  it('is 10 lowercase hex characters, as the comment claims', async () => {
    // The length is the claim being made about re-identification risk, so it is
    // asserted rather than assumed; `padStart` exists because a byte below 0x10
    // would otherwise shorten the ref and collide more often.
    const ref = await actorRef(userId);
    expect(ref).toMatch(/^[0-9a-f]{10}$/);
    // A byte that renders as a single hex digit without padding.
    expect(await actorRef('')).toMatch(/^[0-9a-f]{10}$/);
  });

  it('survives being logged as `actor`', async () => {
    const log = createLogger('req-6', false);
    log.info({ actor: await actorRef(userId) });
    expect(parsed(logSpy).actor).toMatch(/^[0-9a-f]{10}$/);
  });
});

describe('exception — the kind of error, never its text', () => {
  /** An error message of exactly the kind the module's comment warns about. */
  const loud = new Error(
    'insert into lessons (body) values (\'Chapter 3 teacher notes\') -- key gsk_live_do_not_log',
  );

  it('records the constructor name and not the message or the stack', () => {
    const log = createLogger('req-7', true);
    log.exception({ code: 'db.write' }, loud);

    const line = rawLine(errorSpy);
    expect(line).toContain('Error');
    expect(line).not.toContain('Chapter 3 teacher notes');
    expect(line).not.toContain('gsk_live_do_not_log');
    expect(line).not.toContain('insert into lessons');
    expect(line).not.toContain('log.test.ts');
    expect(parsed(errorSpy).note).toBe('unhandled (Error)');
  });

  it('distinguishes error classes, which is what the name is for', () => {
    class QuotaExceededError extends Error {}
    const log = createLogger('req-8', true);
    log.exception({ note: 'ai_complete failed' }, new TypeError('x is not a function'));
    log.exception({ note: 'ai_complete failed' }, new QuotaExceededError('limit 20 reached'));

    expect(parsed(errorSpy, 0).note).toBe('ai_complete failed (TypeError)');
    expect(parsed(errorSpy, 1).note).toBe('ai_complete failed (QuotaExceededError)');
    expect(rawLine(errorSpy, 1)).not.toContain('limit 20 reached');
  });

  it('falls back to the typeof for a thrown non-Error', () => {
    // A rejected fetch or a thrown string reaches here too; the line must still
    // be shaped the same and must not carry the thrown value.
    const log = createLogger('req-9', true);
    log.exception({ code: 'c' }, 'secret-bearing string');
    expect(parsed(errorSpy).note).toBe('unhandled (string)');
    expect(rawLine(errorSpy)).not.toContain('secret-bearing string');
  });

  it('logs at error level and keeps the other allowed fields', () => {
    const log = createLogger('req-10', true);
    log.exception({ code: 'attachment.orphaned', count: 3, prompt: 'leak' } as LogFields, loud);

    const out = parsed(errorSpy);
    expect(out).toMatchObject({ level: 'error', code: 'attachment.orphaned', count: 3 });
    expect(rawLine(errorSpy)).not.toContain('prompt');
  });

  it('NEVER prints the raw error object in production', () => {
    /*
     * The one path that can emit an un-redacted object. In production
     * `console.error(error)` must not run, or the stack — with query text and
     * values in it — lands in the drain and defeats everything above.
     */
    const log = createLogger('req-11', true);
    log.exception({ code: 'c' }, loud);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls.every((call) => typeof call[0] === 'string')).toBe(true);
  });

  it('does print the raw error outside production, where it is useful', () => {
    const log = createLogger('req-12', false);
    log.exception({ code: 'c' }, loud);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[1]?.[0]).toBe(loud);
  });
});

describe('levels route to the right console method', () => {
  it('sends error to console.error and warn to console.warn', () => {
    // Cloudflare's drain and the wrangler tail treat these differently; an
    // error on console.log is an error nobody is paged for.
    const log = createLogger('req-13', false);
    log.error({ code: 'e' });
    log.warn({ code: 'w' });

    expect(parsed(errorSpy).level).toBe('error');
    expect(parsed(warnSpy).level).toBe('warn');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('sends info and debug to console.log', () => {
    const log = createLogger('req-14', false);
    log.info({ code: 'i' });
    log.debug({ code: 'd' });

    expect(parsed(logSpy, 0).level).toBe('info');
    expect(parsed(logSpy, 1).level).toBe('debug');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('suppresses debug in production while keeping the other three', () => {
    /*
     * Debug lines are the loosest-reviewed call sites, and on a free plan the
     * log volume itself is a budget. Suppression must be total — not merely
     * quieter.
     */
    const log = createLogger('req-15', true);
    log.debug({ code: 'd', note: 'should not appear' });
    expect(logSpy).not.toHaveBeenCalled();

    log.info({ code: 'i' });
    log.warn({ code: 'w' });
    log.error({ code: 'e' });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('redacts debug lines too, since they are the ones written in a hurry', () => {
    const log = createLogger('req-16', false);
    log.debug({ note: 'generated', prompt: 'the full prompt text' } as LogFields);
    expect(rawLine(logSpy)).not.toContain('the full prompt text');
  });
});
