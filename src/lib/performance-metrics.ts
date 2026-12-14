import { monitorEventLoopDelay } from 'node:perf_hooks';

const timer = () => ({ count: 0, totalMs: 0, maxMs: 0 });
const scan = () => ({ ...timer(), files: 0 });
const windowStats = () => ({
  sseStartQueries: 0, sseStatusQueries: 0, videoCandidate: timer(), archive: timer(),
  mirrorScheduled: 0, mirrorWait: timer(), mirrorLifetime: timer(),
  scans: { result: scan(), reference: scan(), provider: scan(), receipt: scan(), capacity: scan() },
});
export let perf = windowStats();

export function observeTime(stat: ReturnType<typeof timer>, started: number) {
  const ms = Math.max(0, Math.round((performance.now() - started) * 1000) / 1000);
  stat.count++;
  stat.totalMs += ms;
  stat.maxMs = Math.max(stat.maxMs, ms);
}

export function observeScan(name: keyof typeof perf.scans, started: number, files: number) {
  const stat = perf.scans[name];
  stat.files += files;
  observeTime(stat, started);
}

type Gauges = {
  referenceBytes: number; expiredReferenceBytes: number; mirrorPending: number; oldestMirrorMs: number;
};
let imageGauges: () => Gauges = () => ({
  referenceBytes: 0, expiredReferenceBytes: 0, mirrorPending: 0, oldestMirrorMs: 0,
});
export function registerImageGauges(read: () => Gauges) {
  imageGauges = read;
}

export function takePerformanceWindow() {
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  const previous = perf;
  perf = windowStats();
  return { ...previous, ...imageGauges(), rss, heapUsed, external, arrayBuffers };
}

// One fixed-size window and one line per minute per process. No request labels.
export function startPerformanceMetrics(role: 'api' | 'worker') {
  const resolution = 100;
  const delay = monitorEventLoopDelay({ resolution });
  // The histogram measures the entire sampling interval, including the timer period.
  const excessMs = (ns: number) => Math.max(0, Math.round(ns / 1e6) - resolution);
  delay.enable();
  let start = performance.now();
  const handle = setInterval(() => {
    const now = performance.now();
    const snapshot = takePerformanceWindow();
    const windowMs = Math.round(now - start);
    start = now;
    const loopP99Ms = excessMs(delay.percentile(99));
    const loopMaxMs = excessMs(delay.max);
    delay.reset();
    console.info(JSON.stringify({ event: 'performance_window', role, windowMs, ...snapshot, loopP99Ms, loopMaxMs }));
  }, 60_000);
  handle.unref();
  return () => { clearInterval(handle); delay.disable(); };
}
