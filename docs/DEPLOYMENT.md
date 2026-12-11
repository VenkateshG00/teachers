# Deployment

Who this is for: the school owner or administrator who will run LessonWell. You need
to be comfortable running commands in a terminal. You do not need to read the
application code.

Operating budget is strictly zero. Every service used here has a free plan, and
billing must never be enabled on any of them. There is no paid fallback anywhere in
this system, by design.

## Status of this document (as at 2026-11-27)

> Where this says nothing is deployed it is out of date: [STATUS.md](STATUS.md)
> records what is live. The 2026-12-11 changes are not deployed.

1. `npm run verify` (lint, typecheck, 149 tests, production build) exits 0 on the
   development machine this project was built on.
2. **No deployment to Cloudflare has been performed, and no Supabase project has
   been connected.** Every step below that needs live credentials is therefore
   **UNVERIFIED** and is marked as owner-run. The commands are taken directly from
   the scripts and configuration in this repository, so the flags are real, but the
   outcome of running them against live services has not been observed by anyone.
3. **Upgrading an existing installation: run `npm run db:migrate` first, then
   `npm run deploy`.** The Worker calls functions that migration `0040` creates, so
   deploying it first breaks reminders. Migrations `0038`–`0040` have been exercised by
   the automated tests; this document records no run of them against a live project.
   Before deploying, confirm in Supabase that new sign-ups and auto-confirm are off, and
   check for memberships already claimed by unconfirmed accounts (`0039` does not touch
   them):

   ```sql
   select m.id, m.status, u.email from memberships m
     join auth.users u on u.id = m.user_id
    where u.email_confirmed_at is null;
   ```

   After the upgrade, each teacher needs one sign-in with a connection before the app can
   start offline on their device.

---

## 1. What you are deploying

| Piece | Where it runs | Free plan |
| --- | --- | --- |
| The React PWA (the app teachers open) | Served as static assets by the Cloudflare Worker | Cloudflare Workers free plan |
| The `/api` surface and the 15-minute reminder sweep | The same Cloudflare Worker | Cloudflare Workers free plan |
| Database, authentication, private file storage | Supabase | Supabase free plan |
| AI lesson drafting (optional) | Groq (as `wrangler.jsonc` is set) or Google Gemini, called only from the Worker | The provider's free tier |

One origin serves both the app and `/api`. This is deliberate: it removes
cross-origin configuration entirely and gives the eventual Android package a single
host to verify against (see `docs/APK_PACKAGING.md`).

---

## 2. Before you start

1. Install Node.js 22.12.0 or later. `package.json` declares
   `"engines": { "node": ">=22.12.0" }`. Check it:

   ```bash
   node --version
   ```

2. Create the accounts you will need. All three are free sign-ups:
   - a Cloudflare account (for Workers),
   - a Supabase account (for the database, authentication and storage),
   - a Google AI Studio account, only if you want AI drafting (see
     `docs/AI_PROVIDER.md`).

3. Clone or copy this repository to the machine you will deploy from, then:

   ```bash
   cd /path/to/Teachers_Saas
   npm install
   ```

4. Prove the checked-out code is sound before you touch any live service:

   ```bash
   npm run verify
   ```

   This runs `npm run lint`, `npm run typecheck`, `npm run test` and `npm run build`
   in that order and needs no credentials. It must exit 0. If it does not, stop and
   resolve that first; do not deploy a tree that fails verification.

---

## 3. Local development

You can run the whole application on your own machine with no Cloudflare deployment
at all. You still need a Supabase project (section 4) for anything beyond the sign-in
screen.

1. Copy the two example files. Both targets are ignored by git.

   ```bash
   cp .dev.vars.example .dev.vars
   cp .env.example .env
   ```

2. Edit `.dev.vars` and fill in the Supabase values. `.dev.vars` is what
   `wrangler dev` reads for the Worker's secrets. Leave the AI keys and the
   three `VAPID_*` values empty for now; the matching features simply stay switched
   off (see section 8).

3. Start the two processes in **two separate terminals**:

   ```bash
   npm run dev
   ```

   ```bash
   npm run dev:worker
   ```

   - `npm run dev` runs Vite on port 5173 and serves the React app.
   - `npm run dev:worker` runs `wrangler dev`, which serves the Worker on port 8787.
   - `vite.config.ts` proxies `/api` from 5173 to `http://127.0.0.1:8787`, so the
     browser sees the same single origin it will see in production. Open
     **http://localhost:5173** — not 8787.

4. To check the production bundle instead of the dev server:

   ```bash
   npm run build
   npm run preview
   ```

   `npm run preview` is `wrangler dev --local`, which serves the built
   `dist/client` through the real Worker code.

### Why `npm run build` has two stages

`npm run build` is `npm run build:client` followed by `npm run build:sw`.

The second stage, `scripts/build-sw.mjs`, exists to prevent a specific silent
failure. `vite-plugin-pwa` builds the service worker in a pass that runs *before* the
client assets are written, so the precache manifest it injects lists only the files
copied from `public/` — the icons and the web manifest — and **not** `index.html`,
the JavaScript bundle or the CSS. That is exactly the app shell the PWA needs in
order to open offline. The plugin reports this as a glob warning, not an error, so it
would ship quietly.

`scripts/build-sw.mjs` runs after `dist/client` is complete: it bundles
`src/sw.ts`, injects the real manifest with `workbox-build`, and then **asserts** that
`index.html`, a `.js` file and a `.css` file are all present and that at least three
files were precached. If any of that is untrue it prints the reason and exits
non-zero, failing the build. If you ever see `build-sw: the precache manifest is
missing …`, the offline app shell is broken — do not deploy; the build is telling you
the truth.

---

## 4. Create the Supabase project

**Owner-run. Not yet performed.**

1. In the Supabase dashboard, create a new project. Choose the region closest to the
   school. Record the database password you set — you will not be shown it again.
2. Note the **limit of two active projects** on the free plan. You need a second one
   later to test restores (`docs/BACKUP_RESTORE.md` section 6), so do not create
   throwaway projects.
3. **Do not enable billing.** There is no paid tier in this project's budget.
4. Collect four values. Keep them somewhere safe; you will paste them into commands
   below but never into a file in this repository.

   | Value | Where to find it in Supabase |
   | --- | --- |
   | Project URL | Project Settings → API → Project URL |
   | Publishable (anon) key | Project Settings → API → Project API keys → `anon` / publishable |
   | Service role key | Project Settings → API → Project API keys → `service_role` |
   | Database connection string | Project Settings → Database → Connection string → URI |

5. The service role key bypasses all row-level security. Treat it exactly as you
   would the database root password. It belongs in two places only: a Cloudflare
   Worker secret, and the shell session in which you run the operational scripts.

**A note on the connection string (unverified):** the scripts connect with the `pg`
driver over TLS. If the direct connection does not resolve from your machine — the
free plan's direct host can be IPv6-only — use the session-mode pooler URI that the
same Supabase page offers instead. The migration script uses explicit
`begin`/`commit` blocks, so a *session*-mode pooler works; a transaction-mode pooler
may not. Which of these applies to your network has not been tested.

---

## 5. Apply the database migrations

The migration script reads `DATABASE_URL` from the environment, or from `.env.local` in
the project root if it is present (`scripts/lib/env.mjs`). The restore script reads the
environment only. Never put it in `.env`, which is public and ships in the browser
bundle. **Export the database URL in your shell for the length of the session:**

```bash
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
```

1. See what would run, without changing anything:

   ```bash
   node scripts/db-migrate.mjs --dry-run
   ```

   Or through npm, noting the `--` that passes the flag through:

   ```bash
   npm run db:migrate -- --dry-run
   ```

2. Apply the migrations:

   ```bash
   npm run db:migrate
   ```

   What the script does:
   - creates a `schema_migrations` table (name, checksum, applied_at) if it is not
     there already;
   - applies every `.sql` file in `supabase/migrations/` in filename order that is
     not already recorded;
   - runs **each file in its own transaction**, so a failure leaves the database on
     the last good migration rather than half-way through a broken one;
   - records a SHA-256 checksum of each file it applies;
   - **refuses to continue, with exit code 1, if a file that was already applied has
     since been edited.** The message is `<file> has changed since it was applied.`
     This is not a fault to work around: it means the database and the repository
     disagree. The fix is always a new migration file, never an edit to an old one.

   Re-running the command when nothing is pending prints `No pending migrations.`
   and is harmless.

3. Load the seed functions. **This step is required, not optional** — the Super
   Admin bootstrap in `docs/SUPER_ADMIN_BOOTSTRAP.md` calls `app_seed_catalog()`,
   which is defined by these files:

   ```bash
   npm run db:seed
   ```

   That is `node scripts/db-migrate.mjs --seed`: it applies any pending migrations
   first, then loads every file in `supabase/seed/`. The seed files only define
   functions — they insert nothing by themselves — so running this more than once is
   safe.

4. Confirm the private attachments bucket exists. `supabase/migrations/0007_storage.sql`
   creates a bucket named `attachments` that is **private** (`public = false`), caps
   each file at 5 MB, and accepts only `application/pdf`, `image/png`, `image/jpeg`
   and `image/webp`. In Supabase Studio, Storage should list `attachments` and it must
   not be marked public. Nothing in the application ever produces a public file URL;
   downloads are short-lived signed URLs minted by the Worker.

---

## 6. Generate the Web Push keys (optional)

Morning reminders stay switched off until all three VAPID values are set. If you do
not want reminders yet, skip this section; everything else works.

```bash
node scripts/generate-vapid-keys.mjs
```

The script prints a freshly generated P-256 key pair once and keeps no copy:

- `VAPID_PUBLIC_KEY` — safe to expose; the browser needs it.
- `VAPID_PRIVATE_KEY` — secret. Put it straight into
  `wrangler secret put VAPID_PRIVATE_KEY`. Do not save it to a file, paste it into a
  chat, or commit it.
- `VAPID_SUBJECT` — a `mailto:` or `https:` contact address for your school. The
  script prints a placeholder; replace it with a real address you monitor.

Set all three in the same sitting. If you lose the private key you must generate a
new pair, and every existing browser subscription becomes useless and has to be
re-created by each teacher.

---

## 7. Set the Worker secrets

**Owner-run. Not yet performed.**

1. Authenticate Wrangler against your Cloudflare account. This opens a browser:

   ```bash
   npx wrangler login
   ```

2. Set each secret. Each command prompts for the value and does not echo it. Nothing
   is written to any file in the repository.

   ```bash
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_ANON_KEY
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put SUPABASE_JWT_SECRET     # legacy HS256 projects only
   npx wrangler secret put GROQ_API_KEY
   npx wrangler secret put GROQ_API_KEY_FALLBACK   # optional second key
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put AI_KEY_SECRET           # teachers' own AI keys
   npx wrangler secret put VAPID_PUBLIC_KEY
   npx wrangler secret put VAPID_PRIVATE_KEY
   npx wrangler secret put VAPID_SUBJECT
   ```

   This is every secret in `worker/env.ts`; the comment in `wrangler.jsonc` names fewer.
   `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are required.
   The rest are optional and each feature stays off until it is configured. Set the AI
   key that matches `AI_PROVIDER`.

   **`AI_KEY_SECRET`** (at least 16 characters, for example `openssl rand -base64 32`)
   seals each teacher's own provider key before it is stored. **It is not in any backup:
   keep your own copy.** If it is lost or changed, stored teacher keys cannot be opened
   and each teacher must enter theirs again.

3. Check which secrets exist (names only — values are never retrievable):

   ```bash
   npx wrangler secret list
   ```

4. To remove one:

   ```bash
   npx wrangler secret delete GEMINI_API_KEY
   ```

---

## 8. Capability flags: a feature stays off until it is fully configured

`worker/env.ts` derives three capability flags from the secrets actually present,
once per request. No route asks "is the key set?"; each asks for a capability. The
effect is that a half-configured service is treated uniformly as off rather than
failing at the moment a teacher uses it.

| Capability | True when | What is unavailable when false |
| --- | --- | --- |
| `database` | `SUPABASE_URL` and `SUPABASE_ANON_KEY` are both non-empty | Everything. Every `/api` route except `/api/health` and `/api/config` returns `feature_not_configured`. |
| `ai` | The key for the selected provider (`GROQ_API_KEY` or `GEMINI_API_KEY`) is non-empty **and** `AI_ENABLED` is not the string `false` | AI drafting, section rewriting, quiz generation, translation. Planning, manual editing, Class Mode and saved lessons all keep working. |
| `push` | **All three** of `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are non-empty | Morning reminders. The scheduled sweep still runs its housekeeping; it just skips sending. |

Setting `AI_ENABLED` to `false` in `wrangler.jsonc` is the documented kill switch. It
is the right move on the day the free provider quota runs out and you would rather
teachers saw the manual editor than an error. See `docs/AI_PROVIDER.md` section 5.

---

## 9. Deploy

Apply any pending migrations first (`npm run db:migrate`, section 5), then:

```bash
npm run deploy
```

That is `npm run verify && wrangler deploy`: it refuses to deploy a tree that fails
lint, typecheck, tests or the build. Use it as the normal path.

If verification has already passed in this session and you only want to re-upload:

```bash
npx wrangler deploy
```

What `wrangler.jsonc` configures, and what it means for you:

1. `main` is `worker/index.ts` — the Worker handles both the app and the API.
2. The `assets` binding serves `./dist/client` with
   `not_found_handling: "single-page-application"`, so a deep link such as
   `/planner/2026-01-12` returns `index.html` and the client routes it.
3. `run_worker_first: ["/api/*"]` makes `/api` reach the Worker even though an asset
   route could otherwise shadow it. Without this, the API would be invisible.
4. `triggers.crons` is `*/15 * * * *` — the reminder sweep runs every 15 minutes.
   The handler decides, per workspace and in that workspace's own timezone, whether
   a reminder is due. See `docs/OPERATIONS.md` section 6.
5. `observability.enabled` is true with `head_sampling_rate: 1`, so all requests are
   sampled into Workers logs.

---

## 9a. Tell Supabase the app's URL

**Do this whenever the hostname changes, including the very first deploy.** It is
easy to miss, because missing it does not break *your* sign-in.

Invitations and the office's **Reset password** are sent by the Worker with no return
address, so Supabase uses the **Site URL**. A teacher's own sign-in link and reset link
send the browser's own origin as the return address:

```ts
// src/lib/auth.ts
emailRedirectTo: `${window.location.origin}/`,
```

Supabase refuses any redirect that is not on its allowlist. So if the allowlist
still names an old hostname:

- **password sign-in keeps working** — it never redirects, and the Super Admin
  uses it, so the owner's own login looks healthy;
- **every emailed link can lead to the wrong place** — invitations and resets follow
  the old Site URL, and sign-in links are not redirected to the new host.

That asymmetry is the trap: the person most likely to test the site is the one
person who cannot see the breakage.

In the Supabase dashboard, **Authentication → URL Configuration**:

| Field | Value |
|---|---|
| Site URL | `https://<your-worker-host>` |
| Redirect URLs | `https://<your-worker-host>/**` |

Keep `http://localhost:5173/**` in Redirect URLs as well, or local development
loses magic-link sign-in.

### If you change the workers.dev account subdomain

The hostname is `<worker-name>.<account-subdomain>.workers.dev`. The Cloudflare
API refuses to change the account subdomain (`10036 — Account already has an
associated subdomain`); it is **Workers & Pages → Overview → Change subdomain**
in the dashboard, and the name must be globally free.

Afterwards:

- the deployed URL follows **with no redeploy**, as long as the Worker's `name`
  already matches the first label;
- the old hostname stops resolving at once;
- the new one fails TLS (`sslv3 alert handshake failure`) until Cloudflare issues
  a certificate for `*.<new-subdomain>.workers.dev`. That gap is expected — wait,
  do not reconfigure anything;
- update the Supabase URL configuration above, or invitations break.

---

## 10. Post-deploy checklist

**Owner-run. Not yet performed.** Replace `<your-worker-host>` with the hostname
Wrangler prints at the end of a successful deploy.

1. Health. This endpoint is unauthenticated on purpose, so an uptime check can use
   it, which is exactly why it reports no values — only whether each capability is
   configured.

   ```bash
   curl -s https://<your-worker-host>/api/health
   ```

   Expect `"status": "ok"` and a `capabilities` object. `"status": "unconfigured"`
   means the `database` capability is false — go back to section 7. In production,
   `configurationProblems` is a **count** of problems, not a list; a non-zero count
   with `status: "ok"` usually means `SUPABASE_SERVICE_ROLE_KEY` is missing, which
   disables the admin surface and the scheduled tasks.

2. Public configuration, which is what the browser reads before sign-in:

   ```bash
   curl -s https://<your-worker-host>/api/config
   ```

   It returns the app name, timezone, the Supabase URL, the publishable anon key, the
   capabilities and — only when push is fully configured — the VAPID **public** key.
   Every value here is public by design. If you ever see a service role key or a
   VAPID private key in this response, stop and treat it as an incident.

3. Open `https://<your-worker-host>/` in a browser. You should get the sign-in
   screen. There is no public registration: accounts exist by invitation only.

4. Confirm the scheduled trigger is registered: Cloudflare dashboard → Workers &
   Pages → `teachers` (the name in `wrangler.jsonc`) → Settings → Triggers. The cron `*/15 * * * *` should be
   listed. You can also watch it fire:

   ```bash
   npx wrangler tail
   ```

   Leave that running and look for a line with `"note":"reminder sweep"`.

5. Install the PWA on one device and confirm it opens with the network off. If it
   does not, the precache manifest is the first thing to check (section 3).

6. Create the school workspace and the Super Admin account. Follow
   `docs/SUPER_ADMIN_BOOTSTRAP.md` — there is no way to do this from inside the
   application.

7. Take a backup before you put any real teaching data in, and prove it restores.
   `docs/BACKUP_RESTORE.md` section 6 is required, not optional: the Supabase free
   plan has no automatic backups.

---

## 11. Every environment variable

"Where it is set" is the only place each value belongs. Nothing in this table should
ever appear in a second place.

| Name | Where it is set | Public or secret | What breaks without it |
| --- | --- | --- | --- |
| `APP_NAME` | `wrangler.jsonc` → `vars` | Public | Nothing breaks; the name falls back to `LessonWell` in the UI and in push notification titles. |
| `SCHOOL_TIMEZONE` | `wrangler.jsonc` → `vars` | Public | Falls back to `Asia/Kolkata`. Used for the AI quota day boundary. The reminder sweep uses each workspace's own stored timezone, not this. |
| `AI_PROVIDER` | `wrangler.jsonc` → `vars` | Public | Falls back to `gemini`. A value naming a provider that is not implemented makes every AI call return `feature_not_configured` — deliberately, rather than silently falling back to a different (possibly paid) provider. |
| `AI_MODEL` | `wrangler.jsonc` → `vars` | Public | Falls back to `gemini-3.5-flash-lite`. |
| `AI_ENABLED` | `wrangler.jsonc` → `vars` | Public | Absent means enabled. The exact string `false` is the kill switch and forces the `ai` capability off whatever else is configured. |
| `ENVIRONMENT` | `wrangler.jsonc` → `vars` | Public | Anything other than `development` is treated as production: debug logs are suppressed, exception details are not printed, and `/api/health` reports a problem count instead of a problem list. |
| `SUPABASE_URL` | Worker secret (`wrangler secret put`) | Returned by `/api/config`, so effectively public — but set it as a secret | Everything. `database` capability false; every authenticated route returns `feature_not_configured`. Must be `https`. |
| `SUPABASE_ANON_KEY` | Worker secret | Public value, set as a secret | Everything. `database` capability false, and the browser cannot build a Supabase client, so nobody can sign in. |
| `SUPABASE_SERVICE_ROLE_KEY` | Worker secret | **Secret. Bypasses all row-level security.** | The admin surface (invites, suspension, school settings), AI quota reservation, rate limiting, the reminder sweep and the housekeeping sweep. Ordinary teacher reads and writes continue, because those use the teacher's own token. |
| `AI_REASONING_EFFORT` | `wrangler.jsonc` → `vars` (optional) | Public | `low`, `medium` or `high`, for Groq reasoning models. Unset uses the provider default. |
| `GROQ_API_KEY` | Worker secret | **Secret** | AI, when `AI_PROVIDER` is `groq`. `ai` capability false; the rest of the app is unaffected. |
| `GROQ_API_KEY_FALLBACK` | Worker secret | **Secret** | Nothing; it is tried when the first Groq key fails. |
| `GEMINI_API_KEY` | Worker secret | **Secret** | AI, when `AI_PROVIDER` is `gemini`. |
| `AI_KEY_SECRET` | Worker secret | **Secret. Not in any backup.** | Teachers cannot add their own AI key, and stored keys cannot be opened. |
| `SUPABASE_JWT_SECRET` | Worker secret | **Secret** | Only legacy HS256 projects need it; without it their tokens are refused. |
| `VAPID_PUBLIC_KEY` | Worker secret | Public value, set as a secret | Push. `push` capability false unless all three VAPID values are present. |
| `VAPID_PRIVATE_KEY` | Worker secret | **Secret** | Push, as above. Losing it means generating a new pair and every teacher re-subscribing. |
| `VAPID_SUBJECT` | Worker secret | Public value, set as a secret | Push, as above. |
| `DATABASE_URL` | Your shell, only while running a script | **Secret. Contains the database password.** | `npm run db:migrate`, `npm run db:seed`, `npm run bootstrap:admin`, `npm run backup`, `npm run restore` (which never reads `.env.local`). The deployed Worker never uses it and must not have it as a secret. |
| `VITE_APP_NAME` | `.env`, read at build time by `vite.config.ts` | Public — ships in the bundle | Nothing breaks; the installed app's name falls back to `LessonWell`. |
| `VITE_APP_SHORT_NAME` | `.env`, read at build time by `vite.config.ts` | Public — ships in the bundle | Falls back to `VITE_APP_NAME`. |
| `VITE_SUPABASE_URL` | `.env` | Public | **Not a client variable, despite the prefix.** No client code reads it — the browser gets the Supabase URL and anon key from `GET /api/config` at runtime. It is read by `scripts/build-sw.mjs` as a fallback for `SUPABASE_URL`, to place the Supabase origin in the CSP `connect-src` of the generated `_headers`. Without that origin in the CSP, sign-in fails. Prefer exporting `SUPABASE_URL` for the build. |
| `VITE_SUPABASE_ANON_KEY` | — | — | **Removed.** It had no consumer anywhere in the tree, so it was dead config in a file headed "treat as public". The anon key reaches the browser from `/api/config`. |

---

## 12. Rules about secrets

1. **Never put a secret in `wrangler.jsonc`.** Everything in `vars` is plain text in
   the repository and in the deployed configuration. The secrets listed in section 7
   (from `worker/env.ts`) go through `wrangler secret put` instead.
2. **Never put a secret in `.env`.** `.env` feeds the **client build**, and
   everything in it is compiled into the JavaScript the browser downloads. A service
   role key there is a service role key published on the internet.
3. `.dev.vars` is for local Worker development only. It is git-ignored, it is never
   uploaded, and `wrangler deploy` does not read it. Production values come from
   `wrangler secret put`.
4. Do not commit `.env`, `.dev.vars`, `*.key`, `*.pem`, `*.keystore`, `*.jks` or
   anything under `backups/`. `.gitignore` already covers these; do not add
   exceptions.
5. The scripts are written never to print a secret, including in error messages. A
   failure says which variable is missing, not what it contained. Keep it that way:
   do not add `console.log` of an environment value when debugging, and do not paste
   command output containing a connection string into an issue or a chat.
6. If a secret is exposed, rotate it rather than hoping. Supabase can issue new API
   keys; Google AI Studio can revoke and reissue an API key; VAPID keys can be
   regenerated (at the cost of every teacher re-subscribing). Then
   `wrangler secret put` the new value and redeploy.

---

## 13. Related documents

- `docs/SUPER_ADMIN_BOOTSTRAP.md` — creating the workspace and the first admin.
- `docs/TEACHER_ONBOARDING.md` — inviting teachers, including when email delivery is
  not available.
- `docs/AI_PROVIDER.md` — the Gemini key, the real rate limits, the kill switch.
- `docs/OPERATIONS.md` — routine checks and what to do when something breaks.
- `docs/BACKUP_RESTORE.md` — the only backups that exist are the ones you take.
- `docs/APK_PACKAGING.md` — the future Android packaging step.
- `docs/SECURITY.md` — the security posture, including how secrets are handled.
- `docs/REFERENCES.md` — the prior art this design drew on.
