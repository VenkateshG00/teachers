/**
 * A place, searched by name and picked from real results — never typed
 * coordinates, and never a browser geolocation prompt. Shared by two
 * screens that each own a different location for the weather shown in the
 * teacher header (src/App.tsx): the school's (Admin.tsx, one for the whole
 * workspace) and a teacher's own "home" (Settings.tsx, per account, 0043).
 *
 * Deliberately dumb: it reports a pick or a clear to its caller and holds no
 * opinion about when that gets saved — the two callers save differently (a
 * school setting vs. the signed-in teacher's own profile), and this is the
 * part that is identical between them.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Callout, Form, TextField } from './ui.js';
import { searchPlace } from '../lib/weather.js';
import type { PlaceMatch } from '../lib/weather.js';

export function placeLabel(place: PlaceMatch): string {
  return [place.name, place.admin1, place.country].filter(Boolean).join(', ');
}

export function LocationPicker({
  latitude,
  longitude,
  locationLabel,
  onPick,
  onClear,
  busy = false,
}: {
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly locationLabel: string;
  readonly onPick: (latitude: number, longitude: number, label: string) => void;
  readonly onClear: () => void;
  readonly busy?: boolean;
}): ReactNode {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async (): Promise<void> => {
    setSearching(true);
    setError(null);
    setResults([]);
    try {
      const matches = await searchPlace(query);
      setResults(matches);
      if (matches.length === 0) setError('No place matched that name.');
    } catch {
      setError('Could not search just now.');
    } finally {
      setSearching(false);
    }
  };

  const hasLocation = latitude !== null && longitude !== null;

  return (
    <div className="stack-sm">
      {hasLocation ? (
        <div className="row-between">
          <p>
            <strong>{locationLabel || 'Set'}</strong>{' '}
            <span className="text-sm text-muted">
              ({latitude.toFixed(2)}, {longitude.toFixed(2)})
            </span>
          </p>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClear}>
            Clear
          </Button>
        </div>
      ) : null}

      <Form onSubmit={() => void search()}>
        <TextField
          label="City or town"
          value={query}
          onChange={setQuery}
          placeholder="Vijayawada"
        />
        <Button
          type="submit"
          variant="secondary"
          loading={searching}
          disabled={query.trim().length < 2}
        >
          Search
        </Button>
      </Form>

      {error ? <Callout tone="danger">{error}</Callout> : null}

      {results.length > 0 ? (
        <ul className="plain-list">
          {results.map((place, i) => (
            <li key={i}>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  onPick(place.latitude, place.longitude, placeLabel(place));
                  setResults([]);
                  setQuery('');
                }}
              >
                {placeLabel(place)}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
