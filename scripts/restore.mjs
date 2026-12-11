#!/usr/bin/env node
/**
 * Restores a backup into a database.
 *
 * The brief requires recovery to be VERIFIED into a separate test environment
 * rather than merely documented, so this is built to be run for real:
 *
 *   DATABASE_URL=<test project> node scripts/restore.mjs --from backups/<stamp> --yes
 *
 * For a NEW project, also recreate the sign-in accounts and upload the files,
 * with that project's SUPABASE_SERVICE_ROLE_KEY exported:
 *
 *   ... --create-accounts --upload-attachments --supabase-url https://<ref>.supabase.co
 *
 * Safety, because the usual mistake is pointing a restore at production:
 *   - it never reads .env.local, so the target is always one you named,
 *   - it refuses to run without --yes,
 *   - it refuses a target that already holds workspaces unless --force is given,
 *   - it refuses to upload into a bucket that holds anything unless
 *     --allow-non-empty-bucket is given, and never overwrites a file,
 *   - the database is replaced in ONE transaction, so a failure there leaves
 *     its tables as they were. Accounts and files are outside that transaction,
 *     and creating an account writes rows of its own (migration 0001).
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { connect } from './lib/env.mjs';
import { importTables } from './lib/dump.mjs';
import { createAccounts } from './lib/accounts.mjs';
import { bucketIsEmpty, uploadObjects } from './lib/storage.mjs';
import { describeTarget, parseRestoreArgs } from './lib/target.mjs';
import { describeFailure } from './lib/restore-report.mjs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  options = parseRestoreArgs(process.argv.slice(2), process.env);
} catch (error) {
  fail(error.message);
}
const { from, databaseUrl, force, supabase } = options;

if (!existsSync(join(from, 'manifest.json'))) {
  fail(`No manifest.json in ${from}. Is that a backup directory?`);
}
const read = (name) => {
  const path = join(from, `${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
};
const manifest = read('manifest');
const accounts = options.createAccounts ? read('accounts') : null;
if (options.createAccounts && !accounts) {
  fail('This backup has no accounts.json, so --create-accounts has nothing to work from.');
}
let files = options.uploadAttachments ? read('attachments') : null;
if (options.uploadAttachments && !files) fail('This backup has no attachments.json.');
// Only what the operator accepted as missing when the backup was taken.
const accepted = new Set((manifest.storage?.accepted ?? []).map((f) => f.path));
if (files) files = files.filter((row) => !accepted.has(row.storage_path));

console.log(`\nRestoring the backup taken at ${manifest.takenAt}`);
console.log(`Target: ${describeTarget(databaseUrl)}\n`);
if (manifest.complete === false) {
  console.warn('WARNING: the backup was recorded as INCOMPLETE. See storage in manifest.json.\n');
}

const client = await connect(pg, databaseUrl);
let accountAttempts = 0;
let tablesRestored = false;

try {
  const { rows: existing } = await client.query('select count(*)::int as n from workspaces');
  if (existing[0].n > 0 && !force) {
    console.error(
      `The target already holds ${existing[0].n} workspace(s).\n` +
        'Restoring would replace them. Re-run with --force only if that is genuinely intended.\n',
    );
    process.exit(1);
  }

  // A target behind the backup would silently lose the newer columns.
  const applied = new Set(
    (await client.query('select name from schema_migrations')).rows.map((r) => r.name),
  );
  const missing = (manifest.schemaMigrations ?? []).filter((m) => !applied.has(m.name));
  if (missing.length > 0) {
    throw new Error(
      `the target is missing ${missing.map((m) => m.name).join(', ')}. Run npm run db:migrate first`,
    );
  }

  // Checked before anything is changed.
  if (options.uploadAttachments && !options.allowNonEmptyBucket) {
    if (!(await bucketIsEmpty(supabase))) {
      throw new Error(
        'the target attachments bucket is not empty. Re-run with --allow-non-empty-bucket ' +
          'to add only the missing files',
      );
    }
  }

  // Before the tables: every owner column references an account.
  if (accounts) {
    const result = await createAccounts({
      accounts,
      ...supabase,
      onAttempt: () => (accountAttempts += 1),
    });
    console.log(`  accounts: ${result.created.length} created, ${result.existing.length} already there`);
    for (const { id, reason } of result.failed) console.error(`  account ${id}: ${reason}`);
    if (result.failed.length > 0) {
      throw new Error(`${result.failed.length} account(s) could not be recreated`);
    }
  }

  const restored = await importTables(
    client,
    read,
    (table, count, dropped) => {
      if (dropped) console.warn(`  ${table.padEnd(24)} no longer has: ${dropped.join(', ')}`);
      else if (count === null) console.warn(`  ${table.padEnd(24)} missing from the backup, skipped`);
      else console.log(`  ${table.padEnd(24)} ${count} rows`);
    },
  );

  tablesRestored = true;
  console.log(`\nRestored ${restored} rows.`);
  console.log('\nNow verify, rather than assuming:');
  console.log('  - sign in as a teacher and open a lesson,');
  console.log('  - check the timetable shows the expected week,');
  console.log('  - open an attachment.\n');

  if (files) {
    const result = await uploadObjects({ rows: files, dir: from, ...supabase });
    console.log(`Files: ${result.uploaded.length} uploaded, ${result.existing.length} already there.`);
    for (const { path, reason } of result.failed) console.error(`  NOT uploaded: ${path} (${reason})`);
    if (result.failed.length > 0) {
      console.error(`\nThe database is restored but ${result.failed.length} file(s) are not.\n`);
      process.exitCode = 1;
    }
  } else {
    console.log('Attachment files were not uploaded (--upload-attachments).\n');
  }
} catch (error) {
  const state = { reason: error.message, accountAttempts, tablesRestored };
  console.error(`\n${describeFailure(state)}\n`);
  process.exitCode = 1;
} finally {
  await client.end();
}
