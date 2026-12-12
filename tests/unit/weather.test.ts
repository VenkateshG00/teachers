import { describe, it, expect } from 'vitest';
import { describeWeatherCode } from '../../shared/weather.js';

describe('describeWeatherCode', () => {
  it('names the common Open-Meteo WMO codes', () => {
    expect(describeWeatherCode(0)).toEqual({ label: 'Clear sky', icon: '☀️' });
    expect(describeWeatherCode(3)).toEqual({ label: 'Overcast', icon: '☁️' });
    expect(describeWeatherCode(61)).toEqual({ label: 'Light rain', icon: '🌧️' });
    expect(describeWeatherCode(95)).toEqual({ label: 'Thunderstorm', icon: '⛈️' });
  });

  it('degrades to a generic look for a code the table does not list, rather than throwing', () => {
    expect(() => describeWeatherCode(12345)).not.toThrow();
    const unknown = describeWeatherCode(12345);
    expect(unknown.label).toBeTruthy();
    expect(unknown.icon).toBeTruthy();
  });
});
