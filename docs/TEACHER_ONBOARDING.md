# Adding, onboarding and removing teachers

Who this is for: the school administrator who holds the Super Admin account.

> Where this says nothing is deployed it is out of date: [STATUS.md](STATUS.md)
> records what is live. The 2026-12-11 changes are not deployed.

**Status (as at 2026-11-27): the invitation flow has not been exercised against a
live Supabase project.** Everything below is read from the code —
`worker/routes/admin.ts`, `supabase/migrations/0001_core.sql`, `src/lib/auth.ts` and
`src/screens/Onboarding.tsx` — but the behaviour of Supabase's own email delivery on
your project is **unverified** and is precisely the thing section 3 exists to handle.
The invitation and reset link handling described here (`src/lib/auth-links.ts`,
migration `0039`) has been tested only by the automated tests, not with a real email from
a live project.

There is no public registration. An account exists because you invited it, or it does
not exist.

---

## 1. Inviting a teacher

1. Sign in at `/office` as an Administrator or Owner and open **Teachers**.
2. Choose **Invite staff**.
3. Enter the teacher's email address and the name they should be shown as, and
   submit. The address is trimmed and lower-cased before anything else happens.
4. Read the message the screen shows you afterwards. **It is not decoration — it
   tells you whether an email was actually sent.** The two possibilities are in
   section 2 and section 3.

What happens on the server, in order:

1. An Administrator or Owner can invite a teacher. Only the Owner can invite an
   Administrator. Administrative actions are rate limited to 30 per minute.
2. If a membership for that address already exists in this workspace, the request is
   refused with `already_exists` (HTTP 409) and nothing is created. Revoke or
   reactivate the existing one instead.
3. **The membership row is created first**, with `role = 'teacher'` and
   `status = 'invited'`. This is the thing that grants access, and it does not depend
   on any email being delivered.
4. Only then does the Worker ask Supabase Auth to send the invitation email
   (`POST /auth/v1/invite`, with a 10-second timeout).
5. An audit event `teacher.invite` is written, recording the actor, the membership row
   and whether the status was `email_sent` or `email_unavailable`. The email address
   itself is deliberately **not** copied into the audit metadata: the membership row
   holds it and the audit entry points at that row.
6. The response is `201` with `emailSent: true` or `emailSent: false` and a
   `nextStep` sentence. The UI shows that sentence verbatim rather than claiming an
   email is on its way when it is not.

The order matters. Creating the membership first means a failed email is an
inconvenience, not a lost invitation.

---

## 2. When `emailSent` is true

The screen says: *An invitation email has been sent.*

1. Tell the teacher to look for it, including in spam.
2. The invitation creates their authentication account, **unconfirmed**. Their row in
   your roster stays *Invited* until they open the link in the email.
3. Opening the link confirms the address. A database trigger then **claims the
   outstanding invitation** — setting `user_id`, flipping `status` to `active`,
   stamping `activated_at` and clearing `invited_email` (migration `0039`).
4. In the app they see *This invitation link is for …* and press **Continue as …**, then
   choose a password. If their account has an authenticator app, they are asked for its
   six-digit code first. Then they land in the onboarding wizard (section 5).

Two things to tell them:

- The link works once. Reloading the page before pressing **Continue** loses it.
- If it has expired or was lost: while the row says *Invited*, press **Revoke invite**
  and invite them again; once it says *Active*, press **Reset password**. Either sends
  a new link.

The invitation link goes to the **Site URL** set in Supabase
(`docs/DEPLOYMENT.md` section 9a).

---

## 3. When `emailSent` is false — the owner-assisted fallback

The screen says: *Email delivery is not available. Share the sign-in link with the
teacher yourself.*

**This is an expected outcome, not a bug.** A Supabase free project has a small
built-in email quota and may have no custom SMTP configured at all. The common
reasons for `emailSent: false` are:

- the project's built-in email allowance for the period is used up;
- no SMTP provider is configured and the built-in sender is rate limited;
- an authentication account already exists for that address (Supabase refuses to
  "invite" an existing user) — see section 3.3, which needs a different fix;
- Supabase Auth was briefly unreachable.

The membership row exists either way. What is missing is the email, and usually the
teacher's **authentication account**. The application cannot create one for them: the
sign-in screen sends magic links with `shouldCreateUser: false`, deliberately, so
that nobody can self-register by typing an address. So you create the account.

### 3.1 Create the account yourself in Supabase Studio

**Owner-run. Unverified.**

1. Open Supabase Studio → **Authentication → Users**.
2. Choose **Add user** → create a new user (labels vary between dashboard versions).
   Use **exactly the same email address** you invited. The claim compares it with the
   lower-cased invitation.
3. Tick the option to confirm the email address automatically — otherwise the account
   cannot sign in until a confirmation email arrives, which is the problem you are
   working around.
4. Set a temporary password. **Do not use Studio's *Send magic link*:** the app now
   accepts only invitation and password-recovery links sent from outside it, and
   refuses a magic link with *That kind of link cannot sign you in to LessonWell.*
5. Confirming the account fires the claim trigger. Check your roster in the Admin area:
   the teacher should now show as **Active** rather than *Invited*. If they do, you
   are done.
6. Pass the temporary password to the teacher in person, or by a channel that is not
   the email account you have just worked around. Tell them to change it from
   **Settings** on first sign-in. Do not send a password and the address it belongs to
   in the same message.

### 3.2 Or configure SMTP once and stop doing this

**Owner-run. Unverified. Only worth it if you will be inviting people regularly.**
Supabase Studio → Project Settings → Authentication → SMTP settings accepts any SMTP
host. A free tier of a transactional email provider, or your school's own mail
server, removes the quota problem permanently. Nothing in the application needs to
change; `emailSent` simply starts coming back true. Check that whatever you choose is
genuinely free, since the budget for this system is zero.

### 3.3 If the teacher already had an account

The trigger runs when an account is created already confirmed, or when its address is
first confirmed. An account that was confirmed **before** the invitation existed — for
instance from an invitation that was accepted and later removed — fires nothing.

Ask the teacher to sign in. When the app finds a signed-in account with no membership,
it claims the outstanding invitation for that account's confirmed address by itself.

If the row still says *Invited*, you can link the two by hand, once, in Supabase Studio
→ **SQL Editor**. **Owner-run. Unverified. Read it before you run it, and substitute the
address in both places:**

```sql
update memberships m
   set user_id       = u.id,
       status        = 'active',
       activated_at  = now(),
       invited_email = null
  from auth.users u
 where lower(u.email)   = lower('teacher@your-school.example')
   and u.email_confirmed_at is not null
   and m.invited_email  = lower('teacher@your-school.example')
   and m.user_id is null
   and m.status = 'invited';
```

It should report one row updated. If it reports zero, either no account with that
address exists, **the account is not confirmed**, or there is no outstanding invitation
for it. Do not remove the confirmation condition: an unconfirmed address is not proof
that anyone holds that inbox. Confirm the account properly instead (the teacher opens
their invitation, or section 3.1).

---

## 4. Revoking an invitation

1. In the Admin area, an *Invited* row offers a revoke action.
2. It calls `DELETE /api/admin/invites/:id` and deletes the membership row outright.
3. Only an **unclaimed** invitation can be revoked this way. Once the teacher has
   opened their link and the row says *Active*, the request is refused with `conflict` and the message *only an
   outstanding invite can be revoked*. Suspend them instead (section 6) — that is the
   reversible action, and it keeps their work.
4. An audit event `teacher.invite_revoke` is recorded.
5. Revoking does not delete any authentication account that was already created. If
   you re-invite an address whose account is still unconfirmed, Supabase is expected to
   send a fresh invitation (**unverified**). If the account is already confirmed, see
   section 3.3.

---

## 5. What the teacher sees

1. **The Teaching sign-in screen at `/`.** Sign in with a password or choose
   *Email me a sign-in link*.
   Whichever they choose, the screen says the same thing about whether an address has
   an account, so it cannot be used to work out who teaches at the school. A sign-in
   link asked for here opens only in the same browser it was asked from.
2. **The onboarding wizard**, shown once, on first sign-in, until it is completed.
   Four steps, with a progress indicator reading *Step n of 4*:
   1. **You** — their display name and preferred language.
   2. **Subjects** — pick from the shared subject catalogue your bootstrap seeded, or
      add a private subject of their own.
   3. **A class** — one class: subject, grade and section.
   4. **Timetable** — one timetable slot: weekday, start time and end time
      (pre-filled with 09:30–10:10 as a sensible first entry).
3. The wizard asks for the minimum needed to make the **Today** screen useful. A full
   week's timetable can be built or imported later from the Planner; requiring it
   up front would make a poor first five minutes.
4. After onboarding, **Today** shows the next period, the timetable, preparation
   and due tasks. Use **Plan & resume** to pick up a draft or start a lesson.
   Drag the floating assistant if it covers a control. The browser remembers
   its position.
5. Reminders are off until the teacher switches them on themselves in Settings and
   the browser grants notification permission. They also require the three VAPID
   values to be configured (`docs/DEPLOYMENT.md` section 6).

---

## 6. Suspending and reactivating a teacher

Suspension is the right action for a teacher who has left, is on long leave, or whose
account you believe is compromised.

1. In the Admin area, choose **Suspend** on an active row. You may record a short
   reason, which is stored on the membership and shown in your roster.
2. It calls `PATCH /api/admin/teachers/:id/status` with `{ "status": "suspended" }`.
3. **It takes effect on that teacher's very next request.** Membership is re-read
   from the database on every single request, so a session issued before the
   suspension stops working immediately. There is no session-invalidation step to
   remember and no waiting period.
4. What the suspended teacher sees: *This account is suspended. Please contact your
   school administrator.*
5. What else stops, without any separate cleanup on your part:
   - morning reminders — the reminder sweep only considers active members;
   - attachment downloads and uploads — the storage policies require an active
     membership, so signed URLs stop being issued and a direct storage call is
     refused as well;
   - all AI requests, since every authenticated route goes through the same check.
6. **Nothing is deleted.** Their lessons, resources, quiz results and timetable stay
   exactly as they are.
7. To reactivate, choose **Reactivate**, which sends `{ "status": "active" }`. The
   suspension reason and timestamp are cleared and access resumes on the next
   request. Reminders resume on the next sweep.
8. Two guard rails you cannot override from the application:
   - a Super Admin cannot suspend **their own** account;
   - the **last active Super Admin** cannot be suspended.

   Both exist so the school cannot be locked out of its own administration.
9. Audit events `teacher.suspend` and `teacher.reactivate` record the actor, the
   target, the status change and the reason.

---

## 7. Checking your work

1. **The roster.** Admin area → the teacher list. Statuses are *Invited*, *Active*
   and *Suspended*, with the invitation date and, for a suspended row, the reason.
2. **The audit log.** Admin area → the audit view, or `GET /api/admin/audit`, shows
   the most recent 200 events for your workspace: `teacher.invite`,
   `teacher.invite_revoke`, `teacher.suspend`, `teacher.reactivate`,
   `school.settings_update`, `school.ai_limits_update` and `admin.bootstrap`.
3. **When an invitation seems stuck**, work through it in this order:
   1. Does the roster still say *Invited*? If it says *Active*, the claim worked. If
      they have no password, press **Reset password**.
   2. Does an account for that exact lower-cased address exist in Supabase Studio →
      Authentication → Users? If not, section 3.1.
   3. Does it exist but is unconfirmed, while the roster says *Invited*? That is
      normal: they have not opened the link. Revoke and invite again.
   4. Is it confirmed, while the roster still says *Invited*? Section 3.3.
   5. Is the address spelled the way you think it is? Compare the roster's
      `invited_email` with the account's email character by character.
