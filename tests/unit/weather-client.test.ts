/**
 * `src/lib/weather.ts` — the network and caching half of the header weather,
 * against a fake `fetch` and a fake `sessionStorage`. `shared/weather.ts`'s
 * own mapping is covered separately (tests/unit/weather.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let store: Map<string, string>;
let calls: string[];

function stubFetch(handler: (url: URL) => Response): void {
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    return handler(url);
  });
}

beforeEach(() => {
  store = new Map();
  calls = [];
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.resetModules();
});

afterEach(() => vi.unstubAllGlobals());

describe('currentWeather', () => {
  it('reports the temperature and a description from a successful call', async () => {
    stubFetch(() =>
      new Response(
        JSON.stringify({ current: { temperature_2m: 31.4, weather_code: 0 } }),
      ),
    );
    const { currentWeather } = await import('../../src/lib/weather.js');
    const result = await currentWeather(16.5, 80.6);
    expect(result).toEqual({ temperatureC: 31, label: 'Clear sky', icon: '☀️' });
    expect(calls).toEqual(['/v1/forecast']);
  });

  it('caches by coordinates, so a second call for the same place makes no second request', async () => {
    stubFetch(() =>
      new Response(JSON.stringify({ current: { temperature_2m: 20, weather_code: 3 } })),
    );
    const { currentWeather } = await import('../../src/lib/weather.js');
    await currentWeather(16.5, 80.6);
    await currentWeather(16.5, 80.6);
    expect(calls).toHaveLength(1);
  });

  it('asks again for a different place', async () => {
    stubFetch(() =>
      new Response(JSON.stringify({ current: { temperature_2m: 20, weather_code: 3 } })),
    );
    const { currentWeather } = await import('../../src/lib/weather.js');
    await currentWeather(16.5, 80.6);
    await currentWeather(28.6, 77.2);
    expect(calls).toHaveLength(2);
  });

  it('resolves to null rather than throwing, on a failed response', async () => {
    stubFetch(() => new Response('server error', { status: 500 }));
    const { currentWeather } = await import('../../src/lib/weather.js');
    await expect(currentWeather(16.5, 80.6)).resolves.toBeNull();
  });

  it('resolves to null when the shape is not what was asked for', async () => {
    stubFetch(() => new Response(JSON.stringify({ current: {} })));
    const { currentWeather } = await import('../../src/lib/weather.js');
    await expect(currentWeather(16.5, 80.6)).resolves.toBeNull();
  });

  it('resolves to null rather than throwing when the network itself fails', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    const { currentWeather } = await import('../../src/lib/weather.js');
    await expect(currentWeather(16.5, 80.6)).resolves.toBeNull();
  });
});

describe('searchPlace', () => {
  it('maps a result list to name, region, country and coordinates', async () => {
    stubFetch(() =>
      new Response(
        JSON.stringify({
          results: [
            { name: 'Vijayawada', admin1: 'Andhra Pradesh', country: 'India', latitude: 16.5, longitude: 80.6 },
          ],
        }),
      ),
    );
    const { searchPlace } = await import('../../src/lib/weather.js');
    const results = await searchPlace('Vijayawada');
    expect(results).toEqual([
      { name: 'Vijayawada', admin1: 'Andhra Pradesh', country: 'India', latitude: 16.5, longitude: 80.6 },
    ]);
  });

  it('does not search a one-character query, which Open-Meteo would reject anyway', async () => {
    stubFetch(() => new Response('[]'));
    const { searchPlace } = await import('../../src/lib/weather.js');
    expect(await searchPlace('V')).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('drops a result missing coordinates rather than passing it through broken', async () => {
    stubFetch(() =>
      new Response(JSON.stringify({ results: [{ name: 'Nowhere', admin1: null, country: null }] })),
    );
    const { searchPlace } = await import('../../src/lib/weather.js');
    expect(await searchPlace('Nowhere')).toEqual([]);
  });

  it('resolves to an empty list, not a throw, when the request fails', async () => {
    stubFetch(() => new Response('error', { status: 500 }));
    const { searchPlace } = await import('../../src/lib/weather.js');
    await expect(searchPlace('Vijayawada')).resolves.toEqual([]);
  });
});
