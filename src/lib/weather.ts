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

const CACHE_KEY = 'lessonwell.weather';
const CACHE_MS = 20 * 60 * 1000;

interface Cached {
  readonly lat: number;
  readonly lon: number;
  readonly at: number;
  readonly weather: CurrentWeather;
}

/** Rounded: the cache key does not need to change for a metre of GPS noise. */
const round = (n: number): number => Math.round(n * 100) / 100;

function readCache(latitude: number, longitude: number): CurrentWeather | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw) as Cached;
    if (cached.lat !== round(latitude) || cached.lon !== round(longitude)) return null;
    if (Date.now() - cached.at > CACHE_MS) return null;
    return cached.weather;
  } catch {
    return null;
  }
}

function writeCache(latitude: number, longitude: number, weather: CurrentWeather): void {
  try {
    const entry: Cached = { lat: round(latitude), lon: round(longitude), at: Date.now(), weather };
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(entry));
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
