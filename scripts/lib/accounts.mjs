/**
 * Sign-in accounts. Only id, address and whether it was confirmed leave the
 * database: no password hash and no token, so a stolen backup signs nobody in.
 */
import { request } from './request.mjs';

export async function exportAccounts(client) {
  const { rows } = await client.query(
    `select id::text as id, email, email_confirmed_at is not null as "emailConfirmed"
       from auth.users order by id`,
  );
  return rows;
}

/**
 * Recreates accounts under their original ids, which every owner column
 * references. `admin/users` sends no email, and no password is set.
 */
export async function createAccounts({
  accounts,
  url,
  key,
  fetch = globalThis.fetch,
  onAttempt = () => {},
}) {
  const created = [];
  const existing = [];
  const failed = [];
  const call = (path, init = {}) =>
    request(fetch, `${url}/auth/v1/admin/users${path}`, {
      ...init,
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

  for (const { id, email, emailConfirmed } of accounts) {
    if (!email) {
      failed.push({ id, reason: 'no email address' });
      continue;
    }
    const found = await call(`/${encodeURIComponent(id)}`);
    if (found.ok) {
      if (same((await found.json()).email, email)) existing.push(id);
      else failed.push({ id, reason: 'this id already belongs to a different address' });
      continue;
    }
    if (found.status !== 404) {
      failed.push({ id, reason: `lookup returned ${found.status}` });
      continue;
    }

    // Before the request: one that times out may still have created the account.
    onAttempt();
    const response = await call('', {
      method: 'POST',
      body: JSON.stringify({ id, email, email_confirm: emailConfirmed === true }),
    });
    if (!response.ok) {
      failed.push({ id, reason: `create returned ${response.status}` });
      continue;
    }
    const made = await response.json();
    if (made.id !== id) {
      // This server ignores `id`. Remove the stray account and make no more.
      const removed = await call(`/${encodeURIComponent(made.id)}`, { method: 'DELETE' });
      throw new Error(
        'the Auth API ignored the requested id, so accounts cannot be recreated this way' +
          (removed.ok ? '' : `. Delete the stray account ${made.id} by hand`),
      );
    }
    created.push(id);
  }
  return { created, existing, failed };
}
