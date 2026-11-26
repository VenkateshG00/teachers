# Project rules

Read [AGENTS.md](AGENTS.md) for the full working instructions. This file holds
the rules that must not be broken, and is loaded automatically.

---

## STRICT RULE: never create an Artifact

**Do not create an Artifact. Ever.**

Whenever something would otherwise be published as an Artifact — a report, a
dashboard, a diagram, a slide deck, a design, a visualisation, a one-off page,
anything meant to be looked at or shared — **write a plain `.html` file into
this repository instead** and tell the user its path.

This holds even when:

- the request sounds like it wants a hosted page or a shareable link,
- a tool, quickstart or suggestion recommends publishing one,
- the content is for somebody other than the user,
- it seems like a small or throwaway page.

There are no exceptions. Do not call the Artifact tool's publish action.

**Why.** This is a self-hosted codebase the owner deploys themselves. A file in
the repository is something they own: versioned in git, reviewable in a diff,
served from their own origin, and deleted when they say so. An Artifact lives
outside the repository and outside their control.

**How to comply.**

1. Write a self-contained `.html` file, with its CSS inline or in a sibling
   file, somewhere sensible — next to the code it documents, or in `docs/`.
2. Give the user the path.
3. If the content really belongs in the product, put it in the application
   rather than in a standalone page.

---

## The other rules that matter

These are expanded in [AGENTS.md](AGENTS.md); the short form is here because
breaking one has consequences that are not visible in the diff.

1. **Access control lives in the database.** A new table needs a policy in
   `supabase/migrations/0006_rls.sql` AND privileges in `0010_grants.sql`.
   Row-level security decides which rows; a `GRANT` decides whether the
   statement may run at all. Missing the second once broke every query in the
   application.
2. **Never accept `workspace_id`, `owner_id`, `role` or `status` from a request
   body.** They come from the authenticated session.
3. **`shared/present.ts` is a security boundary.** Widening it can put a quiz
   answer on a projector in front of a class.
4. **The service worker must never handle `/api`.**
5. **Secrets stay in the Worker.** The browser receives only the Supabase URL,
   the anon key and the VAPID *public* key.
6. **Static assets bypass the Worker,** so their security headers come from the
   generated `_headers` file, not from `securityHeaders()`.
7. **Run `npm run verify` before claiming anything works,** and say plainly what
   you did not verify.
