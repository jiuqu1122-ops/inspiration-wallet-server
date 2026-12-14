import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { takePerformanceWindow } from '../src/lib/performance-metrics.js';
import { ImageResultIndex } from '../src/modules/ai/image-result-index.js';
import {
  createImageResultFromFile, createImageResultFromResponse, createImageStagingDirectory,
  getImageResult, pinImageResult,
} from '../src/modules/ai/image-result-store.js';
import { createImageResultFallbackStore } from '../src/modules/ai/image-result-fallback-core.js';
import { storageService } from '../src/modules/storage/service.js';
import { scheduleGeneratedImageResultStorageMirror } from '../src/modules/ai/image-service.js';

const original = env.IMAGE_RESULT_STORE_DIR;
const key = (n: number) => n.toString(16).padStart(64, '0') + '.png';
const png = Buffer.from('89504e470d0a1a0a0011223344556677', 'hex');
let dir: string;
let observer: ImageResultIndex | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'image-store-volume-'));
  env.IMAGE_RESULT_STORE_DIR = dir;
  takePerformanceWindow();
});
afterEach(async () => {
  observer?.close();
  env.IMAGE_RESULT_STORE_DIR = original;
  await rm(dir, { force: true, recursive: true, maxRetries: 4 });
});

it('renames owned files without copying, preserves borrowed originals and rejects partial results', async () => {
  const stage = await createImageStagingDirectory();
  const path = join(stage, 'result.bin');
  await writeFile(path, png);
  // Windows file IDs can exceed Number.MAX_SAFE_INTEGER.
  const before = await stat(path, { bigint: true });
  const borrowed = await createImageResultFromFile(path, 'image/png');
  expect(await readFile(path)).toEqual(png);
  const moved = await createImageResultFromFile(path, 'image/png', 'move');
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const url of [borrowed, moved]) {
    const file = await getImageResult(url.split('/').at(-1)!);
    expect(file?.size).toBe(png.byteLength);
    expect(await readFile(file!.path)).toEqual(png);
    expect((await stat(file!.path, { bigint: true })).ino === before.ino).toBe(url === moved);
  }
  await expect(createImageResultFromResponse(new Response(png, {
    headers: { 'content-length': '4000' },
  }))).rejects.toThrow('mismatch');
  for (let i = 0; i < 5; i++) await createImageResultFromResponse(new Response(png));
  expect((await readdir(dir)).filter(name => !name.startsWith('.image-stage-'))).toHaveLength(7);
  expect(takePerformanceWindow().scans.result.count).toBe(1);
});

it('reconciles foreign writes, protects a mirror, retains recent keys and checks TTL on restart', async () => {
  const put = async (n: number, ageMs: number) => {
    const path = join(dir, key(n));
    await writeFile(path, png);
    const time = new Date(Date.now() - ageMs);
    await utimes(path, time, time);
  };
  await put(1, 100000);
  await put(2, 45000);
  await put(3, 30000);
  const pin = await pinImageResult(join(dir, key(2)));
  expect(pin.path).not.toBe(join(dir, key(2)));
  observer = new ImageResultIndex(dir, 60000, png.length * 2, () => false);
  await observer.prepare();
  expect(await readdir(dir)).not.toContain(key(1));
  // A different process publishes on the same volume without notifying this instance in JS.
  await promisify(execFile)(process.execPath, ['-e',
    "const fs = require('node:fs'); fs.writeFileSync('stage',Buffer.alloc(16)); fs.renameSync('stage',process.argv[1]);",
    key(4)], { cwd: dir });
  await vi.waitFor(async () => expect(await readdir(dir)).not.toContain(key(3)), { timeout: 3000 });
  expect(await readFile(pin.path)).toEqual(png);
  expect(await readFile(join(dir, key(2)))).toEqual(png);
  await pin.release();
  observer.close();
  await put(5, 0);
  observer = new ImageResultIndex(dir, 60000, png.length * 2, () => false);
  await observer.prepare();
  expect((await readdir(dir)).sort()).toEqual([key(4), key(5)]);
});

it('keeps an in-flight upload readable across removal of its public name and releases its pin', async () => {
  const url = await createImageResultFromResponse(new Response(png));
  const name = url.split('/').at(-1)!;
  let uploaded: Buffer | undefined;
  const upload = vi.spyOn(storageService, 'uploadMedia').mockImplementation(async input => {
    await rm(join(dir, name));
    uploaded = await readFile(String(input.source));
    return 'generated-images/' + input.filename;
  });
  vi.spyOn(storageService, 'getDownloadUrl').mockReturnValue('https://example.test/image');
  const first = scheduleGeneratedImageResultStorageMirror(url);
  expect(scheduleGeneratedImageResultStorageMirror(url)).toBe(first);
  await first;
  expect(uploaded).toEqual(png);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual([]);
});

it('uses the same encrypted receipt after reopening the store and fetches the exact source bytes', async () => {
  const source = 'https://example.test/input?signature=private-fixture';
  const options = { directory: dir, appBaseUrl: env.APP_BASE_URL, ttlMs: 60000,
    assertPublicUrl: async () => {}, encryptionKey: () => Buffer.alloc(32, 1),
    fetcher: async () => new Response(png, { headers: { 'content-type': 'image/png' } }) };
  const store = createImageResultFallbackStore(options);
  const url = await store.rememberVerifiedSource(source, 'image/png');
  const name = url.split('/').at(-1)!;
  const restored = createImageResultFallbackStore(options);
  const receipt = await restored.getReceipt(name);
  expect(receipt?.source).toBe(source);
  expect(restored.resultUrl(name)).toBe(url);
  const response = await restored.openSource(receipt!.source);
  const chunks = [];
  try {
    for await (const chunk of response.body) chunks.push(chunk);
  } finally { response.close(); }
  expect(Buffer.concat(chunks)).toEqual(png);
});

it('releases a removed watched directory without a rename loop or a live handle', async () => {
  const child = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e',
    "import { ImageResultIndex } from './src/modules/ai/image-result-index.ts';" +
    "import { rm } from 'node:fs/promises';" +
    "const idx = new ImageResultIndex(process.argv[1],60000,1000,()=>false);" +
    "await idx.prepare(); await rm(process.argv[1],{recursive:true});" +
    "setTimeout(()=>console.log('released'),100);",
    dir,
  ], { timeout: 4000 });
  expect(child.stdout.trim()).toBe('released');
}, 6000);

it('reconciles after 60 seconds and releases only expired results and abandoned staging paths', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const path = join(dir, key(10));
    const stage = await createImageStagingDirectory();
    const unknown = join(dir, '.keep');
    await writeFile(join(stage, 'result.bin'), png);
    await writeFile(unknown, png);
    await writeFile(path, png);
    observer = new ImageResultIndex(dir, 120000, png.length * 2, () => false);
    await observer.prepare();
    clock.mockReturnValue(now + 59999);
    await observer.prepare();
    expect(takePerformanceWindow().scans.result.count).toBe(1);
    clock.mockReturnValue(now + 60000);
    await observer.prepare();
    expect(takePerformanceWindow().scans.result.count).toBe(1);
    expect(await readFile(path)).toEqual(png);
    clock.mockReturnValue(now + 25 * 3600000);
    await observer.prepare();
    expect(await readdir(dir)).toEqual(['.keep']);
  } finally { clock.mockRestore(); }
});

it('handles overlapping writes from two server processes and keeps the newest results under pressure', async () => {
  const child = [
    "import {ImageResultIndex} from './src/modules/ai/image-result-index.ts';",
    "import {rename,writeFile,utimes} from 'node:fs/promises';",
    "import {join} from 'node:path';",
    "const dir=process.argv[1], start=Number(process.argv[2]), time=Number(process.argv[3]);",
    "const idx=new ImageResultIndex(dir,60000,16*6,()=>false);await idx.prepare();",
    "for(let n=start; n<20; n+=2){",
    "const key=n.toString(16).padStart(64,'0')+'.png', t=new Date(time+n*100);",
    "const path=join(dir,'stage'+n);await writeFile(path,Buffer.alloc(16,n));",
    "await utimes(path,t,t);await rename(path,join(dir,key));idx.schedule(key);}",
    "await new Promise(r=>setTimeout(r,300));idx.close();",
  ].join('');
  const start = String(Date.now() - 10000);
  await Promise.all(['0', '1'].map(n => promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', child, dir, n, start,
  ], { timeout: 8000 })));
  expect((await readdir(dir)).sort()).toEqual([14, 15, 16, 17, 18, 19].map(key));
}, 12000);
