/**
 * The attachment bytes: downloaded into `<backup>/objects/<storage_path>`, and
 * uploaded back on request. `attachments.storage_path` is the list of what
 * exists; the bucket's own list endpoint only shows one folder level.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { privateDir, privateWrite } from './private-files.mjs';
import { request } from './request.mjs';

const BUCKET = 'attachments';
const TIMEOUT_MS = 60_000;

/**
 * A teacher can write their own attachment row, so the path is untrusted: `..`
 * would escape the backup folder, or the bucket while carrying the service key.
 */
export function isSafeObjectPath(path) {
  return (
    typeof path === 'string' &&
    path.split('/').every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..')
  );
}

function headers(key, extra) {
  return { apikey: key, authorization: `Bearer ${key}`, ...extra };
}

/** A file system error by its code; our own messages as they are. */
const reasonFor = (error) => error.code ?? error.message;

/**
 * The paths the operator named as already gone: `--accept-missing=a,b`.
 * Nothing is inferred. A wiped bucket and an upload that never happened look
 * the same from here, so only a person can say which a missing file is.
 */
export function parseAcceptMissing(argv) {
  const accepted = [];
  for (const [index, arg] of argv.entries()) {
    if (arg !== '--accept-missing' && !arg.startsWith('--accept-missing=')) continue;
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (argv[index + 1] ?? '');
    const paths = value.split(',').map((p) => p.trim());
    if (value.startsWith('--') || paths.some((p) => !p)) {
      throw new Error('--accept-missing needs a comma-separated list of storage paths');
    }
    accepted.push(...paths);
  }
  return new Set(accepted);
}

/** Splits failures by what was named. `unused` is a name that did not fail. */
export function applyAccepted(failed, names) {
  return {
    accepted: failed.filter((f) => names.has(f.path)),
    failed: failed.filter((f) => !names.has(f.path)),
    unused: [...names].filter((name) => !failed.some((f) => f.path === name)),
  };
}

/** Never throws for one object: every failure is returned, so all are reported. */
export async function downloadObjects({ rows, url, key, dir, fetch = globalThis.fetch }) {
  const downloaded = [];
  const failed = [];
  for (const { storage_path: path } of rows) {
    try {
      if (!isSafeObjectPath(path)) throw new Error('unsafe storage path');
      const response = await request(fetch, `${url}/storage/v1/object/${BUCKET}/${path}`, {
        headers: headers(key),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`download returned ${response.status}`);
      const file = join(dir, 'objects', path);
      privateDir(dirname(file));
      privateWrite(file, Buffer.from(await response.arrayBuffer()));
      downloaded.push(path);
    } catch (error) {
      failed.push({ path, reason: reasonFor(error) });
    }
  }
  return { downloaded, failed };
}

/** A link inside a backup could send any file on this machine to the bucket. */
function backupFile(dir, path) {
  let file = dir;
  let stats;
  for (const part of ['objects', ...path.split('/')]) {
    file = join(file, part);
    try {
      stats = lstatSync(file);
    } catch {
      throw new Error('not in the backup');
    }
    if (stats.isSymbolicLink()) throw new Error('is a symbolic link');
  }
  if (!stats.isFile()) throw new Error('is not a file');
  return file;
}

export async function bucketIsEmpty({ url, key, fetch = globalThis.fetch }) {
  const response = await request(fetch, `${url}/storage/v1/object/list/${BUCKET}`, {
    method: 'POST',
    headers: headers(key, { 'content-type': 'application/json' }),
    body: JSON.stringify({ prefix: '', limit: 1, offset: 0 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`could not inspect the target bucket (status ${response.status})`);
  }
  const entries = await response.json();
  if (!Array.isArray(entries)) throw new Error('could not inspect the target bucket');
  return entries.length === 0;
}

/** Never overwrites: an object already at that path is left as it is. */
export async function uploadObjects({ rows, url, key, dir, fetch = globalThis.fetch }) {
  const uploaded = [];
  const existing = [];
  const failed = [];
  for (const { storage_path: path, content_type: contentType } of rows) {
    try {
      if (!isSafeObjectPath(path)) throw new Error('unsafe storage path');
      const file = backupFile(dir, path);
      const response = await request(fetch, `${url}/storage/v1/object/${BUCKET}/${path}`, {
        method: 'POST',
        headers: headers(key, { 'content-type': contentType, 'x-upsert': 'false' }),
        body: readFileSync(file),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        uploaded.push(path);
        continue;
      }
      // Storage answers a duplicate as 409, or as 400 with that code in the body.
      const body = await response.text();
      if (response.status === 409 || /"statusCode":\s*"409"|Duplicate/.test(body)) {
        existing.push(path);
      } else {
        throw new Error(`upload returned ${response.status}`);
      }
    } catch (error) {
      failed.push({ path, reason: reasonFor(error) });
    }
  }
  return { uploaded, existing, failed };
}
