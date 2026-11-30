/**
 * Searching DIKSHA, the Government of India's school content platform.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: copy anything.
 *
 * DIKSHA marks most of its content CC BY 4.0, but the textbooks themselves
 * carry "All rights reserved", and SCERT Telangana's own site says use "as a
 * part of digital content packages or software is strictly prohibited" —
 * wording that describes software like this one. Those two statements
 * contradict each other and only the department can resolve it.
 *
 * So this searches, and stores a TITLE AND A URL. The content stays on
 * DIKSHA's servers and is served by DIKSHA to the teacher's browser. No copy
 * is made, so the question of whether we may copy never arises. If the
 * department later confirms the CC BY grant in writing, importing becomes a
 * separate, deliberate change rather than something that happened by default.
 *
 * WHY THE WORKER PROXIES IT rather than the browser calling DIKSHA directly:
 * the CSP is `connect-src 'self' <supabase>`, and widening it to a third-party
 * origin to save one hop would weaken the policy for every page. Proxying also
 * means a teacher's browser never contacts diksha.gov.in TO SEARCH, so their
 * queries are not handed to a third party as a side effect of browsing.
 *
 * That is a claim about the SEARCH only. Opening an item is a direct
 * navigation to diksha.gov.in and necessarily tells them the teacher's IP and
 * what they chose to read — which is unavoidable for content DIKSHA serves,
 * and is why `rel="noopener noreferrer"` is on that link.
 */

import { ApiError } from '../../shared/errors.js';
import { DikshaSearchQuerySchema } from '../../shared/api.js';
import { json, parseQuery, Router } from '../http.js';
import { enforceRateLimit } from '../ratelimit.js';
import type { AuthedContext } from '../context.js';

const DIKSHA_SEARCH = 'https://diksha.gov.in/api/content/v1/search';

/** Where a teacher is sent to view an item. */
const DIKSHA_PLAY = 'https://diksha.gov.in/play/content/';

/**
 * Only content that can be opened and read. DIKSHA also indexes collections,
 * question sets and course units, which either need the DIKSHA app or resolve
 * to something a teacher cannot simply look at.
 */
const CATEGORIES = ['Explanation Content', 'Learning Resource', 'eTextbook', 'Digital Textbook'];

/** A result, trimmed to what a link needs. Nothing else is kept or forwarded. */
interface DikshaItem {
  readonly id: string;
  readonly title: string;
  readonly subject: string;
  readonly grade: string;
  readonly medium: string;
  readonly board: string;
  readonly licence: string;
  readonly url: string;
}

interface DikshaRaw {
  identifier?: string;
  name?: string;
  subject?: string[] | string;
  gradeLevel?: string[];
  medium?: string[];
  board?: string;
  license?: string;
  primaryCategory?: string;
}

function first(value: string[] | string | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

export function registerDikshaRoutes(router: Router<AuthedContext>): void {
  router.get('/api/diksha/search', async (ctx) => {
    /*
     * Parsed BEFORE the limit is charged, so a malformed query string does not
     * cost a teacher a unit of a bucket they will want in a moment.
     */
    const query = parseQuery(ctx.url, DikshaSearchQuerySchema);

    /*
     * Its OWN bucket. Rate limited because every request here costs someone
     * else's service and a teacher holding a key down should not make this
     * school a nuisance to a government platform — but not the `ai` bucket,
     * which exists to protect a provider quota DIKSHA has nothing to do with.
     * Sharing it meant browsing DIKSHA locked a teacher out of drafting.
     */
    await enforceRateLimit(ctx.env, ctx.log, 'diksha', ctx.principal.user.userId);

    const filters: Record<string, string[]> = { primaryCategory: CATEGORIES };
    if (query.medium) filters.se_mediums = [query.medium];
    if (query.grade) filters.se_gradeLevels = [`Class ${query.grade}`];
    if (query.subject) filters.se_subjects = [query.subject];
    if (query.board) filters.se_boards = [query.board];
    /*
     * Only CC BY 4.0 is requested. It does not settle the contradiction above
     * — this still links rather than copies — but there is no reason to put an
     * item in front of a teacher whose own metadata says it is restricted.
     */
    filters.license = ['CC BY 4.0'];

    let response: Response;
    try {
      response = await fetch(DIKSHA_SEARCH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          request: {
            query: query.q || undefined,
            filters,
            limit: query.limit,
            fields: [
              'identifier',
              'name',
              'subject',
              'gradeLevel',
              'medium',
              'board',
              'license',
              'primaryCategory',
            ],
          },
        }),
        // A government platform under load must not hold a teacher's screen.
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new ApiError('upstream_unavailable', { detail: 'diksha did not respond' });
    }

    if (!response.ok) {
      throw new ApiError('upstream_unavailable', { detail: `diksha http ${response.status}` });
    }

    let body: { result?: { count?: number; content?: DikshaRaw[] } };
    try {
      body = await response.json<{ result?: { count?: number; content?: DikshaRaw[] } }>();
    } catch {
      throw new ApiError('upstream_unavailable', { detail: 'diksha sent something unreadable' });
    }

    const items: DikshaItem[] = (body.result?.content ?? [])
      // An item with no identifier cannot be linked to, so it is not a result.
      .filter((raw) => typeof raw.identifier === 'string' && raw.identifier.length > 0)
      .map((raw) => ({
        id: raw.identifier!,
        /*
         * Trimmed. Live DIKSHA names begin with tabs and runs of spaces
         * ("\tChapter 7   Measurement "), and `CreateResourceLinkSchema.title`
         * is `.trim().min(1)` — so a whitespace-only name reached the save and
         * failed with "Could not save that link" for no visible reason.
         */
        title: ((raw.name ?? '').trim() || 'Untitled').slice(0, 200),
        subject: first(raw.subject),
        /*
         * The grade the teacher SEARCHED for, when they searched for one.
         *
         * `gradeLevel` is routinely multi-valued and is NOT ordered relative to
         * the filter: a Class 1 search returns records whose array begins
         * ["Class 9","Others","Class 10","CPD","Class 1",…], so taking [0] filed
         * a Class 1 resource under grade "9" — or under "Others", which matches
         * no class at all.
         */
        grade: query.grade
          ? `Class ${query.grade}`
          : first(raw.gradeLevel),
        medium: query.medium || first(raw.medium),
        board: raw.board ?? '',
        licence: raw.license ?? '',
        url: `${DIKSHA_PLAY}${encodeURIComponent(raw.identifier!)}`,
      }));

    ctx.log.info({ code: 'diksha.search', count: items.length });

    return json({
      items,
      /*
       * The total DIKSHA reports, so a teacher can tell "nothing matches" from
       * "there are thousands, narrow it down".
       */
      total: body.result?.count ?? items.length,
    });
  });
}
