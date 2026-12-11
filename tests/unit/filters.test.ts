/**
 * What a filter looks like on the wire.
 *
 * Quoting a single value made PostgREST compare the quotes too, so a search for
 * two words, an address in `invited_email` and a push endpoint all matched
 * nothing. Nothing failed loudly: an empty result is a valid answer.
 */

import { describe, expect, it } from 'vitest';
import { callRoute, filterValue } from '../support/route-harness.js';

describe('a single-value filter', () => {
  it('sends a search with spaces and punctuation unquoted', async () => {
    const result = await callRoute({ path: '/api/lessons?search=Fractions%2C%20part%202.' });
    expect(filterValue(result.one('lessons'), 'title')).toBe('ilike.*Fractions, part 2.*');
  });

  it('keeps a value with & and = inside its own parameter', async () => {
    const result = await callRoute({ path: '/api/lessons?search=a%26owner_id%3Dx' });
    const call = result.one('lessons');
    expect(filterValue(call, 'title')).toBe('ilike.*a&owner_id=x*');
    expect(call.filters.filter(([column]) => column === 'owner_id').every(([, v]) => v !== 'x')).toBe(true);
  });
});
