#!/usr/bin/env node
/**
 * Applies the SQL migrations, and optionally the seed functions, to a Postgres
 * database.
 *
 * Migrations are tracked in a `schema_migrations` table so re-running is safe:
 * a file that has already been applied is skipped. Each file runs inside its own
 * transaction, so a failure leaves the database on the last good migration
 * rather than half-way through a broken one.
 *
 *   node scripts/db-migrate.mjs            # apply pending migrations
 *   node scripts/db-migrate.mjs --seed     # also load the seed functions
 *   node scripts/db-migrate.mjs --dry-run  # list what would run
 *
 * Needs DATABASE_URL — the Supabase connection string from
 * Project Settings -> Database -> Connection string -> URI.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { loadEnvFile, requireEnv } from './lib/env.mjs';

loadEnvFile();

const DRY_RUN = process.argv.includes('--dry-run');
const WITH_SEED = process.argv.includes('--seed');
const connectionString = requireEnv(
  'DATABASE_URL',
  'Find it in Supabase under Project Settings -> Database -> Connection string.',
);

const client = new pg.Client({
  connectionString,
  // Supabase requires TLS. The CA is not pinned here because the pooler
  // presents a certificate chain that varies by region; the connection is still
  // encrypted. Documented in docs/OPERATIONS.md.
  ssl: { rejectUnauthorized: false },
});

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function filesIn(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

/**
 * Connection failures are the most common thing to go wrong here — a wrong
 * password, the transaction pooler instead of the session pooler, or a project
 * that has been paused for inactivity. A raw stack trace tells an operator
 * nothing, so each case gets a specific message.
 */
try {
  await client.connect();
} catch (error) {
  const code = error?.code ?? '';
  console.error('\nCould not connect to the database.\n');

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    console.error('  The host in DATABASE_URL could not be resolved.');
    console.error('  Check the hostname, and that the project still exists.');
  } else if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
    console.error('  Nothing answered at that host and port.');
    console.error('  A free Supabase project pauses after about a week of');
    console.error('  inactivity — check the dashboard and restore it if so.');
  } else if (/password authentication failed/i.test(error?.message ?? '')) {
    console.error('  The password was rejected.');
    console.error('  Project Settings -> Database -> Reset database password.');
  } else if (/Tenant or user not found/i.test(error?.message ?? '')) {
    console.error('  The pooler did not recognise that user.');
    console.error('  The username should look like postgres.<project-ref>.');
  } else {
    console.error(`  ${error?.message ?? String(error)}`);
  }

  console.error('\n  Use the SESSION pooler on port 5432, not the transaction');
  console.error('  pooler on 6543: migrations create types and policies, which');
  console.error('  the transaction pooler cannot run.\n');
  process.exit(1);
}

try {
  await client.query(`
    create table if not exists schema_migrations (
      name        text primary key,
      checksum    text not null,
      applied_at  timestamptz not null default now()
    );
  `);

  const { rows: applied } = await client.query('select name, checksum from schema_migrations');
  const appliedByName = new Map(applied.map((r) => [r.name, r.checksum]));

  const pending = [];
  for (const file of filesIn('supabase/migrations')) {
    const checksum = sha256(file.sql);
    const previous = appliedByName.get(file.name);

    if (previous === undefined) {
      pending.push({ ...file, checksum });
      continue;
    }
    if (previous !== checksum) {
      // An applied migration that has since been edited means the database and
      // the repository disagree. Refuse rather than guess which is right.
      console.error(
        `\n${file.name} has changed since it was applied.\n` +
          'Migrations are immutable once applied. Add a new migration instead.\n',
      );
      process.exit(1);
    }
  }

  if (pending.length === 0) {
    console.log('No pending migrations.');
  } else {
    console.log(`${pending.length} pending migration(s):`);
    for (const file of pending) console.log(`  ${file.name}`);
  }

  if (DRY_RUN) {
    console.log('\nDry run — nothing was applied.');
  } else {
    for (const file of pending) {
      process.stdout.write(`Applying ${file.name}… `);
      await client.query('begin');
      try {
        await client.query(file.sql);
        await client.query('insert into schema_migrations (name, checksum) values ($1, $2)', [
          file.name,
          file.checksum,
        ]);
        await client.query('commit');
        console.log('done');
      } catch (error) {
        await client.query('rollback');
        console.log('FAILED');
        console.error(`\n${file.name}: ${error.message}\n`);
        process.exit(1);
      }
    }
  }

  if (WITH_SEED && !DRY_RUN) {
    // The seed files define functions; they insert nothing by themselves, so
    // re-running them is always safe.
    for (const file of filesIn('supabase/seed')) {
      process.stdout.write(`Loading ${file.name}… `);
      await client.query(file.sql);
      console.log('done');
    }
    console.log('\nSeed functions loaded. Call them from the bootstrap script.');
  }

  console.log('\nMigration complete.');
} finally {
  await client.end();
}
