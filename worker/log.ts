/**
 * Structured logging with redaction.
 *
 * Security checks 11, 12 and 35, and the brief's §6 requirement to "log provider
 * status, latency, and quota events without raw prompts, lesson content, secrets, or
 * personal data".
 *
 * The approach is an ALLOWLIST, not a denylist of secret-looking keys. A log entry
 * carries a fixed set of named fields; anything else a caller passes is dropped.
 * A denylist would need updating every time a new field appeared, and the cost of
 * missing one is a teacher's lesson text or an API key in a log aggregator.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** The only fields that are ever emitted. Everything else is discarded. */
export interface LogFields {
  readonly requestId?: string;
  readonly method?: string;
  /** Route PATTERN, e.g. `/api/lessons/:id` — never the concrete path, which can
   *  carry ids that are meaningful on their own. */
  readonly route?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly code?: string;
  /** A stable, non-identifying actor reference. See `actorRef()`. */
  readonly actor?: string;
  readonly workspace?: string;
  readonly role?: string;
  // AI observability — counts and statuses only, never content.
  readonly aiProvider?: string;
  /** The provider a failover switched TO. Names only; see worker/ai/service.ts. */
  readonly aiFallbackProvider?: string;
  readonly aiModel?: string;
  readonly aiMode?: string;
  readonly aiStatus?: string;
  readonly aiLatencyMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly quotaDecision?: string;
  readonly teacherUsed?: number;
  readonly teacherLimit?: number;
  readonly workspaceUsed?: number;
  readonly workspaceLimit?: number;
  // Counters for imports, reminders and housekeeping.
  readonly count?: number;
  readonly skipped?: number;
  readonly failed?: number;
  /** A short, developer-written description. Never interpolated with user input. */
  readonly note?: string;
}

/*
 * Every member of LogFields must appear here or it is silently dropped.
 *
 * `aiFallbackProvider` was declared and omitted, so `ai.failover` in
 * worker/ai/service.ts logged a failover WITHOUT the one fact the line exists
 * to carry: which provider it fell over to. Nothing surfaced that -- the field
 * was typed, the call compiled, and the log was simply poorer than it looked.
 * tests/unit/log.test.ts now drives this list from the type, so a field added
 * to LogFields and not added here fails the suite.
 */
const ALLOWED_FIELDS: readonly (keyof LogFields)[] = [
  'requestId', 'method', 'route', 'status', 'durationMs', 'code', 'actor', 'workspace',
  'role', 'aiProvider', 'aiFallbackProvider', 'aiModel', 'aiMode', 'aiStatus', 'aiLatencyMs',
  'inputTokens', 'outputTokens', 'quotaDecision', 'teacherUsed', 'teacherLimit',
  'workspaceUsed', 'workspaceLimit', 'count', 'skipped', 'failed', 'note',
];

function pick(fields: LogFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_FIELDS) {
    const value = fields[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * A short, non-reversible reference to a user, so that two log lines can be tied to
 * the same actor during an incident without the log holding an account identifier.
 * Truncated to 10 hex characters: enough to correlate within a session, not enough
 * to be treated as an identifier.
 */
export async function actorRef(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId));
  return [...new Uint8Array(digest).slice(0, 5)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface Logger {
  debug(fields: LogFields): void;
  info(fields: LogFields): void;
  warn(fields: LogFields): void;
  error(fields: LogFields): void;
  /**
   * Records an exception WITHOUT its message or stack, because both routinely carry
   * query text, file paths and occasionally values. Only the constructor name is
   * kept, which is enough to tell a TypeError from a network failure.
   */
  exception(fields: LogFields, error: unknown): void;
}

export function createLogger(requestId: string, isProduction: boolean): Logger {
  const emit = (level: LogLevel, fields: LogFields): void => {
    if (level === 'debug' && isProduction) return;
    /*
     * The logger's own requestId wins; a caller cannot override it.
     *
     * `requestId` is itself allowlisted, so with the spread last a caller
     * passing one would have re-attributed the line to a different request --
     * not a disclosure, but it would quietly break the one thing a request id
     * is for, which is tying lines together during an incident.
     */
    const line = JSON.stringify({ level, ...pick(fields), requestId });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    debug: (f) => emit('debug', f),
    info: (f) => emit('info', f),
    warn: (f) => emit('warn', f),
    error: (f) => emit('error', f),
    exception: (f, error) => {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      emit('error', { ...f, note: `${f.note ?? 'unhandled'} (${kind})` });
      // In development the full error is genuinely useful and no real data is at
      // risk; in production it is never printed.
      if (!isProduction) console.error(error);
    },
  };
}
