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

**A note for step 4 below.** Recreating the authentication accounts fires
`app_handle_new_user` (migration 0001), which writes a profile row per user. That is
harmless: `restore.mjs` clears every table before inserting, so those rows are gone
before the backup's own profiles go in. Do not "fix" it by skipping profiles.

---

## 1. What is backed up, and what is deliberately excluded

### Why a JSON export rather than `pg_dump`

`pg_dump` must match the server's major version and is frequently not installed on a
school laptop. This export runs anywhere Node runs, and — the point that matters at
three in the morning — the output can be opened and read in a text editor. A recovery
tool you cannot inspect is a recovery tool you cannot trust.

### Included: 25 tables, in dependency order

The list lives in `scripts/lib/tables.mjs`, and `scripts/backup.mjs`,
`scripts/restore.mjs` and the automated test all import **the same list**, so they
cannot disagree about what a backup contains.

```
workspaces, profiles, memberships, subjects, classes, terms, syllabus_topics,
schedule_slots, period_exceptions, calendar_days, extra_periods, carry_forwards,
lessons, quizzes, quiz_results, quiz_question_results, class_logs, tasks, quotes,
resources, resource_shares, attachments, push_subscriptions, ai_usage, audit_events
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

### Also not in the backup, and you must plan for both

1. **Authentication accounts (`auth.users`).** The export covers the `public` schema
   only. This matters a great deal on restore — see section 4.3.
2. **The bytes of stored attachments.** The backup records a *manifest* of storage
   objects, not their contents. Section 2.3 covers copying the bytes.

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
subdirectory inside it, so successive backups never overwrite each other.

Only `DATABASE_URL` is required. If `SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` is
absent, the database export still succeeds and the script prints
`storage manifest skipped: SUPABASE_URL or service key not set`. Set all three — a
database backup with no record of which files existed is a backup that restores into
broken attachment links.

### 2.2 What you get

```
backups/2026-11-27T09-15-02-331Z/
├── workspaces.json            one file per table, pretty-printed JSON arrays
├── profiles.json
├── …                          (25 in total)
├── storage-manifest.json      the listing of objects in the private attachments bucket
└── manifest.json              takenAt, row count per table, storage object count,
                               the excluded table list, and the applied migrations
```

The script prints a row count per table as it goes, then the total. Read those
numbers. A table you know has content showing 0 rows is the cheapest fault you will
ever catch.

`backups/` is git-ignored, as are `*.dump` and `*.sql.gz`. **The output contains real
teaching data and real email addresses. Treat a backup exactly as you treat the
database itself.**

### 2.3 Copying the storage object bytes

`storage-manifest.json` is a *listing*, generated by asking Supabase Storage for the
contents of the `attachments` bucket at prefix `''`. Supabase's list endpoint is
prefix-scoped, so depending on how it behaves for your project this file may record
only the **top-level prefixes** (one per workspace) rather than every object. Check
what is actually in it before relying on it. **Unverified.**

The authoritative list of objects is in the backup itself: every row in
`attachments.json` carries a `storage_path`. Use that. Paths are always
`<workspace_id>/<owner_id>/<attachment_id>` — all three generated server-side, so no
teacher-supplied filename ever appears in a path.

**Owner-run, unverified.** From the project root, with `jq` installed:

```bash
STAMP=2026-11-27T09-15-02-331Z

jq -r '.[].storage_path' "backups/$STAMP/attachments.json" > "backups/$STAMP/object-paths.txt"
wc -l < "backups/$STAMP/object-paths.txt"

while IFS= read -r path; do
  mkdir -p "backups/$STAMP/objects/$(dirname "$path")"
  curl -fsS \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
    -H "authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    "$SUPABASE_URL/storage/v1/object/attachments/$path" \
    -o "backups/$STAMP/objects/$path" \
    || echo "FAILED: $path"
done < "backups/$STAMP/object-paths.txt"
```

Then confirm the count matches:

```bash
find "backups/$STAMP/objects" -type f | wc -l
```

Notes:

1. Attachments are capped at 5 MB each and the free plan allows about 1 GB in total,
   so a full copy is a manageable download — but it counts against your 5 GB monthly
   egress. Do not run this many times a day for no reason.
2. `curl -f` makes a failed object a visible `FAILED:` line rather than a zero-byte
   file pretending to be a backup. Investigate any that appear.
3. If you skip this step, a restore gives you every lesson, plan and quiz with
   attachment rows that point at files which no longer exist. That is often an
   acceptable trade — but decide it deliberately, not by forgetting.

---

## 3. Encrypting the backup before it leaves the machine, and the MEGA copy

A backup directory is plain JSON containing every lesson, every teacher's email
address and the whole audit log. **Nothing leaves the machine unencrypted — not to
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

### 4.2 Flags and safety behaviour

| Flag | Behaviour |
| --- | --- |
| `--from <dir>` | Required. The backup directory. If it contains no `manifest.json` the script exits with `No manifest.json in <dir>. Is that a backup directory?` |
| `--yes` | Required. Without it: `Refusing to restore without --yes. This replaces the target database contents.` |
| `--force` | Required **only** when the target already contains workspaces. Without it the script reports how many it found and refuses. |

Because the usual mistake is pointing a restore at production, the script is built to
make that hard:

1. It will not run without `--yes`.
2. It refuses a non-empty target — any database with at least one row in
   `workspaces` — unless `--force` is also given. The message is explicit: *Restoring
   would replace them. Re-run with `--force` only if that is genuinely intended.*
3. **Everything happens in one transaction.** It deletes all 25 tables in reverse
   dependency order, inserts them in forward order in parameterised batches of 200,
   and commits once. A failure anywhere rolls the whole thing back and prints
   `Restore failed and was rolled back`. The target is left exactly as it was.
4. It prints the target connection string with the password masked.
5. A table file missing from the backup is reported (`missing from the backup,
   skipped`) rather than silently ignored.

`--force` **deletes every row in all 25 tables before inserting.** There is no merge
mode and no partial restore. If the target holds data you care about, back **it** up
first.

### 4.3 The authentication accounts: the one thing that will trip you up

`profiles.id`, `memberships.user_id` and every `owner_id` in the schema are **foreign
keys to `auth.users(id)`**. The backup contains the `public` schema only — it does
not contain `auth.users`.

Therefore: **restoring into a fresh Supabase project will fail with foreign-key
violations until authentication accounts exist with the same UUIDs.** The transaction
rolls back cleanly, so nothing is damaged, but the restore does not complete.

Restoring **back into the same project** (after an accidental deletion, say) is
unaffected, because the accounts are still there. That is the common case and the easy
one.

For a restore into a **new or test** project, the accounts must be recreated with
their original ids first. **Owner-run, unverified, and the most fragile part of this
procedure — which is exactly why you rehearse it in the test project (section 6)
rather than discovering it during a real recovery.** Two approaches:

1. **Supabase Auth Admin API.** Create each user via
   `POST <project>/auth/v1/admin/users` with the service role key. Whether your
   project's version accepts an explicit `id` in the request body determines whether
   this works at all; check before relying on it.
2. **Insert directly into `auth.users` in the SQL editor**, using the ids from
   `backups/<stamp>/profiles.json`, then let people set passwords through the
   ordinary recovery flow. Crude, but it is under your control. Expect to need
   `id`, `email`, `encrypted_password` (may be left as an unusable value),
   `email_confirmed_at`, `created_at`, `updated_at`, `aud` and `role`; the exact
   required columns depend on the GoTrue version your project runs.

Whichever you use, note three things:

- Creating an account **fires the `on_auth_user_created` trigger**, which inserts a
  profile row and claims any matching outstanding invitation. Create the accounts
  **before** the restore, and the restore's `delete from profiles` will clear those
  trigger-created rows before inserting the real ones. Creating accounts *after* a
  restore risks conflicting profile rows.
- Nobody's password survives a backup, and nothing in the backup can be used to sign
  in as anybody. Everyone sets a new password or uses a sign-in link after a restore
  into a new project.
- Write down the steps that actually worked, in this file, the first time you do it.

### 4.4 After a restore

The script prints the checks itself, and they are the right ones:

1. Sign in as a teacher and open a lesson.
2. Check the timetable shows the expected week.
3. Confirm attachments resolve — storage objects restore separately (section 5).

Add two more:

4. Compare the row counts the restore printed against `manifest.json` from the
   backup. They should match table for table.
5. Run `npm run db:migrate` against the restored database. `schema_migrations` is not
   in the backup, so a restored target needs its migrations recorded. On a target you
   migrated before restoring, this should simply print `No pending migrations.`

---

## 5. Restoring the storage objects

Storage objects are restored separately from the database, by uploading the bytes you
copied in section 2.3 back to the same paths. The paths are deterministic
(`<workspace>/<owner>/<attachment>`), so an object uploaded to its original path is
immediately found by the attachment row that references it.

**Owner-run, unverified.** With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
pointing at the **target** project:

```bash
STAMP=2026-11-27T09-15-02-331Z

while IFS= read -r path; do
  file="backups/$STAMP/objects/$path"
  [ -f "$file" ] || { echo "MISSING LOCALLY: $path"; continue; }
  curl -fsS -X POST \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
    -H "authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    -H "x-upsert: true" \
    --data-binary "@$file" \
    "$SUPABASE_URL/storage/v1/object/attachments/$path" \
    > /dev/null || echo "FAILED: $path"
done < "backups/$STAMP/object-paths.txt"
```

Before running it against a new project:

1. The `attachments` bucket must exist, which means `npm run db:migrate` has already
   applied `supabase/migrations/0007_storage.sql`. Confirm in Supabase Studio that the
   bucket exists and is **not public**.
2. The bucket only accepts `application/pdf`, `image/png`, `image/jpeg` and
   `image/webp`, and rejects anything over 5 MB. Since every file came from the same
   bucket, that should not bite — but a `FAILED:` line with a 400-series status is
   probably this.
3. Set the content type per object if uploads come back with the wrong one. The
   correct value for each object is in the `content_type` column of
   `attachments.json`; add `-H "content-type: <value>"`.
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

4. **Recreate the authentication accounts** in the test project with the same UUIDs
   as in `profiles.json`. Section 4.3. This is the step most likely to need
   improvisation; record what worked.
5. **Restore into the test project.** Note the environment variable is pointing at the
   test project:

   ```bash
   export DATABASE_URL='<the TEST project connection string>'
   node scripts/restore.mjs --from backups/<stamp> --yes
   ```

   If the test project already holds a previous test restore, add `--force`.
6. **Compare the counts.** The per-table figures printed by the restore must match
   `manifest.json` in the backup directory.
7. **Upload the storage objects** into the test project (section 5).
8. **Point a Worker at the test project and use the application.** Either deploy a
   second Worker, or — simpler and sufficient — run locally with `.dev.vars`
   containing the **test** project's URL and keys:

   ```bash
   npm run dev
   npm run dev:worker
   ```

   Then confirm, as a teacher rather than as a database administrator:
   1. sign in;
   2. **Today** shows the expected periods for the expected weekday;
   3. open a lesson saved before the backup and check its sections are complete;
   4. open an attachment and confirm the file is the right file;
   5. open a quiz and its results;
   6. the Admin roster shows the right teachers with the right statuses;
   7. the audit log is present.
9. **Write down how long the whole thing took.** That number is your real recovery
   time, and it is the only honest answer when someone asks how long a disaster
   would last.
10. **Clean up deliberately.** Either keep the test project as a standing rehearsal
    target, or delete it to free the second project slot. Do not leave a test project
    holding a full copy of real teaching data and then forget it exists — it has the
    same data and may have weaker credentials.

Record the date of each successful verification. An unverified backup chain older
than a month should be treated as untested.

---

## 7. What the automated test proves, and what it does not

`tests/integration/backup.test.ts` runs as part of `npm run test` and therefore as
part of `npm run verify`.

### It proves

1. **The table list matches the schema.** Every name in `TABLES` exists as a real
   table, and every durable table in the schema appears in `TABLES` — so a newly
   added table cannot be quietly left out of backups.
2. **The ordering is correct.** It clears in reverse order and re-inserts in forward
   order against real Postgres, so a child inserted before its parent would fail on a
   foreign key and fail the test.
3. **Value fidelity through the JSON round trip** — `jsonb` columns, dates, arrays and
   nulls survive being exported and re-inserted.
4. It does this against **real Postgres**, not a mock: PGlite is Postgres compiled to
   WebAssembly, running the actual migrations and the actual policies.

### It does not prove

1. **The live Supabase connection.** The test's Postgres is local. TLS, the pooler,
   IPv4 versus IPv6, and whether your connection string works at all are untested.
2. **The storage object bytes.** The test touches no storage service; sections 2.3 and
   5 are entirely manual and unverified.
3. **The `auth.users` problem.** The test harness recreates `auth.users` as a stub and
   its fixtures insert users into it, so the foreign-key obstacle described in
   section 4.3 does not arise there. It will arise for you.
4. **That your backup files are intact**, that your encryption passphrase is right, or
   that MEGA still holds what you think it holds.

Everything in that second list is covered only by section 6, performed by you, on
purpose. That is the whole reason section 6 is marked required.

---

## 8. Quick reference

```bash
# Take a backup (needs DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
npm run backup
node scripts/backup.mjs --out /Volumes/BackupDisk/lessonwell

# Encrypt for off-site storage (prompts for a passphrase)
tar -czf - backups/<stamp> | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -salt -out lessonwell-<stamp>.tar.gz.enc

# Decrypt
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha512 -in lessonwell-<stamp>.tar.gz.enc | tar -xzf - -C restore-work

# Restore into an empty target
node scripts/restore.mjs --from backups/<stamp> --yes

# Restore over an existing target (deletes all 25 tables first)
node scripts/restore.mjs --from backups/<stamp> --yes --force

# Record migrations on a restored database
npm run db:migrate
```
