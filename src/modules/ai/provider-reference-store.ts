import { observeScan } from '../../lib/performance-metrics.js';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { env } from '../../config/env.js';
import { ReferenceUploadError } from './reference-upload-service.js';

// API and worker mount the same IMAGE_RESULT_STORE_DIR. In-memory references
// cannot be served by the API when they were created by the worker.
export const PROVIDER_REFERENCE_TTL_MS = 30 * 60_000;
const MAX_STORE_BYTES = 256 * 1024 * 1024;
const KEY_PATTERN = /^[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/;
const mimeExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as const;
const storeDir = () => join(env.IMAGE_RESULT_STORE_DIR, 'provider-references');

export function providerReferenceKey(source: string) {
  const prefix = `${env.APP_BASE_URL.replace(/\/+$/, '')}/v1/ai/provider-references/`;
  const key = source.startsWith(prefix) ? source.slice(prefix.length) : '';
  return KEY_PATTERN.test(key) ? key : null;
}

export async function getProviderReference(key: string, now = Date.now()) {
  if (!KEY_PATTERN.test(key)) return null;
  const path = join(storeDir(), key);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  if (info.mtimeMs + PROVIDER_REFERENCE_TTL_MS <= now) {
    await unlink(path).catch(() => {});
    return null;
  }
  const extension = key.split('.').at(-1);
  const mime = Object.entries(mimeExtensions).find(([, value]) => value === extension)![0];
  return { path, mime, size: info.size };
}

export async function removeProviderReference(source: string) {
  const key = providerReferenceKey(source);
  if (key) await unlink(join(storeDir(), key)).catch(() => {});
}

// Keys are random, immutable and published by rename. Re-list the shared
// directory for admission so another process's new file is never hidden by a
// stale snapshot. Reuse only known metadata, with bounded retention.
const known = new Map<string, { size: number; expiresAt: number }>();
let metadataDir = '';
let refreshAt = 0;
let listing: { directory: string; usage: Promise<{ bytes: number }> } | undefined;

function providerUsage(directory: string) {
  if (listing?.directory === directory) return listing.usage;
  const usage = providerBytes(directory).finally(() => {
    if (listing?.usage === usage) listing = undefined;
  });
  listing = { directory, usage };
  return usage;
}

async function providerBytes(directory: string) {
  const started = performance.now();
  const now = Date.now();
  if (metadataDir !== directory || now >= refreshAt) {
    known.clear();
    metadataDir = directory;
    refreshAt = now + 60_000;
  }
  const entries = await readdir(directory, { withFileTypes: true });
  let fileCount = 0;
  let usedBytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    fileCount++;
    const path = join(directory, entry.name);
    if (/^\.pending-[a-f0-9]{64}$/.test(entry.name)) {
      const pending = await stat(path).catch(() => null);
      if (pending && pending.mtimeMs + PROVIDER_REFERENCE_TTL_MS <= now) await unlink(path).catch(() => {});
      continue;
    }
    if (!KEY_PATTERN.test(entry.name)) continue;
    const cached = known.get(entry.name);
    if (cached && cached.expiresAt > now) {
      usedBytes += cached.size;
      continue;
    }
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) continue;
    const expiresAt = info.mtimeMs + PROVIDER_REFERENCE_TTL_MS;
    if (expiresAt <= now) {
      await unlink(path).catch(() => {});
      continue;
    }
    if (known.size < 8192) known.set(entry.name, { size: info.size, expiresAt });
    usedBytes += info.size;
  }
  observeScan('provider', started, fileCount);
  return { bytes: usedBytes };
}

export async function createProviderReference(bytes: Buffer, mime: string) {
  const extension = mimeExtensions[mime as keyof typeof mimeExtensions];
  if (!extension) throw new ReferenceUploadError('Unsupported reference image format');
  const directory = storeDir();
  await mkdir(directory, { recursive: true });
  const usage = await providerUsage(directory);
  // Do not evict references that an accepted task may still be reading.
  if (usage.bytes + bytes.length > MAX_STORE_BYTES) {
    throw new ReferenceUploadError('Temporary reference storage is full', 'reference_storage_full', 503);
  }
  usage.bytes += bytes.length;
  const key = `${randomBytes(32).toString('hex')}.${extension}`;
  const temporary = join(directory, '.pending-' + randomBytes(32).toString('hex'));
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, key));
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return `${env.APP_BASE_URL.replace(/\/+$/, '')}/v1/ai/provider-references/${key}`;
}
