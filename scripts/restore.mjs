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

  await client.query('begin');

  // Children first, so foreign keys never block the clear.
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
      await client.query(`insert into ${table} (${quoted}) values ${tuples.join(', ')}`, values);
    }

    restored += rows.length;
    console.log(`  ${table.padEnd(24)} ${rows.length} rows`);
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
