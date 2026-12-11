/**
 * What the address bar holds when somebody arrives from an emailed link, and
 * what they still owe once they are in.
 *
 * WHY TOKENS ARRIVE IN THE URL AT ALL. An invitation, or a password reset sent
 * by the office, is requested by the Worker. A PKCE verifier has to live in the
 * browser that opens the link, which the Worker is not, so GoTrue answers with
 * the implicit flow: the session itself in the fragment. The supabase-js client
 * is PKCE and refuses that outright, so the app reads it here.
 *
 * `type` is whatever the URL says and proves nothing -- anybody can edit it. The
 * allowlist keeps other kinds of link out; what actually protects the person is
 * that auth.ts checks the token with the auth server and then asks them whether
 * the account named is theirs.
 */

export type LinkType = 'invite' | 'recovery';

export type LinkProblem = 'expired' | 'unsupported' | 'other_browser';

export type AuthLink =
  | {
      readonly kind: 'tokens';
      readonly type: LinkType;
      readonly accessToken: string;
      readonly refreshToken: string;
    }
  | { readonly kind: 'problem'; readonly reason: LinkProblem }
  /* A PKCE `?code=`, which is supabase-js's to exchange. */
  | { readonly kind: 'code' };

const ERROR_KEYS = ['error', 'error_code', 'error_description'] as const;

/**
 * `cleaned` is the address with every credential and error removed, or null if
 * there was nothing to remove.
 */
export function readAuthLink(href: string): { link: AuthLink | null; cleaned: string | null } {
  const url = new URL(href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const failed = ERROR_KEYS.some((key) => fragment.has(key) || url.searchParams.has(key));
  const hasTokens = fragment.has('access_token') || fragment.has('refresh_token');

  if (!failed && !hasTokens) {
    return { link: url.searchParams.has('code') ? { kind: 'code' } : null, cleaned: null };
  }

  for (const key of [...ERROR_KEYS, 'code', 'sb_flow_id']) url.searchParams.delete(key);
  const cleaned = `${url.pathname}${url.search}`;

  /* The provider's own description is not shown: anybody can write one into a URL. */
  if (failed) return { link: { kind: 'problem', reason: 'expired' }, cleaned };

  const type = fragment.get('type');
  const accessToken = fragment.get('access_token');
  const refreshToken = fragment.get('refresh_token');
  if ((type !== 'invite' && type !== 'recovery') || !accessToken || !refreshToken) {
    return { link: { kind: 'problem', reason: 'unsupported' }, cleaned };
  }
  return { link: { kind: 'tokens', type, accessToken, refreshToken }, cleaned };
}

/* --------------------------------------------------------- password still owed */

/*
 * Stored rather than held in React state. An event-driven flag was overwritten
 * by whichever load finished next -- the one already in flight, a token refresh,
 * the tab regaining focus -- and lost altogether on reload, leaving an invited
 * teacher with no password and a used-up link.
 */
const PASSWORD_OWED_KEY = 'lessonwell.passwordOwedBy';

export function requirePassword(userId: string): void {
  localStorage.setItem(PASSWORD_OWED_KEY, userId);
}

export function owesPassword(userId: string): boolean {
  return localStorage.getItem(PASSWORD_OWED_KEY) === userId;
}

export function clearPasswordOwed(): void {
  localStorage.removeItem(PASSWORD_OWED_KEY);
}
