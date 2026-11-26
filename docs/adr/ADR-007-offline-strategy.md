# ADR-007: Private content lives in account-scoped IndexedDB

**Status:** Accepted

## Context

The brief requires explicit **Save for offline** and **Ready offline** states,
account-scoped storage cleared on sign-out or account switch, and specifically:
"Avoid broad runtime caching of authenticated APIs or private files."

A phone in a staffroom may be shared. Two teachers signing in on the same device
must not see each other's material.

## Decision

Two separate stores with different jobs:

- **The service worker precaches only the public app shell.**
  [src/sw.ts](../../src/sw.ts) has no `/api` fetch handler at all. The build uses
  `injectManifest`, not `generateSW`.
- **The application writes downloaded content to IndexedDB**
  ([src/lib/offline.ts](../../src/lib/offline.ts)), keyed
  `${userId}:${kind}:${id}`, and only when the teacher asks for it.

`generateSW` was rejected because it configures runtime caching declaratively,
and one over-broad pattern would quietly cache an authenticated response into the
HTTP cache where a later user of the device could read it. With no fetch handler,
that cannot happen by accident.

Quiz answers are stored under a **separate record kind** from the quiz itself,
mirroring the server's split, so the offline Class Mode read path cannot surface
them.

## Consequences

Good:
- The Cache Storage API holds only what an anonymous visitor would be served.
- Account switching is handled before any screen renders
  ([src/lib/app-state.tsx](../../src/lib/app-state.tsx)), and the key prefix means
  a different account's records never match a query even before the clear runs.
- "Ready offline" is verified by reading every part back after writing, so a
  partial download reports as incomplete rather than failing in front of a class.

Bad:
- More application code than a declarative caching rule.
- Offline content does not refresh on its own; a teacher who edits a lesson must
  download it again. The UI shows the saved date.
- A suspended teacher keeps readable downloads until they next sign in. This is a
  deliberate trade — the alternative is a lesson vanishing mid-class — and is
  documented in `docs/OPERATIONS.md` and surfaced to the teacher in the app.

## Verification status

Reopening a saved lesson offline and switching accounts on a shared device are
testable in a browser today. **The airplane-mode test on a physical Android
device has not been performed** and is recorded as outstanding in
[docs/STATUS.md](../STATUS.md).
