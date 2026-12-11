/**
 * A real Postgres for the access-control tests.
 *
 * PGlite is Postgres compiled to WebAssembly, so these tests exercise the ACTUAL
 * migrations, the ACTUAL row-level security policies and the ACTUAL quota functions
 * — not a mock of them. That matters because the brief requires access to be
 * "verified with an anonymous user, a Super Admin, two teachers, and a suspended
 * teacher", and a hand-written fake of RLS would only ever confirm its own author's
 * assumptions.
 *
 * What is stubbed, and why it is faithful enough:
 *   - `auth.users` and `auth.uid()` are recreated with the same shapes Supabase uses.
 *     `auth.uid()` reads `request.jwt.claim.sub`, exactly as Supabase's does, so the
 *     policies under test are byte-identical to the deployed ones.
 *   - `storage.objects` is recreated with the `bucket_id` and `name` columns the
 *     storage policies reference.
 *   - The `authenticated`, `anon` and `service_role` roles are created so `SET ROLE`
 *     reproduces how PostgREST executes a request.
 *
 * What this does NOT prove: that Supabase's own GoTrue issues the claims we expect.
 * That is covered separately by the live checks in docs/TESTING.md §6.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS_DIR = new URL('../../supabase/migrations/', import.meta.url).pathname;
const SEED_DIR = new URL('../../supabase/seed/', import.meta.url).pathname;

export interface TestDb {
  readonly pg: PGlite;
  /** Runs SQL as a signed-in user, with RLS applied exactly as PostgREST would. */
  asUser<T = Record<string, unknown>>(userId: string, sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs SQL as a signed-out visitor. */
  asAnon<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs SQL with RLS bypassed, for arranging fixtures and for admin paths. */
  /** The owner connection with no wrapping transaction, as the operational scripts use it. */
  readonly raw: Pick<PGlite, 'query'>;
  asService<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * Recreates the parts of the Supabase-managed schema that our migrations depend on.
 * Kept minimal and explicit so it is obvious what is real and what is a stand-in.
 */
const SUPABASE_PRELUDE = `
create role anon          nologin;
create role authenticated nologin;
create role service_role  nologin bypassrls;

create schema if not exists auth;
create schema if not exists storage;

create table auth.users (
  id                  uuid primary key,
  email               text unique,
  -- Supabase sets this when the address is proven, and leaves it null until
  -- then. app_claim_invitation requires it (migration 0011), so the column must
  -- exist here or that check is untested. Deliberately NOT defaulted to now():
  -- a fixture must opt in to a confirmed address, so the unconfirmed case is
  -- the one you get by accident.
  email_confirmed_at  timestamptz,
  raw_user_meta_data  jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now()
);

-- Identical in behaviour to Supabase's auth.uid(): the subject claim of the
-- verified JWT, or null when there is no session.
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

create or replace function auth.role()
returns text
language sql
stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon');
$$;

create table storage.buckets (
  id                 text primary key,
  name               text not null,
  public             boolean not null default false,
  file_size_limit    bigint,
  allowed_mime_types text[]
);

create table storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text not null references storage.buckets (id),
  name       text not null,
  owner      uuid,
  created_at timestamptz not null default now()
);
alter table storage.objects enable row level security;

grant usage on schema public, auth, storage to anon, authenticated, service_role;
grant select on auth.users to authenticated;
grant all on auth.users to service_role;
grant all on storage.objects, storage.buckets to authenticated, service_role;
`;

/*
 * NOTE: there is deliberately no simulated grant block here any more.
 *
 * This harness used to grant SELECT/INSERT/UPDATE/DELETE to `authenticated` on
 * every table, on the assumption that PostgREST or Supabase would have done so.
 * Supabase does not: its default privileges give only REFERENCES, TRIGGER and
 * TRUNCATE. The invented grants made every test pass while the real database
 * refused every query with "permission denied", and the gap was only found by
 * connecting to a live project.
 *
 * Privileges now come from `supabase/migrations/0010_grants.sql` like everything
 * else, so a test exercises the same privilege model production has.
 */

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/**
 * The seed files define `app_seed_catalog()` and `app_seed_demo_teacher()`; they do
 * not insert anything by themselves. Loading them here means the tests arrange their
 * fixtures with the same code the bootstrap script runs in production.
 */
export function seedFiles(): string[] {
  return readdirSync(SEED_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

export async function createTestDb(): Promise<TestDb> {
  const pg = new PGlite();
  await pg.exec(SUPABASE_PRELUDE);

  for (const file of migrationFiles()) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    try {
      await pg.exec(sql);
    } catch (error) {
      throw new Error(`migration ${file} failed`, { cause: error });
    }
  }

  for (const file of seedFiles()) {
    const sql = readFileSync(join(SEED_DIR, file), 'utf8');
    try {
      await pg.exec(sql);
    } catch (error) {
      throw new Error(`seed ${file} failed`, { cause: error });
    }
  }

  // Privileges come from migration 0010, which has already run above.

  /**
   * One request, run the way PostgREST runs it: set the role, set the JWT claim,
   * execute, then reset. Wrapped in a transaction so a failure cannot leave the
   * session stuck in a role and silently change the next test's identity.
   */
  const run = async <T>(
    role: string,
    userId: string | null,
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    await pg.exec('begin');
    try {
      await pg.query('select set_config($1, $2, true)', [
        'request.jwt.claim.sub',
        userId ?? '',
      ]);
      await pg.query('select set_config($1, $2, true)', ['request.jwt.claim.role', role]);
      await pg.exec(`set local role ${role}`);
      const result = await pg.query<T>(sql, params);
      await pg.exec('commit');
      return result.rows;
    } catch (error) {
      await pg.exec('rollback');
      throw error;
    }
  };

  return {
    pg,
    asUser: <T>(userId: string, sql: string, params?: unknown[]) =>
      run<T>('authenticated', userId, sql, params),
    asAnon: <T>(sql: string, params?: unknown[]) => run<T>('anon', null, sql, params),
    asService: <T>(sql: string, params?: unknown[]) => run<T>('service_role', null, sql, params),
    raw: pg,
    close: () => pg.close(),
  };
}

/** True when a query was refused by RLS or by a grant, rather than failing otherwise. */
export function isPermissionDenied(error: unknown): boolean {
  const message = (error as Error)?.message ?? '';
  return (
    /permission denied/i.test(message) ||
    /violates row-level security/i.test(message) ||
    /new row violates/i.test(message)
  );
}
