/**
 * Older PWA browsers still need both caller cancellation and a deadline.
 * A timeout remains distinguishable from closing a screen.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { withRequestTimeout } from '../../src/lib/request-timeout.js';

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new DOMException('The request was aborted.', 'AbortError'));
    }, { once: true });
  });
}

afterEach(() => vi.useRealTimers());

it('aborts a stalled request at its deadline and reports a timeout', async () => {
  vi.useFakeTimers();
  const result = expect(withRequestTimeout(50, untilAborted)).rejects.toMatchObject({
    name: 'TimeoutError',
  });
  await vi.advanceTimersByTimeAsync(50);
  await result;
  expect(vi.getTimerCount()).toBe(0);
});

it('forwards caller cancellation and removes the deadline', async () => {
  vi.useFakeTimers();
  const caller = new AbortController();
  const result = expect(withRequestTimeout(50, untilAborted, caller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  caller.abort();
  await result;
  expect(vi.getTimerCount()).toBe(0);
});
