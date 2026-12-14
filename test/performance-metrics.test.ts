import { describe, it, expect, vi, afterEach } from 'vitest';
import { observeScan, observeTime, perf, startPerformanceMetrics, takePerformanceWindow } from '../src/lib/performance-metrics.js';
import { materializeNewApiReferenceImage } from '../src/modules/ai/image-service.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('bounded performance telemetry', () => {
  it('resets aggregates and never logs data or source paths, including expired resident references', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubGlobal('fetch', async () => new Response(Buffer.from('89504e470d0a1a0a00000000', 'hex'),
      { headers: { 'content-type': 'image/png' } }));
    const url = 'https://8.8.8.8/private-reference.png?secret=fake';
    const data = await materializeNewApiReferenceImage(url);
    const bytes = Buffer.byteLength(url) + Buffer.byteLength(data);
    perf.sseStatusQueries++;
    observeTime(perf.archive, performance.now() - 10);
    observeScan('result', performance.now() - 5, 17);
    const first = takePerformanceWindow();
    expect(first).toMatchObject({ referenceBytes: bytes, expiredReferenceBytes: 0, sseStatusQueries: 1,
      archive: { count: 1 }, scans: { result: { count: 1, files: 17 } } });
    expect(first.rss).toBeGreaterThan(0);
    expect(JSON.stringify(first)).not.toMatch(/private-reference|secret|data:image/);
    vi.setSystemTime(Date.now() + 601000);
    expect(takePerformanceWindow()).toMatchObject({ referenceBytes: bytes, expiredReferenceBytes: bytes,
      sseStatusQueries: 0, archive: { count: 0 }, scans: { result: { files: 0, count: 0 } } });
  });
  it('emits one aggregate per minute and releases the timer', () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const stop = startPerformanceMetrics('worker');
    try {
      vi.advanceTimersByTime(59999);
      expect(info).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(JSON.parse(info.mock.calls[0]![0])).toMatchObject({ event: 'performance_window', role: 'worker' });
    } finally { stop(); }
    vi.advanceTimersByTime(60000);
    expect(info).toHaveBeenCalledTimes(1);
  });
});
