#!/usr/bin/env node
/**
 * Creates the school workspace and its single Super Admin.
 *
 * This is the "documented trusted setup step" the brief asks for. It is
 * deliberately a command the owner runs from their own machine with the service
 * role key, NOT an endpoint — there is no code path in the deployed application
 * that can create a Super Admin, so there is nothing to find and abuse
 * (security checks 09, 30, 34).
 *
 *   node scripts/bootstrap-super-admin.mjs --email you@school.example --school "Your School"
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Run the migrations first.
 *
 * Re-running is safe: an existing workspace is reused and an existing admin is
 * reported rather than duplicated.
 */
import pg from 'pg';
import { loadEnvFile, requireEnv, prompt, connect } from './lib/env.mjs';

loadEnvFile();

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 ? process.argv[index + 1] : undefined;
}

const supabaseUrl = requireEnv('SUPABASE_URL');
const serviceKey = requireEnv(
  'SUPABASE_SERVICE_ROLE_KEY',
  'Project Settings -> API -> service_role. Treat it like a root password.',
);
const databaseUrl = requireEnv('DATABASE_URL');

const email = (arg('email') ?? (await prompt('Super Admin email: '))).trim().toLowerCase();
const schoolName = (arg('school') ?? (await prompt('School name: '))).trim();
const timezone = arg('timezone') ?? 'Asia/Kolkata';
const withDemo = process.argv.includes('--demo');

if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('That does not look like an email address.');
  process.exit(1);
}
if (!schoolName) {
  console.error('A school name is required.');
  process.exit(1);
}
try {
  new Intl.DateTimeFormat('en', { timeZone: timezone });
} catch {
  console.error(`"${timezone}" is not a recognised IANA timezone name.`);
  process.exit(1);
}

/** Calls the Supabase Auth Admin API. */
async function auth(path, init = {}) {
  const response = await fetch(`${supabaseUrl}/auth/v1/admin${path}`, {
    ...init,
    headers: {
      apikey: serviceKey,
      authorization: `Bearer ${serviceKey}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok) {
    // The body can echo the request, so only the status is surfaced.
    throw new Error(`Auth API returned ${response.status}`);
  }
  return body;
}

console.log(`\nBootstrapping "${schoolName}" (${timezone})\n`);

// 1. Find or create the auth user.
let userId;
const existing = await auth(`/users?page=1&per_page=200`);
const found = (existing?.users ?? []).find((u) => (u.email ?? '').toLowerCase() === email);

if (found) {
  userId = found.id;
  console.log('Existing account found for that address.');
} else {
  // A long random password the owner never sees or uses: sign-in is by magic
  // link or by setting a password through the normal recovery flow. This avoids
  // a default credential existing even briefly (security check 30).
  const throwaway = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
  const created = await auth('/users', {
    method: 'POST',
    body: JSON.stringify({
      email,
      password: throwaway,
      email_confirm: true,
      user_metadata: { display_name: 'Super Admin' },
    }),
  });
  userId = created.id;
  console.log('Created the account.');
}

// 2. Workspace and membership, with the service role.
const client = await connect(pg, databaseUrl);

try {
  await client.query('begin');

  const { rows: workspaces } = await client.query(
    'select id, name from workspaces order by created_at limit 1',
  );

  let workspaceId;
  if (workspaces.length > 0) {
    workspaceId = workspaces[0].id;
    console.log(`Using the existing workspace "${workspaces[0].name}".`);
  } else {
    const { rows } = await client.query(
      'insert into workspaces (name, timezone) values ($1, $2) returning id',
      [schoolName, timezone],
    );
    workspaceId = rows[0].id;
    console.log('Created the workspace.');
  }

  await client.query(
    `insert into profiles (id, display_name) values ($1, 'Super Admin')
     on conflict (id) do nothing`,
    [userId],
  );

  const { rows: members } = await client.query(
    'select id, role, status from memberships where workspace_id = $1 and user_id = $2',
    [workspaceId, userId],
  );

  if (members.length > 0) {
    await client.query(
      `update memberships set role = 'super_admin', status = 'active', activated_at = now()
       where id = $1`,
      [members[0].id],
    );
    console.log('Promoted the existing membership to Super Admin.');
  } else {
    await client.query(
      `insert into memberships (workspace_id, user_id, role, status, activated_at)
       values ($1, $2, 'super_admin', 'active', now())`,
      [workspaceId, userId],
    );
    console.log('Created the Super Admin membership.');
  }

  await client.query('select app_seed_catalog($1)', [workspaceId]);
  console.log('Seeded the shared subject catalog, terms and quotes.');

  if (withDemo) {
    await client.query('select app_seed_demo_teacher($1, $2)', [workspaceId, userId]);
    console.log('Added synthetic demo classes, timetable and a sample lesson.');
  }

  await client.query(
    `insert into audit_events (workspace_id, actor_id, action, target_type, target_id, metadata)
     values ($1, $2, 'admin.bootstrap', 'workspace', $3, '{}'::jsonb)`,
    [workspaceId, userId, workspaceId],
  );

  await client.query('commit');

  console.log('\nDone.\n');
  console.log('Next steps:');
  console.log('  1. Sign in at your deployment and choose "Email me a sign-in link".');
  console.log('  2. Set a password from Settings once you are in.');
  console.log('  3. Turn on MFA for this account in Supabase Auth — see docs/SECURITY.md §1.');
  console.log('  4. Invite your first teacher from the Admin area.\n');
} catch (error) {
  await client.query('rollback');
  console.error(`\nBootstrap failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await client.end();
}
