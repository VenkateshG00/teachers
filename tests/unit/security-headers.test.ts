/**
 * The security header policy.
 *
 * Static assets do not pass through the Worker, so the policy is applied twice:
 * by the Worker for `/api`, and by a generated `_headers` file for everything
 * else. These tests assert the two agree, because the failure mode when they
 * drift is silent — the HTML simply ships without a Content-Security-Policy,
 * which is exactly what happened before this file existed.
 */

import { describe, it, expect } from 'vitest';
import { securityHeaders, renderHeadersFile, headersFileProblem } from '../../shared/security-headers.mjs';

const SUPABASE = 'https://project-ref.supabase.co';

describe('the header set', () => {
  it('includes every header the audit relies on', () => {
    const headers = securityHeaders(SUPABASE, true);
    for (const name of [
      'content-security-policy',
      'x-content-type-options',
      'referrer-policy',
      'x-frame-options',
      'permissions-policy',
      'cross-origin-opener-policy',
      'cross-origin-resource-policy',
    ]) {
      expect(headers[name], `${name} is missing`).toBeTruthy();
    }
  });

  it('sends HSTS in production only', () => {
    expect(securityHeaders(SUPABASE, true)['strict-transport-security']).toBeTruthy();
    // Over plain http in local development HSTS would pin the browser to https
    // for localhost, which is a nuisance to undo.
    expect(securityHeaders(SUPABASE, false)['strict-transport-security']).toBeUndefined();
  });
});

describe('the content security policy', () => {
  const csp = (url?: string): string =>
    securityHeaders(url, true)['content-security-policy'] ?? '';

  it('forbids inline and remote script', () => {
    expect(csp(SUPABASE)).toContain("script-src 'self'");
    expect(csp(SUPABASE)).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp(SUPABASE)).not.toContain('unsafe-eval');
  });

  it('blocks framing and plugin content', () => {
    expect(csp(SUPABASE)).toContain("frame-ancestors 'none'");
    expect(csp(SUPABASE)).toContain("object-src 'none'");
  });

  it('allows the browser to reach Supabase and Open-Meteo, and nothing else', () => {
    // Auth and signed Storage downloads go direct from the browser.
    expect(csp(SUPABASE)).toContain('connect-src');
    expect(csp(SUPABASE)).toContain('https://project-ref.supabase.co');
    expect(csp(SUPABASE)).toContain('wss://project-ref.supabase.co');
    // The weather/place-search providers behind the header greeting
    // (src/lib/weather.ts) -- need no key, so they are allowed unconditionally.
    expect(csp(SUPABASE)).toContain('https://api.open-meteo.com');
    expect(csp(SUPABASE)).toContain('https://geocoding-api.open-meteo.com');
    expect(csp(SUPABASE)).toContain('https://nominatim.openstreetmap.org');
    // The AI provider is never contacted from the browser.
    expect(csp(SUPABASE)).not.toContain('googleapis');
  });

  it('degrades safely when no Supabase URL is configured', () => {
    expect(csp(undefined)).toContain("connect-src 'self'");
    expect(csp('not a url')).toContain("connect-src 'self'");
  });
});

describe('the generated _headers file', () => {
  const file = renderHeadersFile(SUPABASE, true);

  it('applies the policy to every path', () => {
    expect(file).toMatch(/^\/\*$/m);
  });

  it('carries every header the Worker sends', () => {
    // This is the assertion that keeps the two paths honest. If a header is
    // added to the Worker's set and not to the file, static assets silently
    // stop carrying it.
    for (const [name, value] of Object.entries(securityHeaders(SUPABASE, true))) {
      expect(file, `_headers is missing ${name}`).toContain(`${name}: ${value}`);
    }
  });

  it('caches hashed assets hard and HTML not at all', () => {
    expect(file).toContain('/assets/*');
    expect(file).toContain('max-age=31536000, immutable');
    // A cached index.html would mean a deployment never reaches anyone.
    expect(file).toContain('/index.html');
    expect(file).toContain('max-age=0, must-revalidate');
  });

  it('never caches the service worker', () => {
    const swSection = file.slice(file.indexOf('/sw.js'));
    expect(swSection).toContain('must-revalidate');
  });
});

/*
 * The check that would have caught a live outage.
 *
 * `securityHeaders()` was always correct. `scripts/build-sw.mjs` called it
 * with `process.env.SUPABASE_URL`, which lives in `.env.local` and which a
 * plain Node script does not load — so every build emitted
 * `connect-src 'self'`, the deployed app could not reach Supabase at all, and
 * NOBODY COULD SIGN IN. The interface said only "Sign-in could not be
 * completed", because a CSP-blocked fetch is just a network error.
 *
 * Every test in this file passed throughout. They tested the function; the
 * build was what was wrong. So the build's own guard is now a function, and
 * these test it.
 */
describe('headersFileProblem', () => {
  const good = renderHeadersFile('https://project-ref.supabase.co', true);

  it('passes a file built with a Supabase URL', () => {
    expect(headersFileProblem(good)).toBeNull();
  });

  it('REFUSES a file built without one, which is the outage', () => {
    const problem = headersFileProblem(renderHeadersFile(undefined, true));
    expect(problem).toContain('connect-src');
  });

  it('is not fooled by the weather/place-search providers’ own always-present origins', () => {
    // Added for the header greeting (shared/security-headers.mjs): these
    // origins are in `connect-src` whether or not SUPABASE_URL was ever read,
    // so on their own they must not satisfy this check -- that is exactly the
    // outage above, just hidden behind a different https:// origin.
    const problem = headersFileProblem(renderHeadersFile(undefined, true));
    expect(problem).not.toBeNull();
  });

  it('refuses one built from a malformed URL, which fails the same way', () => {
    expect(headersFileProblem(renderHeadersFile('not a url', true))).toContain('connect-src');
  });

  it('still refuses a file missing a header entirely', () => {
    expect(headersFileProblem('/*\n  x-frame-options: DENY\n')).toContain(
      'content-security-policy',
    );
  });

  it('is not fooled by the Supabase origin appearing in some other directive', () => {
    // `img-src https://...` must not satisfy a check about connect-src.
    const sneaky = good.replace(
      /connect-src [^;]*/,
      "connect-src 'self'",
    );
    expect(headersFileProblem(sneaky)).toContain('connect-src');
  });
});
