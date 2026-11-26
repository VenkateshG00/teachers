# Operations

Who this is for: the person who keeps LessonWell running day to day — the school
owner or administrator. You need a terminal and the Cloudflare and Supabase
dashboards.

**Status (as at 2026-11-27): nothing in this document has been exercised against a
live deployment.** There is no Cloudflare deployment and no connected Supabase
project yet. The commands are real and the behaviour is read from the code, but every
routine below is **owner-run and not yet performed**. Treat the first month of
operation as the period in which you confirm these routines actually work, and
correct this document where they do not.

The whole system runs on free plans and must stay that way. Two consequences shape
everything here: **nothing is backed up unless you back it up**, and **a free
Supabase project pauses itself if it goes quiet**.

---

## 1. The routine

### Daily, during term (two minutes)

1. Open the app and sign in. If you can see **Today**, the Worker, Supabase Auth and
   the database are all working.
2. Ask yourself whether any teacher has reported a problem since yesterday. Most
   faults in a system this size are reported, not detected.
3. During the first fortnight after reminders are switched on, check with one teacher
   that the morning notification arrived.

### Weekly (ten minutes)

1. Check capabilities:

   ```bash
   curl -s https://<your-worker-host>/api/health
   ```

   Expect `"status":"ok"` and the `capabilities` you intend to have on. A
   non-zero `configurationProblems` count with `status:"ok"` usually means
   `SUPABASE_SERVICE_ROLE_KEY` is missing, which silently disables the admin surface
   and the scheduled tasks.

   **This endpoint reports configuration only. It never touches the database**, so it
   will happily say `ok` while Supabase is paused or unreachable. Signing in is the
   real check.

2. **Take a backup, and store it encrypted off the machine.** See
   `docs/BACKUP_RESTORE.md` sections 2 and 3:

   ```bash
   export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
   export SUPABASE_URL='https://<your-project-ref>.supabase.co'
   export SUPABASE_SERVICE_ROLE_KEY='<your-service-role-key>'
   npm run backup
   ```

3. Glance at the Worker logs for a few minutes during a busy period:

   ```bash
   npx wrangler tail
   ```

   You are looking for repeated `"level":"error"` lines and for 5xx statuses, not for
   individual requests.

4. Admin area → **usage**: is AI consumption close to the quota you set? Admin area →
   **audit**: does every administrative action there look like something you did?

### Monthly (half an hour)

1. Supabase dashboard → Reports / Usage. Check the free-plan ceilings, which as
   **verified 2026-11-26** are approximately **1 GB of file storage** and **5 GB of
   egress** per month. Attachments are capped at 5 MB each and the bucket is the only
   thing that grows without bound, so storage is the one to watch.
2. **Prove a backup restores into a separate test project.**
   `docs/BACKUP_RESTORE.md` section 6. An untested backup is a belief, not a backup.
3. Re-read your real provider rate limit in Google AI Studio and adjust the workspace
   quotas if it has changed (`docs/AI_PROVIDER.md` sections 3 and 4). It has already
   been reduced once.
4. Dependencies and redeploy:

   ```bash
   npm install
   npm run verify
   ```

   Only if `npm run verify` exits 0:

   ```bash
   npm run deploy
   ```

5. Confirm the cron trigger is still registered: Cloudflare dashboard → Workers &
   Pages → `lessonwell` → Settings → Triggers → `*/15 * * * *`.

### Each term

1. Admin area → school settings: teaching days and timezone still correct?
2. Admin area → roster: suspend anyone who has left. Suspension is reversible and
   keeps their work; it is the right action, not deletion.
3. Confirm you can still reach the backup copies you made months ago, and that you
   still have the passphrase that decrypts them.
4. Test a full restore from the **oldest** backup you intend to rely on, not only the
   newest.

---

## 2. When the AI quota is exhausted

Symptom: teachers see *The free daily AI limit has been reached. Planning, editing and
saved lessons still work.* (`ai_quota_exhausted`, HTTP 429).

There are two different limits that produce the same message, and it is worth knowing
which one you hit.

1. **Your own workspace quota.** The limit you set in the Admin area was reached. No
   provider call was made, so the provider allowance is untouched. The log line for
   the refused request carries `quotaDecision` of `teacher_quota` or
   `workspace_quota`.
2. **The provider's own daily cap**, which on the free tier can bite before yours
   does. The adapter turns the provider's 429 into the same teacher-facing message,
   and the log line shows `aiStatus":"quota"`.

What to do:

1. Tell teachers plainly that drafting is unavailable until tomorrow and that
   everything else works. The in-app message already says this; repeating it stops
   the "the app is broken" conversation.
2. Decide whether the quotas are set sensibly. If one teacher consumed the school's
   whole allowance, lower the **per teacher per day** figure; if the school as a whole
   is simply over the provider's limit, there is nothing to tune — the free tier is
   the free tier.
3. If you want AI off for longer than today, use the kill switch
   (`docs/AI_PROVIDER.md` section 5) rather than leaving teachers to discover the
   limit each morning.
4. Allowances reset at **local midnight in the workspace's timezone**, not UTC
   midnight.
5. Do not enable billing on the Google project. There is no paid fallback in this
   system, and adding one is a budget decision, not an incident response.

Related failures that are **not** quota, and should not be treated as such:
`ai_timeout` (try a shorter request), `ai_unavailable` (provider or network),
`ai_invalid_output` (the model returned something unusable). All three are listed with
their messages in `docs/AI_PROVIDER.md` section 6.

---

## 3. Handling a suspended account

### A teacher has been suspended and should not have been

1. Admin area → roster → **Reactivate**. Access resumes on that teacher's very next
   request; there is nothing to restart and no session to clear. Reminders resume on
   the next sweep, within fifteen minutes.
2. The audit log records both the suspension and the reactivation, with the actor and
   the reason.

### A teacher says they are locked out and you did not suspend them

Match the message to the cause before changing anything:

| What they see | What it means | What to do |
| --- | --- | --- |
| *This account is suspended. Please contact your school administrator.* | Their membership status really is `suspended`. | Check the roster and the audit log. Reactivate if appropriate. |
| *This account is not a member of the school workspace.* | They have a valid login, but no membership row is linked to it. | This is almost always an invitation that was never claimed. Follow `docs/TEACHER_ONBOARDING.md` section 3.3. |
| *Your session has expired. Please sign in again.* | Normal token expiry. | Sign in again. If it recurs within minutes, check the device's clock. |
| *Please sign in to continue.* | No valid token. | Sign in again. |
| *This feature has not been configured by your administrator.* | A capability is off — commonly AI or push. | `curl /api/health` and compare with what you intended. |

### A suspension that needs to be immediate and total

Suspension already is immediate: membership is re-read from the database on **every**
request. If you additionally believe the account's credentials are compromised,
suspend in the app **and** reset or disable the login in Supabase Studio →
Authentication → Users. The two are different layers and both are worth doing.

---

## 4. Authentication recovery

1. **A teacher cannot sign in and no email arrives.** The free plan's email quota is
   the usual cause. Supabase Studio → Authentication → Users → find the user → send a
   magic link, or set a password directly and pass it to them in person. Tell them to
   change it from Settings.
2. **A teacher never had an account created.** The sign-in screen deliberately will
   not create one (`shouldCreateUser: false`), so self-service is impossible by
   design. Create the account yourself: `docs/TEACHER_ONBOARDING.md` section 3.1.
3. **The Super Admin cannot sign in.** Work through
   `docs/SUPER_ADMIN_BOOTSTRAP.md` section 7. The short version: magic link, then
   Supabase Studio, then re-run the bootstrap with a new address as a last resort.
4. **Everybody is suddenly signed out and cannot sign back in.** Check in this order:
   - `curl /api/health` — is `database` still true? If `SUPABASE_URL` or
     `SUPABASE_ANON_KEY` has been removed or mistyped, nothing authenticates.
   - Is the Supabase project paused? Section 7.
   - Did the Supabase project's signing keys change (for instance after a key
     rotation)? The Worker verifies tokens against the project's JWKS and caches it
     for ten minutes, so a rotation resolves itself within ten minutes; if it does
     not, confirm `SUPABASE_URL` still points at the right project.
5. **After rotating any Supabase key**, set the new value with
   `npx wrangler secret put <NAME>` and redeploy. The Worker reads secrets at
   request time, but a redeploy is the reliable way to be certain every colo has the
   new value.

---

## 5. Where to look in the Worker logs

Live tail:

```bash
npx wrangler tail
```

Useful variants (run `npx wrangler tail --help` for the full set your Wrangler
version supports):

```bash
npx wrangler tail --format pretty
npx wrangler tail --search "reminder sweep"
```

The Cloudflare dashboard also keeps observability data for the Worker —
`wrangler.jsonc` sets `observability.enabled` with `head_sampling_rate: 1`, so
requests are not sampled away.

### What a log line contains

Every line is a single JSON object, and the fields are an **allowlist** rather than a
denylist. Anything a caller tries to log that is not on the list is dropped. The
fields you will see:

- `level`, `requestId`
- `method`, `route`, `status`, `durationMs`, `code`
- `actor`, `workspace`, `role`
- `aiProvider`, `aiModel`, `aiMode`, `aiStatus`, `aiLatencyMs`, `inputTokens`,
  `outputTokens`, `quotaDecision`, `teacherUsed`, `teacherLimit`, `workspaceUsed`,
  `workspaceLimit`
- `count`, `skipped`, `failed`
- `note` — a short, developer-written description, never interpolated with user input

`requestId` is the one to ask a teacher for: the same value appears in the error
response they saw, so it ties their report to a log line.

### What is deliberately **not** logged

This is a design decision, not an omission. Do not "fix" it by adding fields.

1. **No prompts and no lesson content.** AI observability is statuses, latencies and
   token counts only.
2. **No secrets.** Not the service role key, not the Gemini key, not the VAPID private
   key, not a connection string.
3. **No email addresses or names.** A user appears as `actor`, a short non-reversible
   hash of their account id — enough to tie two lines together during an incident,
   not enough to identify anyone.
4. **No concrete URL paths.** The `route` field is the route **pattern**
   (`/api/lessons/:id`), because a concrete path carries identifiers that are
   meaningful on their own.
5. **No exception messages and no stack traces** in production. Only the exception's
   constructor name is kept, which distinguishes a `TypeError` from a network
   failure. Messages and stacks routinely carry query text and values.
6. **No `debug` lines** in production; they are suppressed when `ENVIRONMENT` is not
   `development`.
7. **No push notification content** — the notification body is generic by design,
   carrying no lesson title or class name, because a push payload is stored by the
   browser's push service and shown on a lock screen.

The practical consequence: logs tell you **that** something failed, how often, how
slowly, and to which route. They will not tell you what a teacher typed. For the
latter, ask the teacher.

### Lines worth recognising

| Line | Meaning |
| --- | --- |
| `"note":"reminder sweep"` with `count`, `skipped`, `failed` | One scheduled sweep finished. `count` is reminders sent. |
| `"note":"push not configured, sweep skipped"` | The VAPID values are incomplete. Housekeeping still ran. |
| `"note":"prune failed"` | `app_prune_ephemeral` did not run — usually the database being unreachable or the service role key missing. |
| `"code":"invite.email_unavailable"` | An invitation was created but no email was sent. `docs/TEACHER_ONBOARDING.md` section 3. |
| `"note":"limiter unavailable, allowing"` | The rate limiter could not reach the database and the request was allowed through. Degrading rate limiting is preferred to degrading the application; a sustained run of these means the database is in trouble. |
| `"quotaDecision":"teacher_quota"` / `"workspace_quota"` | An AI request was refused by your own quota before any provider call. |
| `"aiStatus":"quota"` | The **provider** returned 429. |

---

## 6. Failed or missing reminders

How the sweep works, so you can tell a fault from correct behaviour:

1. The cron fires **every 15 minutes**.
2. Housekeeping (`app_prune_ephemeral`) runs **first, always** — even when push is not
   configured — clearing expired AI request rows, expired import previews, rate-limit
   rows older than two hours, and reminder records older than 90 days.
3. If the `push` capability is false, the sweep logs that and stops. Reminders need
   **all three** VAPID values.
4. For each workspace it computes the local date and time in **that workspace's own
   timezone**, and skips the whole workspace if today is not one of its teaching
   days.
5. It skips the day if `calendar_days` marks that date as anything other than an
   `event` — that is how holidays are honoured.
6. It considers only subscriptions that are `enabled`, and only those belonging to
   **active** members, so a suspended teacher stops receiving reminders with no
   separate cleanup.
7. A reminder is due when the local clock has reached the teacher's requested time and
   is still **within one 15-minute window** of it. A missed window waits for
   tomorrow rather than firing at an odd hour.
8. `app_claim_reminder` is then called, which succeeds for exactly **one** caller per
   subscription per date. Overlapping or retried cron runs therefore cannot send a
   duplicate.
9. On success, the subscription's `last_success_at` is stamped and its failure count
   is reset to zero.
10. On a **404 or 410** from the push service — the browser has discarded the
    subscription — the subscription is **disabled immediately**, because retrying it
    forever is pointless.
11. On any other failure the failure count is incremented, and the subscription is
    **disabled once it reaches 10 failures**.

Diagnosis, in order:

1. Is `capabilities.push` true in `/api/health`? If not, the VAPID values are
   incomplete — all three or nothing.
2. Is the cron trigger still registered in the Cloudflare dashboard?
3. `npx wrangler tail --search "reminder sweep"` during a morning window. A sweep that
   logs `count: 0, skipped: n` is working and finding nothing due — which is correct
   outside the fifteen minutes around each teacher's chosen time.
4. Ask the teacher to check Settings: is the reminder switched on, and at what time?
   `GET /api/push/status` returns their subscriptions with `enabled`,
   `failure_count` and `last_success_at`.
5. A subscription with `enabled: false` has been retired, either by a 404/410 or by
   ten failures. The fix is the teacher's, not yours: they turn reminders off and on
   again in Settings, which creates a fresh subscription. Re-subscribing the same
   browser updates the existing row rather than adding another.
6. Reminders are per **browser**, not per person. A teacher who switches phones, or
   clears site data, has to subscribe again.
7. Today is a holiday or a non-teaching day in `calendar_days`: no reminders is the
   correct outcome. Check the calendar before investigating further.

---

## 7. The Supabase inactivity pause

**Verified 2026-11-26, with the caveat that free-plan terms change without notice.**
On the Supabase free plan:

- a project is **paused after roughly one week of inactivity**;
- a paused project is **restorable for 90 days** from Supabase Studio;
- there are **no automatic backups** at all;
- file storage is about **1 GB** and egress about **5 GB** per month;
- an account may have at most **2 active projects**.

What a pause looks like from the application: sign-in fails, API calls return
`upstream_unavailable` or `internal_error`, and — importantly — **`/api/health` still
reports `ok`**, because it only inspects configuration and never contacts the
database. Do not use `/api/health` to decide whether Supabase is up.

### Prevention

The 15-minute cron should prevent this on its own: the sweep calls
`app_prune_ephemeral` against the database on **every** run, whether or not push is
configured, which is database activity every fifteen minutes. That is one of the
reasons the housekeeping call sits before the capability check rather than after it.
**This has not been verified against a live project**, and it depends on
`SUPABASE_SERVICE_ROLE_KEY` being set — without it the sweep cannot reach the
database at all, and a project with no other traffic could then go quiet. Two things
follow:

1. Make sure `SUPABASE_SERVICE_ROLE_KEY` is set and that `wrangler tail` shows sweeps
   running without `"note":"prune failed"`.
2. During long holidays, when nobody signs in for weeks, confirm the project is still
   active before term starts rather than on the first morning back.

### Recovery

**Owner-run. Not yet performed.**

1. Open the Supabase dashboard. A paused project is shown as paused with a restore
   action.
2. Restore it. Expect it to take minutes, not seconds.
3. Confirm the connection details have not changed. If the project URL or the API keys
   are different afterwards, set the new values with `npx wrangler secret put` and
   redeploy.
4. Sign in to the app and open a lesson before telling anyone it is fixed.
5. If the project has been paused for **more than 90 days** it may no longer be
   restorable. At that point your encrypted backup is the only copy of the school's
   data that exists — which is exactly why `docs/BACKUP_RESTORE.md` section 6 insists
   you prove the restore works while you still have a working project.

---

## 8. Service outages

| What is down | How it shows | What to do |
| --- | --- | --- |
| Cloudflare Workers | The site does not load at all | Check the Cloudflare status page. There is nothing to fail over to; wait. Offline-downloaded lessons still open on teachers' devices, which is the mitigation. |
| Supabase database | Sign-in fails; API returns `upstream_unavailable` / `internal_error`; `/api/health` still says `ok` | Check the Supabase status page, then whether the project is paused (section 7). |
| Supabase Auth | Existing sessions keep working until their tokens expire; new sign-ins fail | Wait. Do not rotate keys during a provider outage — it adds a second fault. |
| Supabase Storage | Lessons and plans work; attachments will not open or upload | Wait. Nothing else is affected. |
| Gemini | AI drafting returns `ai_unavailable` or `ai_timeout` | Nothing to do; everything else works. Consider the kill switch if it lasts days. |
| Browser push services | Reminders do not arrive; failure counts rise | Transient failures are tolerated; a subscription is retired after 10. Teachers re-subscribe in Settings. |

Two useful properties during an outage:

1. The rate limiter **degrades open**: if it cannot reach the database it logs
   `"limiter unavailable, allowing"` and lets the request through, so a brief database
   problem does not take the whole application down with it.
2. Teachers who downloaded lessons can still teach from them offline. When a service
   outage lands mid-morning, that is the thing to tell them.

---

## 9. Incident checklist

Work down it in order. Resist the urge to change two things at once.

1. **Write down the time** and what was reported, in the reporter's words.
2. **Reproduce it yourself.** Sign in and try the same action. If you cannot
   reproduce it, get the `requestId` from the error the teacher saw.
3. **Scope it.** One teacher, one device, or everybody? One feature or the whole app?
4. **Check configuration**, which is cheap and a common cause:

   ```bash
   curl -s https://<your-worker-host>/api/health
   ```

5. **Check the logs** for the period in question:

   ```bash
   npx wrangler tail
   ```

6. **Check the upstreams**: Cloudflare status, Supabase status, whether the Supabase
   project is paused.
7. **Decide whether data is at risk.** If it might be, **take a backup before
   changing anything**, even a partial one:

   ```bash
   npm run backup
   ```

8. **If credentials may be exposed**: rotate the affected key at its source,
   `npx wrangler secret put` the new value, redeploy, then suspend any account you
   suspect. Rotating is cheap; hoping is not.
9. **Make one change, then re-test.** Record what you changed.
10. **Close the loop**: tell the teachers who reported it, note what you found and
    what you did, and update this document if the routine here was wrong or missing.
11. **After anything serious**, re-run the backup and restore verification
    (`docs/BACKUP_RESTORE.md` section 6). An incident is the worst time to discover
    the backup path was broken all along.

Keep to hand, somewhere not inside this system: the Supabase project URL and
dashboard login, the Cloudflare login, where the encrypted backups are stored, and
the passphrase that decrypts them. A recovery plan you can only read from inside the
thing that is broken is not a plan.
