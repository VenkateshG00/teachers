# Backup and restore

Who this is for: the school owner. This is the most important operational document in
the set, and the one with the least room for optimism.

**Verified 2026-11-26, with the caveat that free-plan terms change without notice:**
the Supabase free plan provides **no automatic backups**, pauses a project after
roughly **a week of inactivity**, keeps a paused project restorable for **90 days**,
and allows at most **2 active projects**. It offers roughly 1 GB of file storage and
5 GB of egress per month.

Two conclusions follow, and `scripts/backup.mjs` exists because of them:

1. **The only backups of your school's data are the ones you take.** Nobody else has
   a copy.
2. **A backup you have never restored is a belief, not a backup.** Section 6 is
   therefore required, not optional.

**Status (as at 2026-12-05):** partly performed, and it found a real defect.

- **A backup HAS now been taken from the live project**: 136 rows across 26 tables.
  That had never been done before.
- **It HAS been restored**, into a database rebuilt from `supabase/migrations`, with
  the authentication accounts recreated from `profiles.json` first. All 136 rows went
  in. So the dump is complete, the table order satisfies every foreign key with real
  data, and production's rows fit a schema built from the migration files — there is
  no drift between the live database and the migrations.
- **It has NOT been restored into a hosted Supabase project.** That step needs a
  second project, and it is the only way to exercise Supabase's own behaviour —
  the Auth API, storage, and the privileges a hosted project actually grants.

**What the drill found, which the test suite could not.** `audit_events.id` is
`bigint generated always as identity`, and Postgres refuses an explicit value for
such a column. `scripts/restore.mjs` inserted every column including `id`, so a
restore of any backup containing audit rows **failed outright at that table** —
production had twenty. The round-trip test did not catch it because the seeded
fixture writes no audit rows, so the table was skipped as empty: a test that passed
because there was nothing to restore. Fixed with `overriding system value`, plus a
`setval` so the sequence does not then collide with the restored ids on the next
write. `tests/integration/backup.test.ts` now covers the case, and fails without the
fix.

**Not verified against live services.** `docs/STATUS.md` records a backup taken from
production on 2026-12-10 restoring identically into a local database. The additions since
then — attachment files, `accounts.json`, `--create-accounts`, `--upload-attachments` —
have been run only by the automated tests, against PGlite with the Auth and Storage calls
stubbed. Neither has been restored into a hosted Supabase project.

**A note on recreating accounts.** Creating an authentication account fires
`app_handle_new_user`, which writes a profile row per user. That is harmless:
`restore.mjs` creates accounts first and then clears every table before inserting, so
those rows are gone before the backup's own profiles go in. Do not "fix" it by skipping
profiles.

---

## 1. What is backed up, and what is deliberately excluded

### Why a JSON export rather than `pg_dump`

`pg_dump` must match the server's major version and is frequently not installed on a
school laptop. This export runs anywhere Node runs, and — the point that matters at
three in the morning — the output can be opened and read in a text editor. A recovery
tool you cannot inspect is a recovery tool you cannot trust.

### Included: 26 tables, in dependency order

The list lives in `scripts/lib/tables.mjs`, and `scripts/backup.mjs`,
`scripts/restore.mjs` and the automated test all import **the same list**, so they
cannot disagree about what a backup contains.

```
workspaces, profiles, memberships, teacher_ai_keys, subjects, classes, terms,
syllabus_topics, schedule_slots, period_exceptions, calendar_days, extra_periods,
carry_forwards, lessons, quizzes, quiz_results, quiz_question_results, class_logs,
tasks, quotes, attachments, resources, resource_shares, push_subscriptions,
ai_usage, audit_events
```

**The order is load-bearing.** A restore inserts in this order and clears in reverse,
so a child row never arrives before its parent. Do not reorder that array.

### Excluded on purpose

| Table | Why it is excluded |
| --- | --- |
| `ai_requests` | Ephemeral, and it holds cached provider responses that would bloat the backup for no recovery value. |
| `rate_limits` | Rebuilt by normal operation within minutes. |
| `import_previews` | Expire by design. |
| `reminder_runs` | A deduplication ledger. Losing it means, at worst, one duplicate reminder. |
| `schema_migrations` | Recreated by `npm run db:migrate`. The backup's `manifest.json` records which migrations were applied at the time, for reference. |

The automated test asserts that **every durable table in the schema appears in the
list**. That is what stops a newly added table being quietly left out of backups until
the day someone needs it.

### Saved alongside the tables

1. **Sign-in accounts**, in `accounts.json`: each account's id, email address and
   whether it was confirmed. **No password hash and no token**, so a stolen backup
   signs nobody in.
2. **The attachment files themselves**, under `objects/`, one file per
   `storage_path` in `attachments.json`.

### Not in the backup, and you must keep it yourself

**`AI_KEY_SECRET`.** `teacher_ai_keys` holds each teacher's own provider key sealed
under this Worker secret, and the secret is in no backup. Keep a copy somewhere safe,
apart from the backups. Restoring into a deployment with the same secret keeps those
keys working. With a different or lost secret the rows restore but cannot be opened,
and each teacher has to enter their key again.

---

## 2. Taking a backup

### 2.1 The command

```bash
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
export SUPABASE_URL='https://<your-project-ref>.supabase.co'
export SUPABASE_SERVICE_ROLE_KEY='<your-service-role-key>'

npm run backup
```

To write somewhere other than `./backups`:

```bash
node scripts/backup.mjs --out /Volumes/BackupDisk/lessonwell
```

`--out` names a **parent** directory; the script always creates a timestamped
subdirectory inside it, so successive backups never overwrite each other. Unlike the
restore, the backup also reads these values from `.env.local` if they are not already
set.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are needed to download the attachment
files. **A backup that could not save everything says `BACKUP INCOMPLETE`, lists each
problem and exits non-zero** — a missing key, a file that would not download, or
accounts that could not be read. The tables are still written, and `manifest.json`
records `"complete": false`.

If a file is genuinely gone and you accept that, name its exact storage path:

```bash
node scripts/backup.mjs --accept-missing=<storage_path>[,<storage_path>...]
```

The file is recorded as accepted rather than failed. Nothing is inferred: a named path
that did not fail is itself reported as a problem.

The downloads count against the 5 GB monthly egress allowance, and every backup fetches
every file again.

### 2.2 What you get

```
backups/2026-11-27T09-15-02-331Z/
├── workspaces.json            one file per table, pretty-printed JSON arrays
├── profiles.json
├── …                          (26 in total)
├── accounts.json              sign-in accounts: id, email, confirmed or not
├── objects/                   the attachment files, under their storage paths
└── manifest.json              formatVersion, takenAt, row counts, files expected /
                               downloaded / accepted / failed, account count, complete,
                               excluded tables and the applied migrations
```

The folders are created readable by their owner only (`0700`, files `0600`). The tables
and accounts are read in one database snapshot.

The script prints a row count per table as it goes, then the total. Read those
numbers. A table you know has content showing 0 rows is the cheapest fault you will
ever catch.

`backups/` is git-ignored, as are `*.dump` and `*.sql.gz`. **The output contains real
teaching data, uploaded files and real email addresses. Treat a backup exactly as you
treat the database itself.**

### Backups taken before 10 December 2026 (format 1)

Format 1 let the database driver turn every `date` into an instant: a backup made
on an India-time machine holds 12 January as `2026-01-11T18:30:00.000Z`. Restoring
one with the **old** script put every date a day early. Today's `restore.mjs`
repairs this by rounding to the nearest UTC midnight, so restore old backups only
with the current script.

Limits:

- The repair is right for a backup machine anywhere from UTC-12 to just under
  UTC+12. East of that it is a day out.
- Format 1 kept timestamps to the millisecond, not the microsecond.
- Columns dropped since the backup are skipped and listed. NVIDIA rows in
  `teacher_ai_keys` are discarded.
- The target must have every migration the backup was taken with.
- If an old project ever held overlapping timetable slots (before migration 0025),
  the restore rolls back; the slots must be corrected in the JSON first.

Format 2 (`manifest.json` has `formatVersion: 2`) has Postgres write and read every
value, so it round-trips exactly. User triggers are switched off inside the restore
transaction so rows come back as they were; foreign keys still apply.
The restore connection must own the tables and bypass row-level security, as
Supabase's `postgres` role is expected to; if it cannot, the restore rolls back.

A format 1 backup has no `accounts.json`, so `--create-accounts` refuses it (section
4.3). It has no `objects/` folder either: `--upload-attachments` can send only files you
copied into `objects/<storage_path>` yourself at the time.

---

## 3. Encrypting the backup before it leaves the machine, and the MEGA copy

A backup directory holds, unencrypted, every lesson, every uploaded file, every
teacher's email address and the whole audit log. **Nothing leaves the machine unencrypted — not to
cloud storage, not to a USB stick, not to email.**

### 3.1 With `openssl` (already installed on macOS and Linux)

Encrypt. The command prompts for a passphrase and does not take it from the command
line, so it does not end up in your shell history:

```bash
STAMP=2026-11-27T09-15-02-331Z

tar -czf - "backups/$STAMP" \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -salt \
      -out "lessonwell-$STAMP.tar.gz.enc"
```

Verify, immediately, that it decrypts — before deleting anything:

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 \
    -in "lessonwell-$STAMP.tar.gz.enc" \
  | tar -tzf - | head
```

Decrypt for real, into a fresh directory:

```bash
mkdir -p restore-work
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 \
    -in "lessonwell-$STAMP.tar.gz.enc" \
  | tar -xzf - -C restore-work
```

### 3.2 Or with `age` (simpler and harder to misuse)

```bash
brew install age        # or: apt install age
```

Passphrase mode, if you would rather remember one thing:

```bash
tar -czf - "backups/$STAMP" | age -p -o "lessonwell-$STAMP.tar.gz.age"
age -d "lessonwell-$STAMP.tar.gz.age" | tar -xzf - -C restore-work
```

Key mode, which lets you encrypt without the passphrase being present:

```bash
mkdir -p ~/.config/lessonwell
age-keygen -o ~/.config/lessonwell/backup-key.txt   # prints the public key; keep the file safe
chmod 600 ~/.config/lessonwell/backup-key.txt

tar -czf - "backups/$STAMP" | age -r age1<your-public-key> -o "lessonwell-$STAMP.tar.gz.age"
age -d -i ~/.config/lessonwell/backup-key.txt "lessonwell-$STAMP.tar.gz.age" | tar -xzf - -C restore-work
```

With key mode, **the private key file is now as valuable as the backup.** Back it up
somewhere that is not the same place as the archives.

### 3.3 The passphrase

1. Use a long passphrase you have not used anywhere else.
2. Write it down **on paper** and keep it somewhere physically secure, or put it in a
   password manager that is not protected by the same Google account as anything else
   in this system.
3. **Never store the passphrase in MEGA, in this repository, in the Supabase
   dashboard, or in the same email account that receives the sign-in links.**
4. There is no recovery. Lose the passphrase and the encrypted archive is noise.

### 3.4 The MEGA copy

MEGA's free plan is enough for years of these archives. Via the web interface, create
a folder such as `lessonwell-backups` and upload the `.enc` or `.age` file.

With MEGAcmd, if you prefer the terminal (**owner-run, unverified**):

```bash
mega-login <your-mega-email>
mega-mkdir /lessonwell-backups
mega-put "lessonwell-$STAMP.tar.gz.enc" /lessonwell-backups/
mega-ls /lessonwell-backups
mega-logout
```

Rules for the off-site copy:

1. Upload the **encrypted** file only. Never the directory, never the `.tar.gz`.
2. Keep at least one copy somewhere that is not MEGA and not the laptop — an external
   disk kept at the school is enough. Two copies in two places, one of them offline.
3. Suggested retention: the last four weekly backups, the last six monthly ones, and
   one from the end of each term kept indefinitely. Delete nothing until a newer
   backup has been **restore-tested**.
4. Note the date of the newest backup somewhere you can see without opening MEGA. A
   backup you think is a week old and is actually three months old is the usual
   version of this failure.

---

## 4. Restoring

### 4.1 The command

```bash
export DATABASE_URL='<the TARGET database connection string>'

node scripts/restore.mjs --from backups/2026-11-27T09-15-02-331Z --yes
```

Or through npm:

```bash
npm run restore -- --from backups/2026-11-27T09-15-02-331Z --yes
```

**The restore never reads `.env.local`.** On the owner's laptop that file may name
production, so `DATABASE_URL` must be set in the shell, naming the target. The target
needs every migration the backup was taken with: run `npm run db:migrate` against it
first.

### 4.2 Flags and safety behaviour

| Flag | Behaviour |
| --- | --- |
| `--from <dir>` | Required. The backup directory. If it contains no `manifest.json` the script exits with `No manifest.json in <dir>. Is that a backup directory?` |
| `--yes` | Required. Without it: `Refusing to restore without --yes. This replaces the target database contents.` |
| `--force` | Required **only** when the target already contains workspaces. Without it the script reports how many it found and refuses. |
| `--create-accounts` | Recreates the sign-in accounts from `accounts.json` before the tables. |
| `--upload-attachments` | Uploads the files in `objects/` after the tables. |
| `--allow-non-empty-bucket` | Lets the upload run when the target `attachments` bucket already holds something; only missing files are added. |
| `--supabase-url <url>` | Required with `--create-accounts` or `--upload-attachments`, along with the **target's** `SUPABASE_SERVICE_ROLE_KEY` exported. It is never taken from the environment. |

Because the usual mistake is pointing a restore at production, the script is built to
make that hard:

1. It will not run without `--yes`, and prints the target's host and database name,
   never the user or password.
2. It refuses a non-empty target — any database with at least one row in
   `workspaces` — unless `--force` is also given.
3. It refuses a `--supabase-url` that does not name the same project as `DATABASE_URL`.
4. It checks the target's migrations, and that the bucket is empty, before changing
   anything. It never overwrites a stored file.
5. **The tables are replaced in one transaction.** All 26 are cleared in reverse
   dependency order and inserted in forward order; a failure rolls the tables back.
   Accounts and files are **outside** that transaction, and the failure message says
   what was left behind.
6. A table file missing from the backup is reported (`missing from the backup,
   skipped`) rather than silently ignored.
7. A backup recorded as incomplete restores with a warning.

`--force` **deletes every row in all 26 tables before inserting.** There is no merge
mode and no partial restore. If the target holds data you care about, back **it** up
first.

### 4.3 The authentication accounts

`profiles.id`, `memberships.user_id` and every `owner_id` in the schema are **foreign
keys to `auth.users(id)`**.

Restoring **back into the same project** (after an accidental deletion, say) needs
nothing extra, because the accounts are still there.

Restoring into a **new or test** project needs the accounts recreated under their
original ids:

```bash
export DATABASE_URL='<the TARGET database connection string>'
export SUPABASE_SERVICE_ROLE_KEY='<the TARGET service role key>'

node scripts/restore.mjs --from backups/<stamp> --yes \
  --create-accounts --upload-attachments --supabase-url https://<target-ref>.supabase.co
```

Without `--create-accounts` the tables fail on foreign keys and roll back.

- Accounts are created through the Auth Admin API with the original id, **no password
  and no email sent**. If the server ignores the id, the script removes the stray
  account and stops. Whether your project's Auth version accepts the id is
  **unverified**.
- An account that already exists under the same id and address is left alone.
- Nobody's password survives a backup. Everyone needs a new one: after the restore, use
  **Reset password** in the staff list, or set one in Supabase Studio.
- Created accounts stay even if the table restore then fails. Running the restore again
  reuses them.

### 4.4 After a restore

The script prints the checks itself, and they are the right ones:

1. Sign in as a teacher and open a lesson.
2. Check the timetable shows the expected week.
3. Open an attachment.

Add two more:

4. Compare the row counts the restore printed against `manifest.json` from the
   backup. They should match table for table.
5. Run `npm run db:migrate` against the restored database. On a target you migrated
   before restoring, this should simply print `No pending migrations.`

---

## 5. Restoring the storage objects

`--upload-attachments` (section 4.2) uploads each file to its original path
(`<workspace>/<owner>/<attachment>`), with the content type recorded in
`attachments.json`, so the row that references it finds it.

1. The `attachments` bucket must exist, which means `npm run db:migrate` has already
   applied `supabase/migrations/0007_storage.sql`. Confirm in Supabase Studio that the
   bucket exists and is **not public**.
2. Files accepted as missing when the backup was taken are skipped.
3. Uploads run after the tables are committed. If any fail, the script lists them and
   exits non-zero; the database is already restored. Run it again with `--force` and
   `--allow-non-empty-bucket` to add the missing ones — note that `--force` replaces the
   tables again.
4. Verify through the application, not through Studio: sign in as the owning teacher
   and open an attachment. That exercises the signed-URL path and the storage
   policies, which is what teachers actually use.

---

## 6. Verifying recovery into a separate test Supabase project (required)

**This is required, not optional.** A restore has one chance to work, under pressure,
on a day you did not choose. The only way to know it works is to have done it.

Do this once before the system holds real data, and again monthly thereafter.

1. **Create a second Supabase project.** Call it something unmistakable such as
   `lessonwell-restore-test`. Remember the free plan allows **2 active projects**, so
   this uses your second slot — that is what it is for. Do not enable billing.
2. **Apply the schema** to the test project, using **its** connection string:

   ```bash
   export DATABASE_URL='<the TEST project connection string>'
   npm run db:migrate
   npm run db:seed
   ```

3. **Take a fresh backup of production**, in a separate terminal, with production's
   credentials — and double-check which terminal is which before every command in
   this section:

   ```bash
   export DATABASE_URL='<the PRODUCTION connection string>'
   export SUPABASE_URL='https://<production-ref>.supabase.co'
   export SUPABASE_SERVICE_ROLE_KEY='<production service role key>'
   npm run backup
   ```

4. **Restore into the test project**, with the test project's connection string and
   key, using the command in section 4.3. Add `--force` if the test project already
   holds a previous test restore (the seed alone does not create a workspace).
5. **Compare the counts.** The per-table figures printed by the restore must match
   `manifest.json` in the backup directory, and the files uploaded must match
   `storage.downloaded`.
6. **Point a Worker at the test project and use the application.** Either deploy a
   second Worker, or — simpler and sufficient — run locally with `.dev.vars`
   containing the **test** project's URL and keys:

   ```bash
   npm run dev
   npm run dev:worker
   ```

   Then confirm, as a teacher rather than as a database administrator:
   1. sign in (set a password for the account in Studio first);
   2. **Today** shows the expected periods for the expected weekday;
   3. open a lesson saved before the backup and check its sections are complete;
   4. open an attachment and confirm the file is the right file;
   5. open a quiz and its results;
   6. the Admin roster shows the right teachers with the right statuses;
   7. the audit log is present.
7. **Write down how long the whole thing took.** That number is your real recovery
   time, and it is the only honest answer when someone asks how long a disaster
   would last.
8. **Clean up deliberately.** Either keep the test project as a standing rehearsal
   target, or delete it to free the second project slot. Do not leave a test project
   holding a full copy of real teaching data and then forget it exists — it has the
   same data and may have weaker credentials.

Record the date of each successful verification, here as well, with anything that
behaved differently. An unverified backup chain older than a month should be treated as
untested.

---

## 7. What the automated tests prove, and what they do not

`tests/integration/backup.test.ts` and `tests/unit/backup-restore.test.ts` run as part
of `npm run test` and therefore as part of `npm run verify`.

### They prove

1. **The table list matches the schema.** Every name in `TABLES` exists as a real
   table, and every durable table in the schema appears in `TABLES` — so a newly
   added table cannot be quietly left out of backups.
2. **The ordering is correct.** It clears in reverse order and re-inserts in forward
   order against real Postgres, so a child inserted before its parent would fail on a
   foreign key and fail the test.
3. **Value fidelity through the JSON round trip** — `jsonb` columns, dates to the
   microsecond, arrays and nulls — and the repair of format 1 dates.
4. **Accounts and files, against a stubbed `fetch`.** Accounts are exported without
   secrets and recreated by id; files are never overwritten; unsafe paths and symbolic
   links are refused; the restore target checks hold.
5. The database side runs against **real Postgres**, not a mock: PGlite is Postgres
   compiled to WebAssembly, running the actual migrations and the actual policies.

### They do not prove

1. **The live Supabase connection.** The test's Postgres is local. TLS, the pooler,
   IPv4 versus IPv6, and whether your connection string works at all are untested.
2. **Supabase's Auth and Storage APIs**, including whether the Admin API accepts an
   `id`, and whether the connection may read `auth.users`.
3. **That your backup files are intact**, that your encryption passphrase is right, or
   that MEGA still holds what you think it holds.

Everything in that second list is covered only by section 6, performed by you, on
purpose. That is the whole reason section 6 is marked required.

---

## 8. Quick reference

```bash
# Take a backup (needs DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
# Exits non-zero if anything was not saved
npm run backup
node scripts/backup.mjs --out /Volumes/BackupDisk/lessonwell

# Encrypt for off-site storage (prompts for a passphrase)
tar -czf - backups/<stamp> | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -salt -out lessonwell-<stamp>.tar.gz.enc

# Decrypt
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -in lessonwell-<stamp>.tar.gz.enc | tar -xzf - -C restore-work

# Restore into a new, migrated project (DATABASE_URL and the TARGET key exported)
node scripts/restore.mjs --from backups/<stamp> --yes --create-accounts --upload-attachments --supabase-url https://<ref>.supabase.co

# Restore over an existing target (deletes all 26 tables first)
node scripts/restore.mjs --from backups/<stamp> --yes --force

# Record migrations on a restored database
npm run db:migrate
```
