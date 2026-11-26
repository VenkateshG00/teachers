#!/usr/bin/env node
/**
 * Backs up the database and a manifest of owned storage objects.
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
 * The output contains real teaching data. Treat a backup like the database
 * itself: encrypt it before it leaves the machine. docs/BACKUP_RESTORE.md §3
 * covers the encryption command and the MEGA copy.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { loadEnvFile, requireEnv, connect } from './lib/env.mjs';
import { TABLES, EPHEMERAL_TABLES } from './lib/tables.mjs';

loadEnvFile();


function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 ? process.argv[index + 1] : fallback;
}

const databaseUrl = requireEnv('DATABASE_URL');
const supabaseUrl = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = join(argValue('out', 'backups'), stamp);
mkdirSync(outDir, { recursive: true });

const client = await connect(pg, databaseUrl);
const summary = { takenAt: new Date().toISOString(), tables: {}, storage: null };

try {
  console.log(`Backing up to ${outDir}\n`);

  for (const table of TABLES) {
    const { rows } = await client.query(`select * from ${table}`);
    writeFileSync(join(outDir, `${table}.json`), JSON.stringify(rows, null, 2));
    summary.tables[table] = rows.length;
    console.log(`  ${table.padEnd(24)} ${rows.length} rows`);
  }

  // A manifest of the private storage objects. The bytes are not pulled here
  // (docs/BACKUP_RESTORE.md §2 covers that), but without this list a restored
  // database would reference objects nobody knew to copy.
  if (supabaseUrl && serviceKey) {
    const response = await fetch(`${supabaseUrl}/storage/v1/object/list/attachments`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        authorization: `Bearer ${serviceKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prefix: '', limit: 10000, offset: 0 }),
    });
    if (response.ok) {
      const objects = await response.json();
      writeFileSync(join(outDir, 'storage-manifest.json'), JSON.stringify(objects, null, 2));
      summary.storage = Array.isArray(objects) ? objects.length : 0;
      console.log(`  ${'storage objects'.padEnd(24)} ${summary.storage} listed`);
    } else {
      console.warn(`  storage manifest unavailable (status ${response.status})`);
    }
  } else {
    console.warn('  storage manifest skipped: SUPABASE_URL or service key not set');
  }

  summary.excluded = EPHEMERAL_TABLES;
  summary.schemaMigrations = (
    await client.query('select name, applied_at from schema_migrations order by name')
  ).rows;

  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(summary, null, 2));

  const total = Object.values(summary.tables).reduce((a, b) => a + b, 0);
  console.log(`\nBacked up ${total} rows across ${TABLES.length} tables.`);
  console.log('\nNext: prove it restores before relying on it —');
  console.log(`  DATABASE_URL=<test-project> node scripts/restore.mjs --from ${outDir} --yes\n`);
} finally {
  await client.end();
}
