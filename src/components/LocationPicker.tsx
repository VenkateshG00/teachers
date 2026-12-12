/**
 * A place, searched by name and picked from real results, or — for a small
 * place the search does not know — typed in directly as a last resort.
 * Never a browser geolocation prompt either way. Shared by two screens that
 * each own a different location for the weather shown in the teacher header
 * (src/App.tsx): the school's (Admin.tsx, one for the whole workspace) and a
 * teacher's own "home" (Settings.tsx, per account, 0043).
 *
 * Deliberately dumb: it reports a pick or a clear to its caller and holds no
 * opinion about when that gets saved — the two callers save differently (a
 * school setting vs. the signed-in teacher's own profile), and this is the
 * part that is identical between them.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Callout, Form, TextField } from './ui.js';
import { searchPlace, searchPlaceDetailed } from '../lib/weather.js';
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
  /** Only ever true right after the first search found nothing. */
  const [offerDetailed, setOfferDetailed] = useState(false);
  const [searchingDetailed, setSearchingDetailed] = useState(false);

  const searchDetailed = async (): Promise<void> => {
    setSearchingDetailed(true);
    setError(null);
    setResults([]);
    try {
      const matches = await searchPlaceDetailed(query);
      setResults(matches);
      setOfferDetailed(false);
      if (matches.length === 0) setError('Still no match — try "Enter coordinates instead" below.');
    } catch {
      setError('Could not search just now.');
    } finally {
      setSearchingDetailed(false);
    }
  };

  /*
   * The search is GeoNames-backed and knows towns and cities well, but not
   * every small village. Rather than leave no way in when a place genuinely
   * does not come up, a manual pair of coordinates is one search away behind
   * its own button -- off by default, so typing coordinates is never the
   * first thing anyone sees.
   */
  const [manual, setManual] = useState(false);
  const [manualLat, setManualLat] = useState('');
  const [manualLon, setManualLon] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);

  const useManual = (): void => {
    const lat = Number(manualLat);
    const lon = Number(manualLon);
    if (manualLat.trim() === '' || manualLon.trim() === '' || Number.isNaN(lat) || Number.isNaN(lon)) {
      setManualError('Enter both numbers.');
      return;
    }
    if (lat < -90 || lat > 90) {
      setManualError('Latitude must be between -90 and 90.');
      return;
    }
    if (lon < -180 || lon > 180) {
      setManualError('Longitude must be between -180 and 180.');
      return;
    }
    setManualError(null);
    onPick(lat, lon, manualLabel.trim());
    setManual(false);
    setManualLat('');
    setManualLon('');
    setManualLabel('');
  };

  const search = async (): Promise<void> => {
    setSearching(true);
    setError(null);
    setResults([]);
    setOfferDetailed(false);
    try {
      const matches = await searchPlace(query);
      setResults(matches);
      if (matches.length === 0) {
        setError('No place matched that name.');
        setOfferDetailed(true);
      }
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

      {offerDetailed ? (
        <Button size="sm" variant="secondary" loading={searchingDetailed} onClick={() => void searchDetailed()}>
          Try a more detailed search (OpenStreetMap)
        </Button>
      ) : null}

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

      {manual ? (
        <div className="stack-sm">
          <p className="text-sm text-muted">
            For a small place the search above does not know. Find the coordinates from any map
            app — open the place there and copy what it shows.
          </p>
          <div className="row-wrap">
            <TextField label="Latitude" value={manualLat} onChange={setManualLat} placeholder="16.51" />
            <TextField label="Longitude" value={manualLon} onChange={setManualLon} placeholder="80.63" />
          </div>
          <TextField
            label="Name (optional)"
            value={manualLabel}
            onChange={setManualLabel}
            placeholder="How this should be labelled"
          />
          {manualError ? <Callout tone="danger">{manualError}</Callout> : null}
          <div className="row-wrap">
            <Button size="sm" variant="primary" onClick={useManual}>
              Use these coordinates
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setManual(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setManual(true)}>
          Can&rsquo;t find it? Enter coordinates instead
        </Button>
      )}
    </div>
  );
}
