// Local fixture only. No live providers, wallet operations, or application credentials.
import '../test/setup-env.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';

const directory = await fs.mkdtemp(join(tmpdir(), 'image-volume-bench-'));
process.env.IMAGE_RESULT_STORE_DIR = directory;
const { copyFile, stat } = fs;
let copies = 0;
let stats = 0;
fs.copyFile = async (...args) => { copies++; return copyFile(...args); };
fs.stat = (async (path, options) => {
  if (String(path).startsWith(directory)) stats++;
  return stat(path, options);
}) as typeof fs.stat;
syncBuiltinESMExports();

const { takePerformanceWindow } = await import('../src/lib/performance-metrics.js');
const { createProviderReference } = await import('../src/modules/ai/provider-reference-store.js');
const { persistGeneratedImageResultLocally, materializeNewApiReferenceImage } =
  await import('../src/modules/ai/image-service.js');
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const png = Buffer.alloc(512 * 512 * 4);
let state = 12345;
for (let i = 0; i < png.length; i++) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  png[i] = state >>> 24;
}
const bytes = await sharp(png, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer();
const sha = digest(bytes);
let fetches = 0;
globalThis.fetch = async () => {
  fetches++;
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; i += 65536) c.enqueue(bytes.subarray(i, i + 65536));
    c.close();
  } }), { headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) } });
};
const source = 'https://8.8.8.8/test/';
const info = console.info;
console.info = () => {};
try {
  const subdir = join(directory, 'provider-references');
  const receipts = join(directory, '.upstream-fallbacks');
  for (const dir of [subdir, receipts]) await fs.mkdir(dir);
  for (let i = 0; i < 1000; i++) {
    const key = i.toString(16).padStart(64, '0') + '.png';
    await fs.writeFile(join(directory, key), 'seed');
    if (i < 100) await fs.writeFile(join(subdir, key), 'seed');
    await fs.writeFile(join(receipts, key + '.enc'), 'seed');
  }
  takePerformanceWindow();
  stats = 0;
  const initial = process.memoryUsage().rss;
  let peak = initial;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5).unref();
  const times: number[] = [];
  async function save(i: number) {
    const start = performance.now();
    const url = await persistGeneratedImageResultLocally(source + i);
    times.push(performance.now() - start);
    assert.equal(digest(await fs.readFile(join(directory, url.split('/').at(-1)!))), sha);
    await createProviderReference(Buffer.from('test'), 'image/png');
  }
  // Fixed arrivals for separated writes, followed by a burst. Include background work.
  for (let i = 0; i < 12; i++) {
    await save(i);
    await sleep(180);
  }
  await Promise.all([12, 13, 14, 15].map(save));
  await sleep(500);
  const saved = takePerformanceWindow();
  const before = fetches;
  const refs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    Promise.all([0, 1].map(() => materializeNewApiReferenceImage(source + 'ref' + i)))));
  for (const pair of refs) for (const item of pair) assert.equal(digest(Buffer.from(item.split(',')[1]!, 'base64')), sha);
  clearInterval(sample);
  const refsWindow = takePerformanceWindow();
  const sorted = times.slice(1).sort((a, b) => a - b);
  info(JSON.stringify({ bytes: bytes.length, sha, saves: times.length, downloads: before, referenceDownloads: fetches - before,
    scans: saved.scans, stats, copies, firstMs: times[0], medianWarmMs: sorted[7],
    peakRss: peak, startRss: initial, referenceBytes: refsWindow.referenceBytes }));
} finally {
  await fs.rm(directory, { recursive: true, force: true });
}
