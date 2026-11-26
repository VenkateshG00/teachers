# Creating the school workspace and the Super Admin

Who this is for: the school owner. You run this once, from your own machine, after
the database migrations are in place and before anyone signs in.

**Status (as at 2026-11-27): owner-run, not yet performed.** No Supabase project has
been connected to this project, so the command below has never been run against a
live database. The flags and the behaviour described here are read directly from
`scripts/bootstrap-super-admin.mjs`.

---

## 1. Why this is a local command and not a page in the application

There is no endpoint, no hidden URL, no setup wizard and no first-user-wins rule that
creates a Super Admin. The deployed application contains **no code path at all** that
can create one. That is the point.

1. A setup endpoint has to decide whether setup has already happened. Every such
   decision is a race or a flag someone can reset, and the prize for winning it is
   full administrative control of the school's data.
2. An endpoint that creates an administrator is permanently reachable from the
   internet, and is worth probing forever. A command on your laptop is not reachable
   at all.
3. This command needs the Supabase **service role key**, which bypasses row-level
   security entirely. That key exists as a Cloudflare Worker secret for the admin
   endpoints, and in your shell for the length of this command. Nothing else should
   ever hold it.
4. Promotion to Super Admin writes directly to the `memberships` table, which has no
   row-level-security write policy of any kind. Even a signed-in Super Admin cannot
   create another Super Admin through the application; the admin screens can invite a
   **teacher**, suspend one, and change school settings, and that is all.

The consequence to be clear about: **there is no in-app way to create a Super Admin,
now or later.** If you need a second one, you run this command again with the other
person's email address. Keep that in mind before you decide who holds the service
role key.

---

## 2. Before you run it

1. The migrations must be applied: `npm run db:migrate` (see
   `docs/DEPLOYMENT.md` section 5).
2. The seed functions must be loaded: `npm run db:seed`. This is **required**, not
   optional — the bootstrap calls `app_seed_catalog()`, which is defined in
   `supabase/seed/0001_catalog.sql`. Without it the command fails and rolls back.
   If you intend to use `--demo`, `app_seed_demo_teacher()` comes from
   `supabase/seed/0002_demo.sql`, loaded by the same step.
3. Decide the email address for the Super Admin. Use a real mailbox the owner
   controls and can still reach in a year. The first sign-in goes through an email
   link, and so does recovery.
4. Decide the school's IANA timezone name, for example `Asia/Kolkata` or
   `Europe/London`. The command validates it with `Intl.DateTimeFormat` and refuses
   anything it does not recognise. It is also the timezone the reminder sweep and
   every date calculation use, so getting it right matters more than it looks.

---

## 3. The command

Export the three values the script requires. Do this in the shell rather than writing
them into a file, and close the terminal when you are done.

```bash
export SUPABASE_URL='https://<your-project-ref>.supabase.co'
export SUPABASE_SERVICE_ROLE_KEY='<your-service-role-key>'
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
```

Then run:

```bash
node scripts/bootstrap-super-admin.mjs \
  --email owner@your-school.example \
  --school "Your School Name" \
  --timezone Asia/Kolkata
```

Through npm, with `--` passing the flags through:

```bash
npm run bootstrap:admin -- --email owner@your-school.example --school "Your School Name"
```

### The flags

| Flag | Required | Behaviour |
| --- | --- | --- |
| `--email <address>` | Yes in practice | The Super Admin's email address. Trimmed and lower-cased. Validated against a basic address shape; a malformed value exits 1 with `That does not look like an email address.` If you omit the flag, the script prompts for it interactively. |
| `--school "<name>"` | Yes in practice | The workspace name. Trimmed; an empty value exits 1 with `A school name is required.` If you omit the flag, the script prompts for it. |
| `--timezone <IANA name>` | No | Defaults to `Asia/Kolkata`. Validated; an unrecognised name exits 1. |
| `--demo` | No | Also adds synthetic demo classes, a timetable and a sample lesson for this admin account, by calling `app_seed_demo_teacher()`. Use it to look around before real data exists. Everything it creates is ordinary data you can delete from the app afterwards. |

### Required environment

| Variable | Why |
| --- | --- |
| `SUPABASE_URL` | The Auth Admin API is called to find or create the account. |
| `SUPABASE_SERVICE_ROLE_KEY` | Required by the Auth Admin API. Project Settings → API → `service_role`. Treat it like a root password. |
| `DATABASE_URL` | The workspace, profile, membership, catalog seed and audit row are written over a direct Postgres connection. |

A missing variable exits 1 with a message naming the variable. The script never
prints the value of any of them, including in errors.

---

## 4. What it creates

In order, and everything after step 1 inside a **single transaction**:

1. **The authentication account.** It lists existing users and looks for your
   address. If the account exists it is reused and the script prints `Existing
   account found for that address.` If not, it creates one with
   `email_confirm: true` and a long random throwaway password that is **never
   printed, stored or needed** — you will sign in by email link and set your own
   password afterwards. This avoids a default credential existing even briefly.
2. **The workspace.** If any workspace already exists, the **oldest one is reused**
   and the script prints `Using the existing workspace "<name>".` Only when the table
   is empty does it insert a new workspace with your `--school` name and `--timezone`.
   Note the consequence: on a second run, `--school` and `--timezone` are ignored.
   Change the school name and timezone from the Admin area instead.
3. **A profile row** for the account, with display name `Super Admin`, if one is not
   there already.
4. **The membership.** If a membership already exists for this account in this
   workspace it is updated to `role = 'super_admin'`, `status = 'active'` — the
   script prints `Promoted the existing membership to Super Admin.` Otherwise a new
   active Super Admin membership is inserted.
5. **The shared catalog**, via `app_seed_catalog(workspace_id)`: the subject
   catalogue, terms and quotes.
6. **Demo content**, only with `--demo`, via
   `app_seed_demo_teacher(workspace_id, user_id)`.
7. **An audit event**, `admin.bootstrap`, so the workspace's own audit log records
   that this happened and who did it.

If anything fails, the transaction is rolled back, the script prints
`Bootstrap failed: <message>` and exits non-zero. The database is left exactly as it
was.

### It is safe to re-run

Re-running reuses the existing account, reuses the existing workspace, promotes
rather than duplicates the membership, and re-applies a catalog seed that is itself
idempotent. Running it twice does not create two schools or two admins.

Running it with a **different** `--email` against an existing workspace is the
supported way to add a second Super Admin.

---

## 5. First sign-in

The script prints these next steps itself:

1. Open your deployment and choose **"Email me a sign-in link"** on the sign-in
   screen. The password that was generated during bootstrap is random and unknown to
   everyone, including you, so the link is the only way in the first time.
2. If the link does not arrive, the Supabase free plan's built-in email quota is the
   usual reason. Two owner-side ways round it:
   - Supabase Studio → Authentication → Users → find your user → send a recovery or
     magic link from there; or
   - Supabase Studio → Authentication → Users → your user → set a password directly,
     then sign in with it. Change it from Settings once you are in.
3. Set a password of your own from **Settings** inside the app.
4. Turn on MFA for this account — section 6.
5. Invite your first teacher from the Admin area — `docs/TEACHER_ONBOARDING.md`.

---

## 6. Multi-factor authentication for the admin account

**Owner-run, unverified, and done on the Supabase side.** MFA is enrolled and
enforced by Supabase Auth, not by this application: the application verifies the
token Supabase issues, and does not currently refuse a session for lacking a second
factor. So enabling MFA raises the bar on account takeover at the identity provider;
it does not add an in-app check.

1. In Supabase Studio, open **Authentication → Multi-Factor Authentication** (also
   labelled MFA or 2FA depending on the dashboard version) and make sure TOTP is
   enabled for the project.
2. Sign in to Supabase Studio as the project owner and enrol your own Supabase
   dashboard account in MFA as well. The dashboard account is strictly more powerful
   than the in-app Super Admin: it can read every table, read storage, and reset
   passwords. Protecting the app while leaving the dashboard on a password alone
   protects nothing.
3. Store the TOTP recovery codes somewhere you will still have if the phone is lost —
   on paper, or in the same place you keep the backup encryption passphrase
   (`docs/BACKUP_RESTORE.md` section 3). Losing both the authenticator and the codes
   means recovering through Supabase support, which on a free plan is slow.
4. Because the in-app Super Admin signs in with an email link or a password, treat
   that **mailbox** as part of the security boundary: it should have its own MFA.

---

## 7. If the Super Admin loses access

In rough order of least to most disruptive.

1. **Forgotten password.** Use "Email me a sign-in link" on the sign-in screen, then
   set a new password from Settings.
2. **No email arriving.** Supabase Studio → Authentication → Users → the user → send
   a magic link, or set a password directly. This is the path to use when the free
   plan's email quota is the problem.
3. **Lost the second factor.** Supabase Studio → Authentication → Users → the user →
   remove the enrolled MFA factor, sign in, then enrol again. Your Supabase dashboard
   login is what makes this possible, which is why section 6 step 2 matters.
4. **Lost access to the email address itself.** Change the address in Supabase
   Studio → Authentication → Users, then sign in with the new address. The membership
   is keyed on the account's internal id, not on the address, so changing the address
   does not detach the Super Admin role.
5. **Nobody can sign in as an administrator at all, but you still have the service
   role key and the database URL.** Re-run the bootstrap with a new address:

   ```bash
   node scripts/bootstrap-super-admin.mjs --email new-owner@your-school.example --school "Your School Name"
   ```

   The existing workspace is reused and the new account becomes an active Super
   Admin. The old one stays as it is; suspend it from the Admin area afterwards if
   you need to — note that the application refuses to suspend the **last** active
   Super Admin, and refuses to let an admin suspend their own account, precisely so
   you cannot lock the school out this way.
6. **You have lost the service role key as well.** Issue a new one in Supabase
   Studio → Project Settings → API, then `npx wrangler secret put
   SUPABASE_SERVICE_ROLE_KEY` with the new value, redeploy, and go back to step 5.
7. **You have lost the Supabase account.** There is no path back from this within the
   application, and the free plan's support is not an operational safety net. This is
   the scenario `docs/BACKUP_RESTORE.md` exists for: an encrypted off-site backup and
   a tested restore into a fresh project is the only real recovery, which is why that
   document's section 6 is required rather than optional.

---

## 8. What the Super Admin can and cannot do in the application

Useful to know before deciding who holds the role.

Can:

- see the teacher roster, including outstanding invitations;
- invite a teacher (`POST /api/admin/invites`), and revoke an invitation that has not
  yet been claimed;
- suspend and reactivate a teacher, which takes effect on that teacher's **very next
  request** because membership is re-read from the database on every request;
- change school settings: name, timezone, teaching days, default language;
- set the AI quotas — per teacher per day and per workspace per day (see
  `docs/AI_PROVIDER.md` section 4);
- read the workspace audit log and a 30-day AI usage summary.

Cannot:

- create another Super Admin;
- suspend their own account, or suspend the last remaining active Super Admin;
- read another teacher's private lessons or resources — row-level security applies to
  the Super Admin's own token like anyone else's;
- touch another school's data. Every admin query is scoped by the caller's own
  workspace id, never one taken from the request.
