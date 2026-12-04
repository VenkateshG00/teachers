#!/usr/bin/env node
/**
 * Restores a backup into a database.
 *
 * The brief requires recovery to be VERIFIED into a separate test environment
 * rather than merely documented, so this is built to be run for real:
 *
 *   DATABASE_URL=<test project> node scripts/restore.mjs --from backups/<stamp> --yes
 *
 * Safety, because the usual mistake is pointing a restore at production:
 *   - it refuses to run without --yes,
 *   - it refuses a target that already holds workspaces unless --force is given,
 *   - everything happens in ONE transaction, so a failure leaves the target
 *     exactly as it was.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { loadEnvFile, requireEnv, connect } from './lib/env.mjs';
import { TABLES } from './lib/tables.mjs';

loadEnvFile();

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 ? process.argv[index + 1] : undefined;
}

const from = argValue('from');
const confirmed = process.argv.includes('--yes');
const force = process.argv.includes('--force');

if (!from) {
  console.error('Usage: node scripts/restore.mjs --from backups/<timestamp> --yes');
  process.exit(1);
}
if (!existsSync(join(from, 'manifest.json'))) {
  console.error(`No manifest.json in ${from}. Is that a backup directory?`);
  process.exit(1);
}
if (!confirmed) {
  console.error('Refusing to restore without --yes. This replaces the target database contents.');
  process.exit(1);
}

const databaseUrl = requireEnv('DATABASE_URL');
const manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8'));

console.log(`\nRestoring the backup taken at ${manifest.takenAt}`);
console.log(`Target: ${databaseUrl.replace(/:[^:@]+@/, ':****@')}\n`);

const client = await connect(pg, databaseUrl);

try {
  const { rows: existing } = await client.query('select count(*)::int as n from workspaces');
  if (existing[0].n > 0 && !force) {
    console.error(
      `The target already holds ${existing[0].n} workspace(s).\n` +
        'Restoring would replace them. Re-run with --force only if that is genuinely intended.\n',
    );
    process.exit(1);
  }

  /*
   * Which columns the database generates and will NOT accept a value for.
   *
   * `audit_events.id` is `bigint generated always as identity` (migration
   * 0005), and Postgres rejects an explicit value for such a column outright:
   * "cannot insert a non-DEFAULT value into column". So a restore of any
   * backup containing audit rows failed at that table -- and production had
   * twenty of them. The round-trip test did not catch it because the seeded
   * fixture has no audit rows, so the table was skipped as empty: a test that
   * passed because there was nothing to restore.
   *
   * Found by taking a real production backup and restoring it into a database
   * rebuilt from the migrations, which is the one thing the test suite cannot
   * do for itself.
   */
  const identity = new Map();
  {
    const { rows: generated } = await client.query(
      `select table_name, column_name
         from information_schema.columns
        where table_schema = 'public'
          and is_identity = 'YES'
          and identity_generation = 'ALWAYS'`,
    );
    for (const row of generated) {
      if (!identity.has(row.table_name)) identity.set(row.table_name, []);
      identity.get(row.table_name).push(row.column_name);
    }
  }

  await client.query('begin');

  // Children first, so foreign keys never block the clear. This is also what
  // makes a restore safe on a project where recreating the authentication
  // accounts has already fired `app_handle_new_user` and created a profile row
  // per user (migration 0001): those rows are cleared here before the backup's
  // own profiles go in, so the restore does not collide with them.
  for (const table of [...TABLES].reverse()) {
    await client.query(`delete from ${table}`);
  }

  let restored = 0;
  for (const table of TABLES) {
    const path = join(from, `${table}.json`);
    if (!existsSync(path)) {
      console.warn(`  ${table.padEnd(24)} missing from the backup, skipped`);
      continue;
    }

    const rows = JSON.parse(readFileSync(path, 'utf8'));
    if (rows.length === 0) {
      console.log(`  ${table.padEnd(24)} 0 rows`);
      continue;
    }

    const columns = Object.keys(rows[0]);
    const quoted = columns.map((c) => `"${c}"`).join(', ');

    // Parameterised, in batches. Values never enter the SQL text.
    const BATCH = 200;
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      const values = [];
      const tuples = batch.map((row, rowIndex) => {
        const placeholders = columns.map((column, colIndex) => {
          const value = row[column];
          values.push(value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
          return `$${rowIndex * columns.length + colIndex + 1}`;
        });
        return `(${placeholders.join(', ')})`;
      });
      /*
       * `overriding system value` ONLY where the table actually has a
       * GENERATED ALWAYS column: on any other table Postgres rejects the
       * clause itself. A backup restores the original ids on purpose --
       * audit_events.id is referenced by nothing, but an id that changed under
       * a restore would silently rewrite the audit trail's order.
       */
      const overriding = identity.has(table) ? ' overriding system value' : '';
      await client.query(
        `insert into ${table} (${quoted})${overriding} values ${tuples.join(', ')}`,
        values,
      );
    }

    restored += rows.length;
    console.log(`  ${table.padEnd(24)} ${rows.length} rows`);
  }

  /*
   * Move each identity sequence past the restored rows.
   *
   * Without this the sequence still starts at 1 while the table holds id 20,
   * so the FIRST audit event written after a recovery collides with a restored
   * one and the insert fails. The failure would arrive hours after the restore
   * looked successful, which is the worst time to discover it.
   */
  for (const [table, columns] of identity) {
    if (!TABLES.includes(table)) continue;
    for (const column of columns) {
      /*
       * `setval`, not `alter table ... restart with`. The ALTER needs
       * OWNERSHIP of the table; setval needs only rights on the sequence. A
       * restore may well be run with a role that is not the owner -- and
       * failing there, after every row is already in, would leave a database
       * that looks restored and rejects the next write.
       */
      await client.query(
        `select setval(
           pg_get_serial_sequence($1, $2),
           (select coalesce(max("${column}"), 0) + 1 from ${table}),
           false
         )`,
        [table, column],
      );
    }
  }

  await client.query('commit');

  console.log(`\nRestored ${restored} rows.`);
  console.log('\nNow verify, rather than assuming:');
  console.log('  - sign in as a teacher and open a lesson,');
  console.log('  - check the timetable shows the expected week,');
  console.log('  - confirm attachments resolve (storage objects restore separately).\n');
} catch (error) {
  await client.query('rollback').catch(() => undefined);
  console.error(`\nRestore failed and was rolled back: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await client.end();
}
