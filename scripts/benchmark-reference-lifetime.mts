// Run in a fresh process with node --expose-gc --import tsx. No provider traffic.
import '../test/setup-env.js';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { materializeNewApiReferenceImage } from '../src/modules/ai/image-service.js';
import { takePerformanceWindow } from '../src/lib/performance-metrics.js';

if (!global.gc) throw new Error('Run with --expose-gc');
const body = Buffer.alloc(2 * 1024 * 1024, 97);
Buffer.from('89504e470d0a1a0a', 'hex').copy(body);
let requests = 0;
globalThis.fetch = async () => {
  requests++;
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < body.length; i += 65536) c.enqueue(body.subarray(i, i + 65536));
    c.close();
  } }));
};
async function snapshot() {
  await yieldTurn();
  global.gc!();
  await yieldTurn();
  global.gc!();
  const { referenceBytes, expiredReferenceBytes, rss, external, arrayBuffers } = takePerformanceWindow();
  return { referenceBytes, expiredReferenceBytes, rss, external, arrayBuffers };
}
async function read(n: number) {
  const url = 'https://8.8.8.8/reference?signature=' + n;
  const [a, b] = await Promise.all([materializeNewApiReferenceImage(url), materializeNewApiReferenceImage(url)]);
  assert.equal(a, b);
  assert(Buffer.from(a.slice(a.indexOf(',') + 1), 'base64').equals(body));
}
const start = await snapshot();
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
try {
  for (let batch = 0; batch < 8; batch++) {
    await Promise.all([0, 1, 2, 3].map(i => read(batch * 4 + i)));
  }
  mock.timers.tick(599999);
  await read(0);
  assert.equal(requests, 32);
  const active = await snapshot();
  mock.timers.tick(1);
  const expired = await snapshot();
  console.log(JSON.stringify({ requests, start, active, expired, maxRssKiB: process.resourceUsage().maxRSS }));
} finally { mock.timers.reset(); }
