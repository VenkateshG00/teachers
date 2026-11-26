# ADR-001: One Cloudflare Worker serves both the PWA and `/api`

**Status:** Accepted

## Context

The brief requires a $0 operating budget, one stable HTTPS origin for an eventual
Trusted Web Activity, and a small, maintainable, single deployable app. The
obvious alternative split — static hosting on one origin, an API on another — is
the common shape and would have worked.

## Decision

A single Worker handles everything. Static assets are served through Cloudflare's
asset handling (`assets` binding in `wrangler.jsonc`), and `/api/*` is routed to
the Worker first via `run_worker_first`.

## Alternatives considered

- **Cloudflare Pages plus a separate Worker.** Two deployments to keep in step,
  two origins, and CORS between them.
- **Supabase Edge Functions for the API.** Would have kept everything in one
  vendor, but splits the origin from the PWA and ties the API's runtime to the
  database vendor.

## Consequences

Good:
- **There is no CORS configuration anywhere in this project**, because there is no
  cross-origin request to configure. A whole class of misconfiguration cannot occur.
- No cookies are used either, so there is no CSRF surface: authentication is an
  `Authorization` header, which a cross-site form post cannot set.
- The TWA has exactly one origin to verify with Digital Asset Links.
- One `wrangler deploy` ships the whole application.

Bad:
- The Worker is a single point of failure for both the app shell and the API.
  Mitigated by the service worker precaching the shell, so the app still opens
  and downloaded lessons still work if the Worker is unavailable.
- Asset routing and API routing share one config; `run_worker_first` must stay
  correct or `/api` would be shadowed by the SPA fallback.
