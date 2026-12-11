/**
 * One error vocabulary for the whole API.
 *
 * Security check 12: the client is told a stable `code` and a short, safe `message`.
 * Nothing derived from an exception, a database error, a provider response or a file
 * path is ever placed in `message`. Detail goes to the Worker log, where
 * worker/log.ts redacts it. The HTTP status is derived from the code so a route
 * cannot accidentally answer 200 with an error body.
 */

export const ERROR_CODES = {
  // 400
  invalid_request: 400,
  validation_failed: 400,
  unsupported_media_type: 415,
  payload_too_large: 413,
  // 401 / 403
  unauthenticated: 401,
  session_expired: 401,
  forbidden: 403,
  account_suspended: 403,
  not_a_member: 403,
  mfa_required: 403,
  // 404 / 409
  not_found: 404,
  conflict: 409,
  /*
   * A state refusal, not a permission one: the lesson IS yours, it simply is
   * not ready to go in front of a class. A distinct code so the client can
   * offer "approve it" rather than a dead end, which `forbidden` could not.
   */
  lesson_not_approved: 409,
  quiz_not_approved: 409,
  /*
   * The same shape as `lesson_not_approved`: a state refusal about a row that
   * IS the caller's. A quiz with recorded results is part of the term's record,
   * so it cannot go in the trash -- `quiz_results` feeds the weekly review, the
   * term report's weighted average and the CSV export, and hiding the quiz
   * would leave a figure there with no name against it.
   *
   * A distinct code rather than `conflict` because the message is the whole
   * point of the refusal: it names the remedy (archive it) instead of telling a
   * teacher to reload a stale version. Before this code existed the sentence
   * travelled in `fields.quiz`, which every client had to know to look in.
   */
  quiz_has_results: 409,
  already_exists: 409,
  // 429
  rate_limited: 429,
  ai_quota_exhausted: 429,
  /*
   * Distinct from `ai_quota_exhausted` on purpose. The provider's own 429 on a
   * free tier is almost always the TOKENS-PER-MINUTE ceiling, which clears in
   * sixty seconds -- telling a teacher to come back tomorrow for that is simply
   * false, and on a busy afternoon it is the message they would see most.
   */
  ai_busy: 429,
  // 500+
  internal_error: 500,
  ai_unavailable: 503,
  ai_invalid_output: 502,
  ai_timeout: 504,
  upstream_unavailable: 503,
  feature_not_configured: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

/** Short sentences shown directly to a teacher. No internals, no jargon. */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  invalid_request: 'That request could not be understood.',
  validation_failed: 'Some of the information provided is not valid.',
  unsupported_media_type: 'That file type is not accepted.',
  payload_too_large: 'That is larger than the allowed size.',
  unauthenticated: 'Please sign in to continue.',
  session_expired: 'Your session has expired. Please sign in again.',
  forbidden: 'You do not have access to this.',
  account_suspended: 'This account is suspended. Please contact your school administrator.',
  not_a_member: 'This account is not a member of the school workspace.',
  mfa_required: 'Confirm your identity to make this change.',
  not_found: 'That item could not be found.',
  conflict: 'That change conflicts with the current version. Reload and try again.',
  lesson_not_approved:
    'Approve this lesson before using it with a class. Open it, check it over, and press Approve.',
  quiz_not_approved:
    'Approve this quiz before using it with a class. Open it, check the questions and answers, and approve it.',
  quiz_has_results:
    'This quiz has recorded class results, so it is part of the term\u2019s record. Archive it instead \u2014 it stays out of your way and the results stay accurate.',
  already_exists: 'That already exists.',
  rate_limited: 'Too many requests. Please wait a moment and try again.',
  ai_quota_exhausted:
    'The school’s daily AI cap has been reached. Planning, editing and saved lessons still work.',
  ai_busy:
    'The school\u2019s AI is busy right now. Try again in a minute \u2014 planning, editing and saved lessons still work.',
  internal_error: 'Something went wrong. Please try again.',
  ai_unavailable: 'The AI assistant is unavailable right now. You can still write the lesson yourself.',
  ai_invalid_output: 'The AI returned something unusable. Try again or write the section yourself.',
  ai_timeout: 'The AI took too long to respond. Try a shorter request.',
  upstream_unavailable: 'A service this depends on is unavailable. Please try again shortly.',
  feature_not_configured: 'This feature has not been configured by your administrator.',
};

export interface ApiErrorBody {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
    /**
     * Field-level validation messages, safe to show. Only ever produced from our own
     * Zod schemas, never from an upstream error.
     */
    readonly fields?: Readonly<Record<string, string>>;
    /** Correlates a user report with a log line. Carries no information itself. */
    readonly requestId?: string;
  };
}

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fields: Record<string, string> | undefined;
  /** Never serialised to the client. For the server log only. */
  readonly detail: string | undefined;

  constructor(
    code: ErrorCode,
    options: { fields?: Record<string, string>; detail?: string } = {},
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = 'ApiError';
    this.code = code;
    this.status = ERROR_CODES[code];
    this.fields = options.fields;
    this.detail = options.detail;
  }

  toBody(requestId?: string): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: ERROR_MESSAGES[this.code],
        ...(this.fields ? { fields: this.fields } : {}),
        ...(requestId ? { requestId } : {}),
      },
    };
  }
}

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return false;
  return typeof (error as { code?: unknown }).code === 'string';
}
