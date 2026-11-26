/**
 * Shared helpers for the operational scripts.
 *
 * Secrets are read from the environment or a local .env file and are NEVER
 * printed, including in error messages (security checks 11, 35). A failure says
 * which variable is missing, not what it contained.
 */
import { readFileSync, existsSync } from 'node:fs';

/** Loads .env into process.env without overwriting anything already set. */
export function loadEnvFile(path = '.env') {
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

/** A Postgres client configured for Supabase. */
export async function connect(pg, connectionString) {
  const client = new pg.Client({
    connectionString,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  return client;
}
