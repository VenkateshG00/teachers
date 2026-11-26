# The AI provider

Who this is for: the school administrator. AI drafting is **optional**. The
application is fully usable without it, and is designed so that losing it degrades
the experience rather than breaking it.

**Status (as at 2026-11-27): no Gemini key has been configured and no live provider
call has been made from this project.** Everything describing the provider's own
behaviour — rate limits, delivery, error codes in practice — is **unverified** and
must be checked against your own Google AI Studio account.

---

## 1. How AI is wired in

1. All provider calls happen **server-side, in the Cloudflare Worker**. The API key
   is a Worker secret and never reaches the browser.
2. The provider sits behind a narrow interface, `AiProvider` in
   `worker/ai/provider.ts`. A provider is a function from a bounded request to
   validated JSON. It has **no tools, no callbacks, and no access to the database or
   the request context.** That is the structural reason a prompt injection hidden in
   a textbook extract a teacher pastes in can, at worst, produce bad lesson text:
   there is nothing for the model to call.
3. The model is asked for structured output against a JSON schema, and its answer is
   **re-validated** against the application's own schemas on return. Output that does
   not fit is rejected rather than shown.
4. Generation never writes a lesson. It returns a **draft**; the teacher reviews it
   and saves through the ordinary lesson endpoints. Teacher approval is structural,
   not a setting.
5. Safety filters are set to block at medium-and-above for harassment, hate speech
   and dangerous content, and at low-and-above for sexually explicit content, because
   this produces classroom material for children. The defaults are loosened nowhere.

Which secrets and variables are involved:

| Name | Where | Effect |
| --- | --- | --- |
| `GEMINI_API_KEY` | Worker secret | Without it the `ai` capability is false and every AI endpoint returns `feature_not_configured`. |
| `AI_PROVIDER` | `wrangler.jsonc` → `vars` | `gemini` is the only implemented value. Any other value makes every AI call fail with `feature_not_configured` deliberately, rather than silently falling back to something else. |
| `AI_MODEL` | `wrangler.jsonc` → `vars` | Defaults to `gemini-2.5-flash`. |
| `AI_ENABLED` | `wrangler.jsonc` → `vars` | The exact string `false` forces AI off regardless of the key. Section 5. |

---

## 2. Getting a Gemini API key

**Owner-run. Not yet performed.**

1. Sign in to Google AI Studio with the Google account you want to own this key —
   ideally a school account rather than a personal one, because whoever controls that
   account controls the key.
2. Create an API key from AI Studio's API keys page, for a project with **no billing
   enabled**. Leaving billing off is what keeps this inside the zero-cost budget. If
   Google ever requires billing to use the API at all, the correct response is to turn
   AI off (section 5), not to enable billing.
3. Copy the key once and set it as a Worker secret. The command prompts for the value
   and does not echo it:

   ```bash
   npx wrangler secret put GEMINI_API_KEY
   ```

4. Redeploy so the Worker picks it up:

   ```bash
   npm run deploy
   ```

5. Confirm the capability is now on:

   ```bash
   curl -s https://<your-worker-host>/api/health
   ```

   `capabilities.ai` should be `true`. If it is `false` while the key is set, check
   that `AI_ENABLED` in `wrangler.jsonc` is not `"false"`.

Never paste the key into `wrangler.jsonc`, `.env`, a commit, or a support message.
The adapter sends it in the `x-goog-api-key` **header** rather than a query
parameter, specifically so it cannot end up in an intermediate access log.

---

## 3. Finding your real rate limits

Read this section before you set any quota.

**Verified 2026-11-26, and stated with that caveat:** Google's free-tier limits for
the Gemini Flash models have been **reduced substantially**, and recent third-party
reports put Flash models at roughly **20 requests per project per day**, with
per-minute limits as well. Google does **not** guarantee free-tier limits, and the
sources available disagree with each other about the current figures.

Because of that, **this application does not hardcode a number anywhere.** There is
no built-in assumption about how many requests a day you get. The quota that is
enforced is the one **you** set, per workspace, in the Admin area. Setting it
correctly is your job, and it cannot be done from the code.

To find your real figure:

1. Open Google AI Studio and go to its rate limits page for your project — it is the
   page that lists requests per minute, requests per day and tokens per minute for
   each model, for your tier.
2. Read the row for the model named in `AI_MODEL` (by default
   `gemini-2.5-flash`). The **requests per day** figure for that model, on your
   project, is the only number that matters here. Do not use a figure from a blog
   post, from this document, or from anyone else's project.
3. Write it down with the date you read it. Re-check it every few months: it has
   already been cut once, and it can be cut again without notice.
4. Remember it is a **per-project** limit, not per-user. Every teacher in your school
   shares it, because they share one API key.

---

## 4. Setting the workspace quotas to match

LessonWell enforces two limits of its own, which exist to stop one teacher consuming
the whole school's provider allowance before second period:

| Setting | Database column | Default | Allowed range |
| --- | --- | --- | --- |
| AI requests per teacher per day | `workspaces.ai_per_teacher_per_day` | 25 | 0–500 |
| AI requests per workspace per day | `workspaces.ai_per_workspace_per_day` | 60 | 0–2000 |

**The defaults are higher than the free-tier figure reported above, and are not a
recommendation.** They exist so the column has a value. You must lower them to match
what your project actually gets.

1. Sign in as Super Admin, open the **Admin** area and find the AI limits.
2. Set the **per workspace per day** figure to something at or below the real
   requests-per-day limit you read in section 3. Leaving a few requests of headroom
   is sensible, because the provider's own counter and yours will not agree exactly.
3. Set the **per teacher per day** figure to the workspace figure divided by roughly
   the number of teachers who will use drafting on a given day, with a floor that is
   still useful — there is no point in a limit of one.
4. Save. The change takes effect on the next request; there is nothing to redeploy.
   An audit event `school.ai_limits_update` records it.

### How the counting works, exactly

1. Every AI request first goes through `app_ai_reserve`, which runs **inside a
   per-workspace lock** in Postgres. Two requests arriving at once therefore cannot
   both slip past the same limit — the counting happens inside the lock, not in the
   application.
2. Usage is counted as rows in `ai_usage` for today's date: per teacher for the
   teacher limit, per workspace for the workspace limit.
3. "Today" is computed in the Worker's configured timezone (`SCHOOL_TIMEZONE`), so the
   allowance resets at local midnight, not UTC midnight.
4. When either limit is reached, the request is refused with `ai_quota_exhausted`
   (HTTP 429) and the teacher is told: *The free daily AI limit has been reached.
   Planning, editing and saved lessons still work.* No provider call is made, so
   your provider allowance is not touched either.
5. Separately, each teacher is rate limited to 10 AI requests per minute, to stop a
   stuck client burning the day's allowance in seconds.
6. **Be aware when planning:** an attempt that reaches the provider and then fails —
   a timeout, an HTTP error, or unusable output — still records a usage row, so it
   **does** count against the day's allowance. (A comment in
   `worker/ai/service.ts` states that a timeout does not consume the allowance; the
   SQL in `app_ai_complete` shows that it does, because a usage row is inserted for
   every terminal status. Plan on the basis that failed attempts count.) Requests
   refused by your own quota, and replays (section 6), cost nothing.
7. **Admin → usage** shows a 30-day summary: total calls, calls per day and calls per
   teacher. It records counts, modes, models, latencies and token counts — never
   prompts or lesson content.

### Setting a quota to zero is your instant off switch

Setting either quota to `0` makes every AI request return `ai_quota_exhausted`
immediately, with no provider call and no deployment. It is reversible from the same
screen in seconds. Use it when you discover mid-morning that the provider allowance
is gone; use the `AI_ENABLED` kill switch (section 5) when AI should stay off for
longer.

---

## 5. The kill switch

`AI_ENABLED=false` turns AI off whatever else is configured. The `ai` capability
becomes false, every AI endpoint returns `feature_not_configured`, and the UI shows
the manual editor instead of an error.

1. Edit `wrangler.jsonc` and change the `vars` entry:

   ```jsonc
   "AI_ENABLED": "false",
   ```

2. Redeploy:

   ```bash
   npm run deploy
   ```

3. Confirm:

   ```bash
   curl -s https://<your-worker-host>/api/health
   ```

   `capabilities.ai` should now be `false`.

4. To turn it back on, set it to `"true"` (or remove the line — absent means enabled)
   and redeploy.

Only the exact string `false` disables it. `"0"`, `"no"` and `"FALSE"` do **not**.

Which switch to use:

| Situation | Use |
| --- | --- |
| Provider allowance gone for today; want it back tomorrow | Set the workspace quota to 0, raise it again tomorrow. No deploy. |
| Provider misbehaving, or you want AI off for a term | `AI_ENABLED=false` and redeploy. |
| Key leaked | Revoke it in AI Studio, then `npx wrangler secret delete GEMINI_API_KEY`, then redeploy. The capability goes false on its own. |

Removing the key alone is enough to disable AI; `AI_ENABLED=false` exists so you can
switch it off without destroying a working key.

---

## 6. What degrades, and what does not

When AI is unavailable — no key, kill switch on, quota exhausted, provider down, or
provider returning nonsense — **everything else in LessonWell keeps working**:

- planning and the timetable, including carry-forwards and period exceptions;
- writing and editing lessons by hand in the lesson editor, with every section type
  available;
- **Class Mode** — teaching from a saved lesson, which never calls the provider;
- every saved lesson, quiz, resource, attachment and task;
- quizzes, marking and review;
- spreadsheet import, printing and worksheets;
- offline use of downloaded lessons;
- reminders, roster administration, backups.

What is unavailable is the drafting assistance: generating a lesson draft,
regenerating one section, generating a quiz, translating, and asking a question.
Each returns a specific, honest message rather than a generic failure:

| Code | HTTP | What the teacher is told |
| --- | --- | --- |
| `feature_not_configured` | 503 | *This feature has not been configured by your administrator.* |
| `ai_quota_exhausted` | 429 | *The free daily AI limit has been reached. Planning, editing and saved lessons still work.* |
| `ai_timeout` | 504 | *The AI took too long to respond. Try a shorter request.* (The hard timeout is 45 seconds.) |
| `ai_unavailable` | 503 | *The AI assistant is unavailable right now. You can still write the lesson yourself.* |
| `ai_invalid_output` | 502 | *The AI returned something unusable. Try again or write the section yourself.* |
| `conflict` | 409 | *The same request is already running.* Section 7. |

One smaller degradation worth knowing: if a generated lesson section contains a
diagram that fails its consistency checks, the **diagram is dropped and the text is
kept**. A lesson with correct text and no picture is still useful, and the
alternative would be spending another unit of a very small daily allowance on a
retry.

---

## 7. Idempotency: why a retry does not double-spend the quota

Every AI request from the browser carries an **idempotency key** generated by the
client. On the server, the sequence is always reserve, call, complete:

1. **Reserve.** `app_ai_reserve` looks for an existing request with this
   `(workspace, user, idempotency key)`:
   - **Replay** — the key was used before, the content hash matches, and that attempt
     succeeded. The stored response is returned unchanged. **No provider call, no
     quota consumed.** This is what makes a refreshed tab, a flaky mobile
     connection, or an impatient second tap return the identical draft rather than
     producing a second lesson and spending a second unit.
   - **In flight** — the same key is already running. The second submission is
     refused with `conflict`, so two provider calls cannot overlap for one request.
   - **Key reused** — the same key with *different* content. Refused as an invalid
     request, because silently answering it would let a buggy client overwrite one
     draft with another.
   - **Quota** — refused with `ai_quota_exhausted`, before any provider call.
   - **Allowed** — a `pending` row is inserted, holding the slot.
2. **Call.** The provider runs with a 45-second hard timeout and no authority.
3. **Complete.** `app_ai_complete` stores the response for future replay and records
   the usage row.

The fingerprint that is hashed covers everything that defines the request and
deliberately **excludes the idempotency key itself**, which is what lets the server
tell "the same request again" from "a different request with a recycled key".

A previously **failed** attempt may be retried with the same key: the old row is
removed and a new reservation is made. Each such retry records its own usage row, so
each one costs a unit.

If the Worker is interrupted between steps 2 and 3, a `pending` row is left behind and
that key reports `conflict` until it expires after 24 hours (swept by
`app_prune_ephemeral`). This is deliberately fail-closed: the cost is one request
the teacher must start again, which the teacher does simply by **reloading the page**,
because that produces a fresh key. The alternative — failing open — risks
double-spending an allowance that may be only about twenty requests a day.

---

## 8. Adding a different provider later

The interface exists so that a different provider can be added **when there is a real
need and an approved free configuration** — not as speculative abstraction.

To add one:

1. Write an adapter that returns an `AiProvider` from `worker/ai/provider.ts`:

   ```ts
   export interface AiProvider {
     readonly name: string;
     readonly model: string;
     generate(request: AiRequest): Promise<AiOutcome>;
   }
   ```

   An `AiRequest` carries a developer-authored `system` string (never user input), a
   `user` string assembled by `worker/ai/prompts.ts` with untrusted parts delimited, a
   `responseSchema`, `maxOutputTokens`, `temperature` and `timeoutMs`.

2. Map the provider's failures onto the existing `AiOutcome` statuses, so the rest of
   the application needs no changes: `ok`, `quota` (the provider's own 429),
   `timeout`, `invalid_output` (blocked, truncated, not JSON, or off-schema), and
   `error`. `worker/ai/gemini.ts` is the worked example — about 130 lines, calling
   the REST endpoint directly rather than through an SDK, so that timeout behaviour
   stays under our control and there is one fewer dependency in the supply chain.

3. Add one `case` to `resolveProvider` in `worker/ai/service.ts`, keyed on the
   `AI_PROVIDER` value. Keep the existing `default`, which raises
   `feature_not_configured`: an unknown provider name must stay a configuration
   error, never a silent fallback to a different and possibly **paid** service.

4. Add the new provider's key as a Worker secret, and extend the capability
   derivation in `worker/env.ts` so the `ai` capability is only true when *that*
   provider's key is present. A feature must stay off until it is fully configured.

5. Give the adapter no tools, no callbacks, no database access and no request
   context. That constraint is the security property; an adapter that reaches outside
   it removes the reason prompt injection is contained.

6. Before switching, confirm the new provider genuinely has a free tier that does not
   require billing to be enabled. There is no paid fallback in this project, and
   enabling billing "just in case" is not an available option.
