import { ImageResultIndex } from './image-result-index.js';
import { IMAGE_RESULT_KEY_PATTERN as RESULT_KEY_PATTERN } from './image-result-fallback-core.js';
import { randomBytes } from 'node:crypto';
import { copyFile, link, open, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { env } from '../../config/env.js';

const MAX_SINGLE_IMAGE_BYTES = 64 * 1024 * 1024;
let index: ImageResultIndex | undefined;
const pendingStorageMirrorKeys = new Set<string>();

function extensionForMime(mime: string) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'image/avif') return 'avif';
  return 'jpg';
}

function mimeForExtension(extension: string) {
  if (extension === 'png') return 'image/png';
  if (extension === 'webp') return 'image/webp';
  if (extension === 'gif') return 'image/gif';
  if (extension === 'avif') return 'image/avif';
  return 'image/jpeg';
}

export function isImageResultKey(value: string) {
  return RESULT_KEY_PATTERN.test(value);
}

export function imageResultMimeForKey(value: string) {
  if (!isImageResultKey(value)) return null;
  return mimeForExtension(value.split('.').pop()?.toLowerCase() || 'jpg');
}

function imageMimeFromPrefix(prefix: Buffer) {
  if (prefix.length >= 8
    && prefix[0] === 0x89 && prefix[1] === 0x50 && prefix[2] === 0x4e && prefix[3] === 0x47) return 'image/png';
  if (prefix.length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 'image/jpeg';
  if (prefix.length >= 12
    && prefix.subarray(0, 4).toString('ascii') === 'RIFF'
    && prefix.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (prefix.length >= 6 && /^GIF8[79]a$/.test(prefix.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (prefix.length >= 12 && prefix.subarray(4, 12).toString('ascii').includes('ftypavif')) return 'image/avif';
  return '';
}

function imageResultUrl(key: string) {
  return `${env.APP_BASE_URL.replace(/\/+$/, '')}/v1/ai/image-results/${key}`;
}

export function isStoredImageResultUrl(value: string) {
  const prefix = `${env.APP_BASE_URL.replace(/\/+$/, '')}/v1/ai/image-results/`;
  return value.startsWith(prefix) && RESULT_KEY_PATTERN.test(value.slice(prefix.length));
}

export function markImageResultStorageMirrorPending(key: string) {
  if (RESULT_KEY_PATTERN.test(key)) pendingStorageMirrorKeys.add(key);
}

export function clearImageResultStorageMirrorPending(key: string) {
  if (pendingStorageMirrorKeys.delete(key)) index?.schedule(key);
}

export function isImageResultStorageMirrorPending(key: string) {
  return pendingStorageMirrorKeys.has(key);
}

async function prepareStore() {
  const dir = env.IMAGE_RESULT_STORE_DIR;
  await mkdir(dir, { recursive: true });
  if (!index || index.directory !== dir) {
    index?.close();
    index = new ImageResultIndex(dir, env.IMAGE_RESULT_TTL_MINUTES * 60_000,
      env.IMAGE_RESULT_STORE_MAX_MB * 1024 * 1024, isImageResultStorageMirrorPending);
  }
  const current = index;
  await current.prepare();
  return current;
}

export async function createImageStagingDirectory() {
  const dir = env.IMAGE_RESULT_STORE_DIR;
  await mkdir(dir, { recursive: true });
  return mkdtemp(join(dir, '.image-stage-'));
}

// Keep the upload readable even if another process trims the original name.
// A hard link consumes no additional data blocks. Unsupported filesystems
// retain the original path and process-local pending protection.
export async function pinImageResult(path: string) {
  const pin = join(dirname(path), '.mirror-' + randomBytes(16).toString('hex'));
  try {
    await link(path, pin);
    return { path: pin, release: () => rm(pin, { force: true }).catch(() => {}) };
  } catch {
    return { path, release: async () => {} };
  }
}

export async function createImageResultFromResponse(response: Response) {
  if (!response.body) throw new Error('generated image response has no body');
  const store = await prepareStore();

  const declaredLength = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_SINGLE_IMAGE_BYTES) {
    throw new Error('generated image is too large');
  }

  const temporaryName = `.pending-${randomBytes(32).toString('hex')}`;
  const temporaryPath = join(store.directory, temporaryName);
  const file = await open(temporaryPath, 'w');
  const reader = response.body.getReader();
  const prefixChunks: Buffer[] = [];
  let prefixLength = 0;
  let total = 0;
  let streamError: unknown = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SINGLE_IMAGE_BYTES) {
        await reader.cancel();
        throw new Error('generated image is too large');
      }
      if (prefixLength < 32) {
        const prefix = Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, 32 - prefixLength));
        prefixChunks.push(Buffer.from(prefix));
        prefixLength += prefix.byteLength;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error('generated image temporary file write failed');
        offset += bytesWritten;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    streamError = error;
  } finally {
    await file.close();
  }

  if (streamError) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw streamError instanceof Error
      ? streamError
      : new Error(typeof streamError === 'string' ? streamError : 'generated image stream failed');
  }

  try {
    if (!total) throw new Error('generated image response returned no bytes');
    const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase() || '';
    if (Number.isFinite(declaredLength)
      && declaredLength > 0
      && (!contentEncoding || contentEncoding === 'identity')
      && total !== declaredLength) {
      throw new Error(`generated image content-length mismatch: expected ${declaredLength}, received ${total}`);
    }
    const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
    const detectedMime = imageMimeFromPrefix(Buffer.concat(prefixChunks));
    const mime = detectedMime || (headerMime.startsWith('image/') ? headerMime : '');
    if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/avif'].includes(mime)) {
      throw new Error('generated image response did not contain valid image bytes');
    }
    const key = `${randomBytes(32).toString('hex')}.${extensionForMime(mime)}`;
    await rename(temporaryPath, join(store.directory, key));
    store.schedule(key);
    return imageResultUrl(key);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function createImageResultFromFile(sourcePath: string, mime: string, ownership: 'borrow' | 'move' = 'borrow') {
  const store = await prepareStore();
  const source = await stat(sourcePath);
  if (!source.isFile() || source.size <= 0) throw new Error('generated image temporary file is empty');
  if (source.size > MAX_SINGLE_IMAGE_BYTES) throw new Error('generated image is too large');
  const key = `${randomBytes(32).toString('hex')}.${extensionForMime(mime)}`;
  const destination = join(store.directory, key);
  const temporaryPath = `${destination}.pending`;
  try {
    if (ownership === 'move') {
      try {
        await rename(sourcePath, destination);
        store.schedule(key);
        return imageResultUrl(key);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      }
    }
    await copyFile(sourcePath, temporaryPath);
    await rename(temporaryPath, destination);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
  store.schedule(key);
  return imageResultUrl(key);
}

export async function getImageResult(key: string) {
  if (!isImageResultKey(key)) return null;
  const path = join(env.IMAGE_RESULT_STORE_DIR, key);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  if (info.mtimeMs + env.IMAGE_RESULT_TTL_MINUTES * 60_000 <= Date.now()) {
    if (info.nlink === 1 && !isImageResultStorageMirrorPending(key)) {
      await rm(path, { force: true }).catch(() => {});
    }
    return null;
  }
  const extension = key.split('.').pop()?.toLowerCase() || 'jpg';
  return { path, mime: mimeForExtension(extension), size: info.size };
}
