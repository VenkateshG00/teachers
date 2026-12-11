/**
 * Shared helpers for the operational scripts.
 *
 * Secrets are read from the environment or a local .env file and are NEVER
 * printed, including in error messages (security checks 11, 35). A failure says
 * which variable is missing, not what it contained.
 */
import { readFileSync, existsSync } from 'node:fs';

/**
 * Loads local script secrets into process.env without overwriting anything
 * already set.
 *
 * Deliberately `.env.local`, NOT `.env`. `.env` is the Vite client file, and
 * `.env.example` says in its first line that everything in it is public and
 * ships in the browser bundle. Defaulting the scripts to read secrets from the
 * same file invited someone to put a database password and a service-role key
 * into the one file documented as safe to expose.
 *
 * `.env.local` is git-ignored by the `.env.*` rule and is never read by Vite's
 * client build, so a secret there cannot reach the browser.
 */
export function loadEnvFile(path = '.env.local') {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function requireEnv(name, hint) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    console.error(`Missing ${name}.${hint ? ` ${hint}` : ''}`);
    process.exit(1);
  }
  return value.trim();
}

/** Masks a value for display. Never shows more than a short prefix. */
export function mask(value) {
  if (!value) return '(unset)';
  return `${value.slice(0, 4)}…${'*'.repeat(6)} (${value.length} chars)`;
}

export async function prompt(question) {
  process.stdout.write(question);
  return new Promise((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (data) => resolve(String(data).trim()));
  });
}

/**
 * A Postgres client configured for Supabase.
 *
 * Connection failures are explained rather than thrown as a raw stack trace:
 * a wrong password, the transaction pooler instead of the session pooler, and
 * a project paused for inactivity are the three things that actually go wrong,
 * and each needs a different response from the operator.
 */
export async function connect(pg, connectionString) {
  let client;
  try {
    client = new pg.Client({
      connectionString,
      ssl: { rejectUnauthorized: false },
    });
  } catch {
    // Uncaught, Node prints the error's `input`: the string with its password.
    console.error('\nDATABASE_URL could not be parsed.\n');
    process.exit(1);
  }

  try {
    await client.connect();
  } catch (error) {
    const code = error?.code ?? '';
    const message = error?.message ?? String(error);
    console.error('\nCould not connect to the database.\n');

    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      console.error('  The host could not be resolved. Check DATABASE_URL.');
    } else if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
      console.error('  Nothing answered. A free Supabase project pauses after');
      console.error('  about a week of inactivity — check the dashboard.');
    } else if (/password authentication failed/i.test(message)) {
      console.error('  The password was rejected. You can reset it under');
      console.error('  Project Settings -> Database.');
    } else if (/Tenant or user not found/i.test(message)) {
      console.error('  The pooler did not recognise that user. The username');
      console.error('  should look like postgres.<project-ref>.');
    } else {
      console.error(`  ${message}`);
    }

    console.error('\n  Use the SESSION pooler on port 5432, not 6543.\n');
    process.exit(1);
  }

  return client;
}
