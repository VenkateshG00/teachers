#!/usr/bin/env node
/**
 * Backs up the database, the sign-in accounts and the attachment files.
 *
 * A free Supabase project has NO automatic backups, so this is the only copy
 * that exists. It is deliberately a plain, inspectable JSON export rather than a
 * `pg_dump` archive: `pg_dump` must match the server's major version and is
 * often not installed on a school laptop, whereas this runs anywhere Node does
 * and can be read in a text editor if the worst happens.
 *
 *   node scripts/backup.mjs                     # writes ./backups/<timestamp>/
 *   node scripts/backup.mjs --out /path/to/dir
 *
 * Attachment bytes need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Anything
 * that could not be saved is listed and the script exits non-zero. A file you
 * know is gone can be accepted by name: --accept-missing=<storage_path>[,...]
 *
 * The output contains real teaching data. Treat a backup like the database
 * itself: encrypt it before it leaves the machine. docs/BACKUP_RESTORE.md §3
 * covers the encryption command and the MEGA copy.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { loadEnvFile, requireEnv, connect } from './lib/env.mjs';
import { TABLES, EPHEMERAL_TABLES } from './lib/tables.mjs';
import { exportTable, FORMAT_VERSION } from './lib/dump.mjs';
import { exportAccounts } from './lib/accounts.mjs';
import { applyAccepted, downloadObjects, parseAcceptMissing } from './lib/storage.mjs';
import { checkServiceKey, parseDatabaseUrl, serviceOrigin } from './lib/target.mjs';
import { privateDir, privateWrite } from './lib/private-files.mjs';

loadEnvFile();
// Anything created without an explicit mode is private too.
process.umask(0o077);


function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 ? process.argv[index + 1] : fallback;
}

const databaseUrl = requireEnv('DATABASE_URL');
let acceptMissing;
try {
  acceptMissing = parseAcceptMissing(process.argv.slice(2));
  parseDatabaseUrl(databaseUrl);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const supabaseUrl = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = join(argValue('out', 'backups'), stamp);
privateDir(outDir);

const client = await connect(pg, databaseUrl);
const summary = {
  formatVersion: FORMAT_VERSION,
  takenAt: new Date().toISOString(),
  tables: {},
  storage: null,
  accounts: null,
  complete: false,
};
const problems = [];

try {
  console.log(`Backing up to ${outDir}\n`);

  // One snapshot, so a write during the backup cannot leave a child without its parent.
  await client.query('begin isolation level repeatable read read only');
  for (const table of TABLES) {
    const rows = await exportTable(client, table);
    privateWrite(join(outDir, `${table}.json`), JSON.stringify(rows, null, 2));
    summary.tables[table] = rows.length;
    console.log(`  ${table.padEnd(24)} ${rows.length} rows`);
  }

  // Last in the snapshot: if it fails, every table is already on disk.
  try {
    const accounts = await exportAccounts(client);
    privateWrite(join(outDir, 'accounts.json'), JSON.stringify(accounts, null, 2));
    summary.accounts = accounts.length;
    console.log(`  ${'sign-in accounts'.padEnd(24)} ${accounts.length}`);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    problems.push(`sign-in accounts were NOT saved: ${error.message}`);
  }

  const files = JSON.parse(readFileSync(join(outDir, 'attachments.json'), 'utf8'));
  if (files.length > 0 && (!supabaseUrl || !serviceKey)) {
    summary.storage = { expected: files.length, downloaded: 0, failed: [] };
    problems.push(
      `${files.length} attachment file(s) were NOT saved: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY`,
    );
  } else {
    // A bad URL or key fails each file below, and the manifest is still written.
    let url = '';
    let key = '';
    try {
      if (files.length > 0) {
        url = serviceOrigin(supabaseUrl);
        key = checkServiceKey(serviceKey);
      }
    } catch (error) {
      url = '';
      problems.push(error.message);
    }
    const result = await downloadObjects({ rows: files, url, key, dir: outDir });
    const { accepted, failed, unused } = applyAccepted(result.failed, acceptMissing);
    const downloaded = result.downloaded.length;
    summary.storage = { expected: files.length, downloaded, accepted, failed };
    console.log(`  ${'attachment files'.padEnd(24)} ${downloaded} of ${files.length}`);
    for (const { path } of accepted) {
      console.warn(`  WARNING: NOT saved, accepted as missing: ${path}`);
    }
    for (const { path, reason } of failed) {
      problems.push(`attachment file NOT saved: ${path} (${reason})`);
    }
    for (const path of unused) {
      problems.push(`--accept-missing names a path that did not fail: ${path}`);
    }
  }
  summary.complete = problems.length === 0;

  summary.excluded = EPHEMERAL_TABLES;
  summary.schemaMigrations = (
    await client.query('select name, applied_at from schema_migrations order by name')
  ).rows;

  privateWrite(join(outDir, 'manifest.json'), JSON.stringify(summary, null, 2));

  const total = Object.values(summary.tables).reduce((a, b) => a + b, 0);
  console.log(`\nBacked up ${total} rows across ${TABLES.length} tables.`);
  if (problems.length > 0) {
    console.error(`\nBACKUP INCOMPLETE. ${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  }
  console.log('\nNext: prove it restores before relying on it —');
  console.log(`  DATABASE_URL=<test-project> node scripts/restore.mjs --from ${outDir} --yes\n`);
} finally {
  await client.end();
}
