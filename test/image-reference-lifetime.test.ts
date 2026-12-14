import { afterEach, expect, it, vi } from 'vitest';
import { materializeNewApiReferenceImage } from '../src/modules/ai/image-service.js';
import { takePerformanceWindow } from '../src/lib/performance-metrics.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('coalesces only identical sources, retains 32 in LRU order, releases expired data without another fetch', async () => {
  vi.useFakeTimers();
  const bytes = Buffer.from('89504e470d0a1a0a0001020304', 'hex');
  const read = vi.fn(async () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, 7));
      c.enqueue(bytes.subarray(7));
      c.close();
    },
  })));
  vi.stubGlobal('fetch', read);
  const take = (n: number) => materializeNewApiReferenceImage('https://8.8.8.8/image?signature=' + n);
  const expected = 'data:image/png;base64,' + bytes.toString('base64');
  expect(await Promise.all([take(0), take(0)])).toEqual([expected, expected]);
  expect(read).toHaveBeenCalledTimes(1);
  for (let n = 1; n < 32; n++) expect(await take(n)).toBe(expected);
  expect(read).toHaveBeenCalledTimes(32);
  const first = takePerformanceWindow().referenceBytes;
  await vi.advanceTimersByTimeAsync(1000);
  await take(0);
  await take(32);
  await take(0);
  expect(read).toHaveBeenCalledTimes(33);
  await take(1);
  expect(read).toHaveBeenCalledTimes(34);
  await vi.advanceTimersByTimeAsync(598999);
  await take(0);
  expect(read).toHaveBeenCalledTimes(34);
  expect(takePerformanceWindow().referenceBytes).toBeGreaterThanOrEqual(first);
  await vi.advanceTimersByTimeAsync(1);
  const second = takePerformanceWindow();
  expect(second.expiredReferenceBytes).toBe(0);
  expect(second.referenceBytes).toBeGreaterThan(0);
  expect(second.referenceBytes).toBeLessThan(first / 10);
  await vi.advanceTimersByTimeAsync(1000);
  expect(takePerformanceWindow()).toMatchObject({ expiredReferenceBytes: 0, referenceBytes: 0 });
  expect(await take(0)).toBe(expected);
  expect(read).toHaveBeenCalledTimes(35);
});
