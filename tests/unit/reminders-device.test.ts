import { describe, expect, it } from 'vitest';
import { thisDevice } from '../../src/screens/push-device.js';

const rows = [
  { endpoint: 'https://push.example.test/staffroom', reminder_time: '06:30:00' },
  { endpoint: 'https://push.example.test/phone', reminder_time: '07:15:00' },
];

describe('reminders on this device', () => {
  it('is off for a browser that has no row, even when another device has one', () => {
    expect(thisDevice(rows, 'https://push.example.test/laptop')).toBeUndefined();
    expect(thisDevice(rows, undefined)).toBeUndefined();
  });

  it('reads its own row, not the first', () => {
    expect(thisDevice(rows, 'https://push.example.test/phone')?.reminder_time).toBe('07:15:00');
  });
});
