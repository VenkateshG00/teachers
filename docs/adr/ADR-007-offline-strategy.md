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

**Starting with no connection** (added December 2026). One `localStorage` record holds
the account id, the language and the public configuration — no token, name or address.
With no server, and while the stored session is not known to be gone or to belong to
someone else, the app opens in an `offline` phase that shows Downloads and Class Mode
only. The record is removed on sign-out, on an account switch, and when the app learns
the account is suspended, not a member or signed out.

**A download is a snapshot.** When the server can be reached it is asked first, copies
are checked again from Downloads and after a save, and a lesson or quiz that is refused
(gone or no longer approved) is removed from the device.

## Consequences

Good:
- The Cache Storage API holds only what an anonymous visitor would be served.
- Account switching is handled before any screen renders
  ([src/lib/app-state.tsx](../../src/lib/app-state.tsx)), and the key prefix means
  a different account's records never match a query even before the clear runs.
  A session that merely ends does not clear downloads; sign-out and a different
  account do.
- "Ready offline" is verified by reading every part back after writing, so a
  partial download reports as incomplete rather than failing in front of a class.

Bad:
- More application code than a declarative caching rule.
- Offline content refreshes only when the app is open with a connection. A copy
  that could not be brought up to date is marked as out of date.
- A device that never reaches the server cannot learn of a suspension, so a
  suspended teacher's downloads stay readable on it. This is a deliberate trade —
  the alternative is a lesson vanishing mid-class — and is surfaced on the
  Downloads screen.

## Verification status

Reopening a saved lesson offline and switching accounts on a shared device are
testable in a browser today. **The airplane-mode test on a physical Android
device has not been performed** and is recorded as outstanding in
[docs/STATUS.md](../STATUS.md).
