/**
 * The API client.
 *
 * Every call attaches the current Supabase access token and goes to the same
 * origin, so there is no CORS and no cookie — which also means there is no CSRF
 * surface to defend (security checks 20, 27, 47): a cross-site form post cannot
 * attach an Authorization header.
 */

import { isApiErrorBody } from '../../shared/errors.js';
import type { ErrorCode } from '../../shared/errors.js';
import { getAccessToken } from './auth.js';
import { withRequestTimeout } from './request-timeout.js';

export class ApiClientError extends Error {
  readonly code: ErrorCode | 'network' | 'offline';
  readonly status: number;
  readonly fields: Readonly<Record<string, string>>;
  readonly requestId: string | undefined;

  constructor(
    code: ErrorCode | 'network' | 'offline',
    message: string,
    status = 0,
    fields: Record<string, string> = {},
    requestId?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
    this.fields = fields;
    this.requestId = requestId;
  }

  /** True when retrying later might work, so the UI can offer "try again". */
  get retryable(): boolean {
    return (
      this.code === 'network' ||
      this.code === 'upstream_unavailable' ||
      this.code === 'ai_timeout' ||
      this.status >= 500
    );
  }
}

interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /** Milliseconds. AI calls need far longer than ordinary reads. */
  readonly timeoutMs?: number;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, timeoutMs = 20_000 } = options;

  if (!navigator.onLine) {
    throw new ApiClientError('offline', 'You are offline. Saved lessons still work.');
  }

  const token = await getAccessToken();
  const headers: Record<string, string> = { accept: 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await withRequestTimeout(timeoutMs, async (requestSignal) => {
      const result = await fetch(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: requestSignal,
        // No cookies are used, so none are sent.
        credentials: 'omit',
      });
      return { response: result, text: result.status === 204 ? '' : await result.text() };
    }, signal));
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') {
      throw new ApiClientError('network', 'That took too long. Please try again.');
    }
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiClientError('network', 'Could not reach the server.');
  }

  if (response.status === 204) return undefined as T;

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ApiClientError('internal_error', 'The server sent an unexpected response.', response.status);
    }
  }

  if (!response.ok) {
    if (isApiErrorBody(parsed)) {
      throw new ApiClientError(
        parsed.error.code,
        parsed.error.message,
        response.status,
        parsed.error.fields ?? {},
        parsed.error.requestId,
      );
    }
    throw new ApiClientError('internal_error', 'Something went wrong.', response.status);
  }

  return parsed as T;
}

/** A raw response, for the endpoints that return a file. */
async function requestBlob(path: string): Promise<Blob> {
  const token = await getAccessToken();
  const response = await fetch(path, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    credentials: 'omit',
  });
  if (!response.ok) throw new ApiClientError('internal_error', 'Download failed.', response.status);
  return response.blob();
}

/** Posts a file as raw bytes, for the import preview. */
async function requestUpload<T>(path: string, file: File): Promise<T> {
  if (!navigator.onLine) {
    throw new ApiClientError('offline', 'You are offline. Try the import again when connected.');
  }
  const token = await getAccessToken();
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': file.type || 'application/octet-stream',
    },
    body: file,
    credentials: 'omit',
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // An oversized upload can be rejected by the edge with an HTML error
      // page. Parsing that unguarded surfaced a raw SyntaxError to the teacher.
      throw new ApiClientError(
        response.status === 413 ? 'payload_too_large' : 'internal_error',
        response.status === 413
          ? 'That file is too large to upload.'
          : 'The server sent an unexpected response.',
        response.status,
      );
    }
  }
  if (!response.ok) {
    if (isApiErrorBody(parsed)) {
      throw new ApiClientError(
        parsed.error.code,
        parsed.error.message,
        response.status,
        parsed.error.fields ?? {},
      );
    }
    throw new ApiClientError('internal_error', 'Upload failed.', response.status);
  }
  return parsed as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>(path, { ...options, method: 'GET' }),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'POST', body }),
  patch: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'PATCH', body }),
  delete: <T>(path: string, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'DELETE' }),
  blob: requestBlob,
  upload: requestUpload,
};

/**
 * A stable key for one logical AI submission.
 *
 * Generated when the teacher opens the form and reused for every retry of that
 * submission, so a flaky connection or a double-tap does not spend a second unit
 * of a small free quota. A new submission gets a new key.
 */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

/** Triggers a browser download for a blob the API returned. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
