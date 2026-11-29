import { mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_ENGINE_ASSETS } from '../src/modules/ai/client-assets.js';

const storage = vi.hoisted(() => ({
  headObject: vi.fn(),
  upload: vi.fn(),
  providerName: 'test storage',
}));

vi.mock('../src/modules/storage/service.js', () => ({ storageService: storage }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) };
});
vi.mock('../src/modules/ai/client-assets.js', () => ({
  CLIENT_ENGINE_ASSETS: Object.fromEntries(['first.zip', 'second.zip'].map((name) => [
    name,
    {
      size: 3,
      sha256: 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD',
      sourceUrl: `https://assets.example.test/${name}`,
    },
  ])),
}));

const asset = Object.values(CLIENT_ENGINE_ASSETS)[0]!;
const verifiedObject = { contentLength: asset.size, metadata: { sha256: asset.sha256 } };
const fetchAsset = vi.fn();
const originalArgv = process.argv;

describe('deploy-time client archive verification', () => {
  beforeEach(() => {
    vi.resetModules();
    storage.headObject.mockReset();
    storage.upload.mockReset();
    vi.mocked(mkdtemp).mockReset();
    fetchAsset.mockReset();
    vi.stubGlobal('fetch', fetchAsset);
    process.argv = ['node', 'upload-client-assets.js', '--download'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllGlobals();
  });

  it('checks already published assets without allocating any temporary space', async () => {
    storage.headObject.mockResolvedValue(verifiedObject);
    vi.mocked(mkdtemp).mockRejectedValueOnce(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));

    await import('../src/cli/upload-client-assets.js');
    expect(storage.headObject).toHaveBeenCalledTimes(2);
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(fetchAsset).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('verifies and removes each missing archive before downloading the next one', async () => {
    const published = new Set<string>();
    const temporaryDirectories: string[] = [];
    storage.headObject.mockImplementation(async (key: string) => published.has(key) ? verifiedObject : null);
    storage.upload.mockImplementation(async (request: { objectKey: string; source: string }) => {
      expect(existsSync(request.source)).toBe(true);
      temporaryDirectories.push(dirname(request.source));
      published.add(request.objectKey);
    });
    fetchAsset.mockImplementation(async () => {
      expect(temporaryDirectories.every((directory) => !existsSync(directory))).toBe(true);
      return new Response('abc');
    });

    await import('../src/cli/upload-client-assets.js');

    expect(fetchAsset).toHaveBeenCalledTimes(2);
    expect(storage.headObject.mock.calls.map(([key]) => key)).toEqual([
      'client-assets/first.zip', 'client-assets/first.zip',
      'client-assets/second.zip', 'client-assets/second.zip',
    ]);
    expect(temporaryDirectories).toHaveLength(2);
    expect(temporaryDirectories.every((directory) => !existsSync(directory))).toBe(true);
  });

  it('reports insufficient space when an archive actually needs downloading', async () => {
    storage.headObject.mockResolvedValue(null);
    vi.mocked(mkdtemp).mockRejectedValueOnce(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));

    await expect(import('../src/cli/upload-client-assets.js')).rejects.toThrow(/Insufficient space or inodes.*first\.zip/);
    expect(fetchAsset).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });
});
