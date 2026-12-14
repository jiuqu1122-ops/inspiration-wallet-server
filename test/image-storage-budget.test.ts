import { mkdir, mkdtemp, readFile, readdir, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import {
  createProviderReference, getProviderReference, providerReferenceKey, PROVIDER_REFERENCE_TTL_MS,
} from '../src/modules/ai/provider-reference-store.js';
import { createImageResultFallbackStore } from '../src/modules/ai/image-result-fallback-core.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});

it('accounts for other writers, honors provider capacity and expires references without evicting live inputs', async () => {
  const original = env.IMAGE_RESULT_STORE_DIR;
  const base = await mkdtemp(join(tmpdir(), 'provider-budget-'));
  env.IMAGE_RESULT_STORE_DIR = base;
  try {
    const bytes = Buffer.from('test');
    const first = providerReferenceKey(await createProviderReference(bytes, 'image/png'))!;
    const file = (await getProviderReference(first))!.path;
    const dir = join(base, 'provider-references');
    const large = join(dir, 'a'.repeat(64) + '.png');
    await writeFile(large, '');
    await truncate(large, 256 * 1024 * 1024 - bytes.length);
    await expect(createProviderReference(bytes, 'image/png')).rejects.toMatchObject({ code: 'reference_storage_full' });
    expect(await readFile(file)).toEqual(bytes);
    await rm(large);
    const old = join(dir, 'b'.repeat(64) + '.png');
    await writeFile(old, bytes);
    const past = new Date(Date.now() - PROVIDER_REFERENCE_TTL_MS - 5000);
    await utimes(old, past, past);
    await createProviderReference(bytes, 'image/gif');
    expect(await readdir(dir)).toHaveLength(2);
    expect(await readFile(file)).toEqual(bytes);
  } finally {
    env.IMAGE_RESULT_STORE_DIR = original;
    await rm(base, { recursive: true, force: true });
  }
});

it('preserves the 10000 receipt limit for new entries while allowing an existing key to refresh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'receipt-budget-'));
  const store = createImageResultFallbackStore({ directory: root, appBaseUrl: env.APP_BASE_URL, ttlMs: 60000,
    assertPublicUrl: async () => {}, encryptionKey: () => Buffer.alloc(32, 4) });
  const source = 'https://example.test/image';
  const path = join(root, '.upstream-fallbacks');
  try {
    await mkdir(path);
    const names = Array.from({ length: 10000 }, (_, i) => i + '.enc');
    // A capacity snapshot with 10,000 entries, without creating 10,000 fixture files.
    const list = vi.mocked(readdir).mockResolvedValueOnce([]).mockResolvedValueOnce(names as never);
    await expect(store.rememberVerifiedSource(source, 'image/png')).rejects.toMatchObject({ code: 'IMAGE_FALLBACK_CAPACITY' });
    expect(list).toHaveBeenCalledWith(path);
    const url = await store.rememberVerifiedSource(source, 'image/png');
    expect(await store.rememberVerifiedSource(source + '2', 'image/png', url)).toBe(url);
    expect((await store.getReceipt(url.split('/').at(-1)!))?.source).toBe(source + '2');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
