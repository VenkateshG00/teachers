/**
 * Which deployment a restore writes to. Pure, so the refusals are testable
 * without a database.
 *
 * Nothing here reads a file. `.env.local` holds PRODUCTION on the owner's
 * laptop, so a restore that fell back to it turned a forgotten export plus
 * `--force` into the loss of the live school's data.
 */

function flagValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}

/**
 * A connection string whose printed host is the host `pg` will dial. The
 * messages never quote it: it carries the password.
 */
export function parseDatabaseUrl(value) {
  const unusable = new Error(
    'DATABASE_URL is not a usable postgresql:// URL. Percent-encode special characters in the password.',
  );
  let url;
  try {
    url = new URL(value);
  } catch {
    throw unusable;
  }
  // An unencoded / ? or # in a password moves part of it into the path or query.
  if (
    !/^postgres(ql)?:$/.test(url.protocol) ||
    !url.hostname ||
    `${url.pathname}${url.search}${url.hash}`.includes('@')
  ) {
    throw unusable;
  }
  // `pg` lets these query parameters replace what the URL appears to name.
  for (const name of ['host', 'hostaddr', 'port', 'user']) {
    if (url.searchParams.has(name)) {
      throw new Error(`DATABASE_URL must not carry a "${name}" query parameter`);
    }
  }
  return url;
}

/** Host, port and database only: no user, password or query. */
export function describeTarget(databaseUrl) {
  const url = parseDatabaseUrl(databaseUrl);
  return `${url.host}${url.pathname}`;
}

/**
 * The key goes into HTTP headers. A stray newline or quote makes `fetch` throw
 * an error that repeats the whole header, so refuse it first, without echoing it.
 */
export function checkServiceKey(value) {
  const key = value?.trim() ?? '';
  if (!/^[A-Za-z0-9._-]+$/.test(key)) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is missing or holds characters no key has');
  }
  return key;
}

/** The Supabase project ref a connection string names, or null. */
export function databaseProjectRef(databaseUrl) {
  try {
    const url = new URL(databaseUrl);
    const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(url.hostname);
    if (direct) return direct[1];
    const pooled = /^postgres\.([a-z0-9]+)$/.exec(decodeURIComponent(url.username));
    return pooled ? pooled[1] : null;
  } catch {
    return null;
  }
}

/** An origin the service-role key may be sent to: https, or this machine. */
export function serviceOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('the Supabase URL is not a valid URL');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) throw new Error('the Supabase URL must be https');
  return url.origin;
}

export function parseRestoreArgs(argv, env) {
  const from = flagValue(argv, 'from');
  if (!from) {
    throw new Error('Usage: node scripts/restore.mjs --from backups/<timestamp> --yes');
  }
  if (!argv.includes('--yes')) {
    throw new Error('Refusing to restore without --yes. This replaces the target database contents.');
  }

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      'Missing DATABASE_URL. Name the target explicitly; restore never reads .env.local:\n' +
        '  DATABASE_URL=<target> node scripts/restore.mjs --from <dir> --yes',
    );
  }

  parseDatabaseUrl(databaseUrl);

  const options = {
    from,
    databaseUrl,
    force: argv.includes('--force'),
    createAccounts: argv.includes('--create-accounts'),
    uploadAttachments: argv.includes('--upload-attachments'),
    allowNonEmptyBucket: argv.includes('--allow-non-empty-bucket'),
    supabase: null,
  };

  if (!options.createAccounts && !options.uploadAttachments) return options;

  // A flag and never the environment: it has to be typed for THIS restore.
  const given = flagValue(argv, 'supabase-url');
  if (!given) {
    throw new Error('--create-accounts and --upload-attachments need --supabase-url <target URL>');
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY. Export the TARGET project's key.");
  }
  const key = checkServiceKey(env.SUPABASE_SERVICE_ROLE_KEY);

  const url = serviceOrigin(given);
  const hosted = /^([a-z0-9]+)\.supabase\.co$/.exec(new URL(url).hostname);
  const databaseRef = databaseProjectRef(databaseUrl);
  if ((hosted && databaseRef !== hosted[1]) || (!hosted && databaseRef)) {
    throw new Error(
      '--supabase-url and DATABASE_URL do not name the same project. Nothing was changed.',
    );
  }
  options.supabase = { url, key };
  return options;
}
