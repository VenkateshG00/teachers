/**
 * Current weather and city search, both from Open-Meteo
 * (https://open-meteo.com) — chosen specifically because it needs no API key
 * and no account: nothing here is a Worker secret, and nothing is asked of
 * the owner beyond allowing these two origins in the CSP
 * (shared/security-headers.mjs). Called directly from the browser, never
 * through the Worker, so it costs nothing against the free plan's
 * subrequest ceiling either.
 *
 * Both calls degrade to "nothing shown" on any failure — a teacher's day
 * does not stop for a weather provider being briefly unreachable, and
 * nothing here is load-bearing for anything else in the app.
 */

import { describeWeatherCode } from '../../shared/weather.js';
import type { WeatherLook } from '../../shared/weather.js';

export interface CurrentWeather extends WeatherLook {
  readonly temperatureC: number;
}

const CACHE_MS = 20 * 60 * 1000;

interface Cached {
  readonly at: number;
  readonly weather: CurrentWeather;
}

/** Rounded: the cache key does not need to change for a metre of GPS noise. */
const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * One key per place, not one key shared by every place -- a school's header
 * shows up to two (its own location and a teacher's own "home"), and a single
 * shared slot would have the second call's result overwrite the first's,
 * rather than each keeping its own.
 */
const cacheKey = (latitude: number, longitude: number): string =>
  `lessonwell.weather.${round(latitude)},${round(longitude)}`;

function readCache(latitude: number, longitude: number): CurrentWeather | null {
  try {
    const raw = sessionStorage.getItem(cacheKey(latitude, longitude));
    if (!raw) return null;
    const cached = JSON.parse(raw) as Cached;
    if (Date.now() - cached.at > CACHE_MS) return null;
    return cached.weather;
  } catch {
    return null;
  }
}

function writeCache(latitude: number, longitude: number, weather: CurrentWeather): void {
  try {
    const entry: Cached = { at: Date.now(), weather };
    sessionStorage.setItem(cacheKey(latitude, longitude), JSON.stringify(entry));
  } catch {
    // Storage full or blocked: the weather is simply fetched again next time.
  }
}

/** Null on any failure, including no connection — never thrown. */
export async function currentWeather(
  latitude: number,
  longitude: number,
): Promise<CurrentWeather | null> {
  const cached = readCache(latitude, longitude);
  if (cached) return cached;

  try {
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', String(latitude));
    url.searchParams.set('longitude', String(longitude));
    url.searchParams.set('current', 'temperature_2m,weather_code');
    url.searchParams.set('timezone', 'auto');
    const response = await fetch(url, { signal: AbortSignal.timeout(6_000) });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      current?: { temperature_2m?: number; weather_code?: number };
    };
    if (
      typeof body.current?.temperature_2m !== 'number' ||
      typeof body.current?.weather_code !== 'number'
    ) {
      return null;
    }
    const weather: CurrentWeather = {
      temperatureC: Math.round(body.current.temperature_2m),
      ...describeWeatherCode(body.current.weather_code),
    };
    writeCache(latitude, longitude, weather);
    return weather;
  } catch {
    return null;
  }
}

export interface PlaceMatch {
  readonly name: string;
  /** State/region, when the provider has one — "Telangana", "Andhra Pradesh". */
  readonly admin1: string | null;
  readonly country: string | null;
  readonly latitude: number;
  readonly longitude: number;
}

/**
 * Up to 5 matches for a typed place name, for School settings' location
 * search. The administrator picks one; nothing here is saved automatically.
 */
export async function searchPlace(query: string): Promise<PlaceMatch[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
    url.searchParams.set('name', trimmed);
    url.searchParams.set('count', '5');
    const response = await fetch(url, { signal: AbortSignal.timeout(6_000) });
    if (!response.ok) return [];
    const body = (await response.json()) as {
      results?: {
        name?: string;
        admin1?: string;
        country?: string;
        latitude?: number;
        longitude?: number;
      }[];
    };
    return (body.results ?? [])
      .filter((r) => typeof r.latitude === 'number' && typeof r.longitude === 'number' && r.name)
      .map((r) => ({
        name: r.name!,
        admin1: r.admin1 ?? null,
        country: r.country ?? null,
        latitude: r.latitude!,
        longitude: r.longitude!,
      }));
  } catch {
    return [];
  }
}

/**
 * A second, more exhaustive search, offered only when the first one finds
 * nothing — never run automatically. `searchPlace` above is GeoNames-backed
 * and knows towns and cities well, but a small village is often missing from
 * it entirely. OpenStreetMap is crowd-mapped, so an Indian village that has
 * ever been added to the map by anyone usually has a node with its name on
 * it, even where GeoNames has nothing.
 *
 * Nominatim (https://nominatim.openstreetmap.org), the project's own free
 * search endpoint, still needs no key. It is a shared community resource
 * with a published usage policy (no more than roughly one request a second,
 * and a page that identifies itself) rather than a hosted free tier with a
 * documented quota the way Open-Meteo's is -- offering it only as a
 * deliberate second step, instead of trying it on every search, is what
 * keeps this app's real-world use trivially inside that policy. The browser
 * cannot set a custom `User-Agent` header from `fetch`; the `Referer` it
 * sends automatically names this deployment, which is what the policy asks
 * a web page to provide.
 */
export async function searchPlaceDetailed(query: string): Promise<PlaceMatch[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', trimmed);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('limit', '5');
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return [];
    const body = (await response.json()) as {
      lat?: string;
      lon?: string;
      address?: {
        village?: string;
        hamlet?: string;
        town?: string;
        city?: string;
        suburb?: string;
        state?: string;
        country?: string;
      };
      display_name?: string;
    }[];
    return body
      .map((r) => {
        const latitude = Number(r.lat);
        const longitude = Number(r.lon);
        const name =
          r.address?.village ??
          r.address?.hamlet ??
          r.address?.town ??
          r.address?.city ??
          r.address?.suburb ??
          r.display_name?.split(',')[0]?.trim();
        return name && Number.isFinite(latitude) && Number.isFinite(longitude)
          ? {
              name,
              admin1: r.address?.state ?? null,
              country: r.address?.country ?? null,
              latitude,
              longitude,
            }
          : null;
      })
      .filter((r): r is PlaceMatch => r !== null);
  } catch {
    return [];
  }
}
