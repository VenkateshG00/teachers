/**
 * The parts of backup and restore that talk to Supabase, with a fake `fetch`,
 * and the refusals that keep a restore off the wrong project. Nothing here
 * opens a connection.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAccounts } from '../../scripts/lib/accounts.mjs';
import {
  applyAccepted,
  bucketIsEmpty,
  downloadObjects,
  parseAcceptMissing,
  uploadObjects,
} from '../../scripts/lib/storage.mjs';
import {
  checkServiceKey,
  databaseProjectRef,
  describeTarget,
  parseRestoreArgs,
} from '../../scripts/lib/target.mjs';
import { privateDir, privateWrite } from '../../scripts/lib/private-files.mjs';
import { describeFailure } from '../../scripts/lib/restore-report.mjs';

const url = 'https://abc.supabase.co';
const key = 'service-key';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lw-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fake(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = (async (input: string, init: RequestInit = {}) => {
    const call = {
      url: input,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body,
    };
    calls.push(call);
    return answer(call);
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe('downloading attachment files', () => {
  it('saves the bytes under the storage path and reports every failure', async () => {
    const { calls, fetch } = fake((call) =>
      call.url.endsWith('/gone')
        ? new Response('', { status: 404 })
        : new Response(new Uint8Array([0, 255, 1])),
    );
    const result = await downloadObjects({
      rows: [{ storage_path: 'w/o/gone' }, { storage_path: 'w/o/kept' }],
      url,
      key,
      dir,
      fetch,
    });
    expect(result.downloaded).toEqual(['w/o/kept']);
    expect(result.failed).toEqual([{ path: 'w/o/gone', reason: 'download returned 404' }]);
    expect([...readFileSync(join(dir, 'objects/w/o/kept'))]).toEqual([0, 255, 1]);
    expect(existsSync(join(dir, 'objects/w/o/gone'))).toBe(false);
    expect(calls[1]!.url).toBe(`${url}/storage/v1/object/attachments/w/o/kept`);
    expect(calls[1]!.headers.authorization).toBe(`Bearer ${key}`);
  });

  it('never requests or writes a path that climbs out', async () => {
    const { calls, fetch } = fake(() => new Response('x'));
    const rows = ['../../x', 'w/../../x', '/etc/x', 'w//x', 'w/%2e%2e/x', 'w\\x'].map(
      (storage_path) => ({ storage_path }),
    );
    const result = await downloadObjects({ rows, url, key, dir, fetch });
    expect(result.failed).toHaveLength(rows.length);
    expect(calls).toHaveLength(0);
  });
});

describe('uploading attachment files', () => {
  it('never overwrites, and tells a duplicate from a failure', async () => {
    mkdirSync(join(dir, 'objects/w/o'), { recursive: true });
    for (const name of ['new', 'dup', 'bad']) writeFileSync(join(dir, 'objects/w/o', name), name);
    const { calls, fetch } = fake((call) => {
      if (call.url.endsWith('/dup')) {
        return new Response('{"statusCode":"409","error":"Duplicate"}', { status: 400 });
      }
      return new Response('{}', { status: call.url.endsWith('/bad') ? 400 : 200 });
    });
    const rows = ['new', 'dup', 'bad', 'absent'].map((name) => ({
      storage_path: `w/o/${name}`,
      content_type: 'application/pdf',
    }));
    const result = await uploadObjects({ rows, url, key, dir, fetch });
    expect(result.uploaded).toEqual(['w/o/new']);
    expect(result.existing).toEqual(['w/o/dup']);
    expect(result.failed.map((f) => f.path)).toEqual(['w/o/bad', 'w/o/absent']);
    expect(calls[0]!.headers).toMatchObject({
      'x-upsert': 'false',
      'content-type': 'application/pdf',
    });
  });

  it('knows whether the bucket holds anything', async () => {
    const holding = (entries: unknown[]) => fake(() => Response.json(entries)).fetch;
    expect(await bucketIsEmpty({ url, key, fetch: holding([]) })).toBe(true);
    expect(await bucketIsEmpty({ url, key, fetch: holding([{ name: 'w' }]) })).toBe(false);
    const refused = fake(() => new Response('', { status: 401 })).fetch;
    await expect(bucketIsEmpty({ url, key, fetch: refused })).rejects.toThrow('401');
  });
});

describe('recreating accounts', () => {
  const account = { id: 'id-1', email: 'a@school.example', emailConfirmed: false };

  it('creates by id with no password, and only by routes that send no email', async () => {
    const { calls, fetch } = fake((call) =>
      call.method === 'GET' ? new Response('', { status: 404 }) : Response.json({ id: 'id-1' }),
    );
    const result = await createAccounts({ accounts: [account], url, key, fetch });
    expect(result.created).toEqual(['id-1']);
    expect(JSON.parse(calls[1]!.body as string)).toEqual({
      id: 'id-1',
      email: account.email,
      email_confirm: false,
    });
    for (const call of calls) expect(call.url).toContain('/auth/v1/admin/users');
  });

  it('leaves an existing account alone and reports a clash', async () => {
    const same = fake(() => Response.json({ id: 'id-1', email: 'A@school.example' }));
    const kept = await createAccounts({ accounts: [account], url, key, fetch: same.fetch });
    expect(kept.existing).toEqual(['id-1']);
    expect(same.calls).toHaveLength(1);

    const other = fake(() => Response.json({ id: 'id-1', email: 'b@school.example' }));
    const clash = await createAccounts({ accounts: [account], url, key, fetch: other.fetch });
    expect(clash.failed).toHaveLength(1);
  });

  it('stops and removes the stray account if the server ignores the id', async () => {
    const { calls, fetch } = fake((call) => {
      if (call.method === 'GET') return new Response('', { status: 404 });
      return Response.json({ id: 'random' });
    });
    await expect(
      createAccounts({ accounts: [account, { ...account, id: 'id-2' }], url, key, fetch }),
    ).rejects.toThrow('ignored the requested id');
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'DELETE']);
    expect(calls[2]!.url).toMatch(/\/random$/);
  });
});

describe('naming the restore target', () => {
  const base = ['--from', 'b', '--yes'];
  const env = {
    DATABASE_URL: 'postgresql://postgres.abc:pw@pooler.example:5432/postgres',
    SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: key,
  };
  const upload = [...base, '--upload-attachments'];

  it('needs DATABASE_URL, and touches Supabase only when asked', () => {
    expect(() => parseRestoreArgs(base, {})).toThrow('Missing DATABASE_URL');
    expect(parseRestoreArgs(base, env).supabase).toBeNull();
  });

  it('takes the Supabase URL from the flag, never the environment', () => {
    expect(() => parseRestoreArgs(upload, env)).toThrow('--supabase-url');
    expect(parseRestoreArgs([...upload, '--supabase-url', url], env).supabase).toEqual({ url, key });
  });

  it('refuses a Supabase URL naming a different project from the database', () => {
    for (const other of ['https://xyz.supabase.co', 'http://127.0.0.1:54321']) {
      expect(() => parseRestoreArgs([...upload, '--supabase-url', other], env)).toThrow(
        'same project',
      );
    }
    expect(() =>
      parseRestoreArgs([...upload, '--supabase-url', 'http://abc.supabase.co'], env),
    ).toThrow('https');
    expect(databaseProjectRef('postgresql://postgres:pw@db.abc.supabase.co:5432/postgres')).toBe(
      'abc',
    );
  });

  it('is not filled in from .env.local by the script itself', () => {
    writeFileSync(join(dir, '.env.local'), 'DATABASE_URL=postgresql://x:y@127.0.0.1:1/z\n');
    // Run from a folder holding that file, with no DATABASE_URL of its own.
    const run = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../../scripts/restore.mjs'), '--from', '.', '--yes', '--force'],
      { cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8' },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Missing DATABASE_URL');
  });
});

describe('what a failure must not leak or hide', () => {
  const secret = 'sk-SECRET\nvalue';

  it('refuses a key that cannot be a header, without echoing it', () => {
    expect(checkServiceKey('  eyJ.a-b_c \n')).toBe('eyJ.a-b_c');
    for (const bad of [secret, '"quoted"', '', undefined]) {
      expect(() => checkServiceKey(bad)).toThrow(/^SUPABASE_SERVICE_ROLE_KEY is missing or holds/);
    }
  });

  it('never repeats the text of a request error', async () => {
    const fetch = (async () => {
      throw new TypeError(`Headers.append: "Bearer ${secret}" is an invalid header value.`);
    }) as typeof globalThis.fetch;
    const rows = [{ storage_path: 'w/o/a' }];
    const down = await downloadObjects({ rows, url, key, dir, fetch });
    mkdirSync(join(dir, 'objects/w/o'), { recursive: true });
    writeFileSync(join(dir, 'objects/w/o/a'), 'x');
    const up = await uploadObjects({ rows, url, key, dir, fetch });
    expect(JSON.stringify([down, up])).not.toContain('SECRET');
    expect(down.failed).toHaveLength(1);
    expect(up.failed).toHaveLength(1);
    const accounts = [{ id: 'i', email: 'a@b.c', emailConfirmed: true }];
    await expect(createAccounts({ accounts, url, key, fetch })).rejects.toThrow(
      /^the request could not be sent$/,
    );
    await expect(bucketIsEmpty({ url, key, fetch })).rejects.toThrow(/^the request could not/);
  });

  it('prints no part of a database password', () => {
    expect(describeTarget('postgresql://u:pa:ss@word@db.example:5432/postgres')).toBe(
      'db.example:5432/postgres',
    );
    for (const password of ['12/Zq9', '12?Zq9', '12#Zq9', '/Zq9', 'Zq9/x']) {
      let said: string;
      try {
        said = describeTarget(`postgresql://u:${password}@db.example:5432/postgres`);
      } catch (error) {
        said = (error as Error).message;
      }
      expect(said).not.toContain('Zq9');
    }
  });

  it('refuses query parameters that change where pg connects', () => {
    for (const query of ['host=prod', 'hostaddr=1.2.3.4', 'port=1', 'user=postgres.prod']) {
      const DATABASE_URL = `postgresql://u:p@localhost/db?${query}`;
      expect(() => parseRestoreArgs(['--from', 'b', '--yes'], { DATABASE_URL })).toThrow(
        'query parameter',
      );
    }
  });

  it('says what a failed restore left behind', () => {
    const state = { reason: 'x', accountAttempts: 0, tablesRestored: false };
    expect(describeFailure(state)).not.toContain('target HAS changed');
    expect(describeFailure({ ...state, accountAttempts: 2 })).toContain('target HAS changed');
    expect(describeFailure({ ...state, tablesRestored: true })).toContain('WERE restored');
  });
});

describe('a file that is gone', () => {
  const rows = [{ storage_path: 'w/o/a' }, { storage_path: 'w/o/b' }];

  it('is a failure however Storage says so, until it is named', async () => {
    const { fetch } = fake(
      () => new Response('{"statusCode":"404","error":"not_found"}', { status: 400 }),
    );
    const { failed } = await downloadObjects({ rows, url, key, dir, fetch });
    expect(failed.map((f) => f.path)).toEqual(['w/o/a', 'w/o/b']);

    expect(applyAccepted(failed, new Set()).failed).toHaveLength(2);
    const one = applyAccepted(failed, new Set(['w/o/a', 'w/o/other']));
    expect(one.accepted.map((f) => f.path)).toEqual(['w/o/a']);
    expect(one.failed.map((f) => f.path)).toEqual(['w/o/b']);
    expect(one.unused).toEqual(['w/o/other']);
  });

  it('is named only by exact path', () => {
    expect([...parseAcceptMissing(['--accept-missing=a/1,a/2'])]).toEqual(['a/1', 'a/2']);
    expect([...parseAcceptMissing(['--accept-missing', 'a/1'])]).toEqual(['a/1']);
    expect(parseAcceptMissing(['--out', 'x']).size).toBe(0);
    for (const argv of [['--accept-missing'], ['--accept-missing='], ['--accept-missing', '--out']]) {
      expect(() => parseAcceptMissing(argv)).toThrow('--accept-missing needs');
    }
  });
});

describe('files on this machine', () => {
  it('are private whatever the umask', () => {
    const previous = process.umask(0o000);
    try {
      for (const mask of [0o000, 0o277]) {
        process.umask(mask);
        const folder = join(dir, `m${mask}`, 'inner');
        privateDir(folder);
        privateWrite(join(folder, 'f'), 'x');
        expect(statSync(folder).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, `m${mask}`)).mode & 0o777).toBe(0o700);
        expect(statSync(join(folder, 'f')).mode & 0o777).toBe(0o600);
      }
    } finally {
      process.umask(previous);
    }
  });

  it('are never read through a symbolic link on upload', async () => {
    writeFileSync(join(dir, 'private'), 'x');
    mkdirSync(join(dir, 'elsewhere'));
    writeFileSync(join(dir, 'elsewhere/f'), 'x');
    mkdirSync(join(dir, 'objects/w'), { recursive: true });
    symlinkSync(join(dir, 'private'), join(dir, 'objects/w/file'));
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'objects/w/folder'));
    const { calls, fetch } = fake(() => new Response('{}'));
    const rows = [{ storage_path: 'w/file' }, { storage_path: 'w/folder/f' }];
    const result = await uploadObjects({ rows, url, key, dir, fetch });
    expect(result.failed.map((f) => f.reason)).toEqual(['is a symbolic link', 'is a symbolic link']);
    expect(calls).toHaveLength(0);
  });
});
