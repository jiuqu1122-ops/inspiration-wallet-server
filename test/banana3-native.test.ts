import './setup-env.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { geminiNativeImageAdapter } from '../src/modules/ai/image-adapters/gemini-native.js';
import { canvasLayerInput, decodeCanvasLayerResult, layerUpstreamBody } from '../src/modules/ai/layer-canvas-adapters.js';
import { layerRouteMatchesModel, layerRouteSchema } from '../src/modules/ai/layer-canvas-config.js';
import { calculateSnapshotCharge, validatePricingCapabilities, type PricingSnapshot } from '../src/modules/ai/pricing-center.js';
import { canonicalDisplayName, defaultModelCapabilities, explicitCanonicalModelKey } from '../src/modules/ai/model-catalog.js';
import { bigmodelRequest, generatePreparedImageAdapterImages } from '../src/modules/ai/image-service.js';
import { GEMINI_LAYER_INLINE_MAX_BYTES } from '../src/modules/ai/gemini-native-limits.js';
import { env } from '../src/config/env.js';
import { createImageResultFromResponse, getImageResult } from '../src/modules/ai/image-result-store.js';
import { canvasResultBytes } from '../src/modules/ai/layer-canvas-adapters.js';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const config = { adapter: 'gemini-native' as const, maxLayers: 3, maxMegapixels: 1 };
const raster = async (alpha: number, width = 16, color = 180) => sharp({ create: {
  width, height: 12, channels: 4, background: { r: color, g: 50, b: 30, alpha },
} }).png().toBuffer();
const uri = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`;
const reply = (...images: Buffer[]) => ({ candidates: [{ content: { parts: images.map(bytes => ({
  inlineData: { mimeType: 'image/png', data: bytes.toString('base64') },
})) } }] });

describe('Banana3 native protocol', () => {
  afterEach(() => vi.restoreAllMocks());

  it('cancels native chunked bodies immediately at the fixed byte boundary while retaining Google authentication', async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(600)); }, cancel,
    }, { highWaterMark: 0 });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
    await expect(bigmodelRequest({ baseUrl: 'https://native.example' } as never,
      { apiKey: 'fixture-only', headers: {} }, '/v1beta/models/gemini-nano-banana-3:generateContent', {},
      undefined, 1000, undefined, { maxResponseBytes: 1024 })).rejects.toMatchObject({
      code: 'IMAGE_PROVIDER_RESPONSE_SIZE_LIMIT',
    });
    expect(pulls).toBe(2);
    expect(cancel).toHaveBeenCalledOnce();
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.has('x-goog-api-key')).toBe(true);
    expect(headers.has('authorization')).toBe(false);
  });

  it('stops ordinary native 8K generation after one oversized response without a transport/fallback error', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', {
      headers: { 'content-length': String(64 * 1024 ** 2 + 1) },
    }));
    const input = { userId: 'test', clientRequestId: 'banana-8k-limit', model: 'nano-banana-3', prompt: 'test',
      inputImages: [], aspectRatio: '16:9', count: 3, resolution: '8k', outputFormat: 'png' as const };
    const prepared = geminiNativeImageAdapter.buildRequest!({ upstreamModel: 'gemini-nano-banana-3',
      requestedCanonicalModel: 'banana3', resolvedCanonicalModel: 'banana3', canonicalModelId: 'b3',
      canonicalModelKey: 'banana3', routeId: 'b3-route', channelId: 'b3-channel',
      prompt: 'product', references: [], aspectRatio: '16:9', resolution: '8k', count: 3, outputFormat: 'png' });
    const error: unknown = await generatePreparedImageAdapterImages({ baseUrl: 'https://native.example' } as never,
      { apiKey: 'fixture-only', headers: {} }, input, prepared).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_SIZE_LIMIT', name: 'ProviderResponseSizeLimitError' });
    expect(error).not.toHaveProperty('status');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('refuses oversized inline totals before decoding or persisting any raster', async () => {
    const data = 'A'.repeat(4 * Math.ceil(GEMINI_LAYER_INLINE_MAX_BYTES / 3 / 3) + 4);
    const response = { candidates: [{ content: { parts: [1, 2, 3].map(() => ({
      inlineData: { mimeType: 'image/png', data },
    })) } }] };
    const read = vi.fn(), persist = vi.fn();
    await expect(decodeCanvasLayerResult(config, 'split', response, read, persist)).rejects.toThrow(/inline images exceed the byte limit/);
    expect(read).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('validates and stores real 8K rasters one at a time, retaining only result URLs', async () => {
    const originalStore = env.IMAGE_RESULT_STORE_DIR;
    env.IMAGE_RESULT_STORE_DIR = await mkdtemp(join(tmpdir(), 'banana3-8k-persist-'));
    try {
      const make = (alpha: number) => sharp({ create: { width: 8192, height: 4608, channels: 4,
        background: { r: 160, g: 90, b: 40, alpha } } }).png().toBuffer();
      const images = [await make(1), await make(.4), await make(.2)];
      const saved: string[] = [];
      let reads = 0;
      const result = await decodeCanvasLayerResult({ ...config, maxMegapixels: 200 }, 'split', reply(...images),
        async source => {
          expect(saved).toHaveLength(reads++);
          if (saved.length) expect(await getImageResult(new URL(saved.at(-1)!).pathname.split('/').at(-1)!)).not.toBeNull();
          return canvasResultBytes(source);
        }, async (index, decode) => {
          expect(index).toBe(saved.length);
          const { bytes, ...metadata } = await decode();
          const asset = await createImageResultFromResponse(new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } }));
          saved.push(asset);
          return { ...metadata, asset };
        });
      expect(result.assets).toEqual(saved);
      expect(result.assets).toHaveLength(3);
      expect(result.assets.every(asset => !asset.startsWith('data:'))).toBe(true);
      expect(result.structure).toMatchObject({ width: 8192, height: 4608, layers: [{ transparent: true }, { transparent: true }] });
    } finally { env.IMAGE_RESULT_STORE_DIR = originalStore; }
  }, 60_000);
  it('recognizes only documented Banana3 aliases without enabling 8K by default', () => {
    expect(explicitCanonicalModelKey('image', 'gemini-nano-banana-3')).toBe('nano-banana-3');
    expect(explicitCanonicalModelKey('image', 'nano-banana-3')).toBe('nano-banana-3');
    expect(explicitCanonicalModelKey('image', 'gemini-nano-banana-3-unconfirmed')).toBeNull();
    expect(canonicalDisplayName('nano-banana-3')).toBe('Nano Banana 3');
    expect(defaultModelCapabilities('nano-banana-3', 'image')).toMatchObject({ supportedResolutions: ['1k', '2k'] });
  });
  it('submits 8K and transparent background through the exact native model path', () => {
    const request = geminiNativeImageAdapter.buildRequest!({ upstreamModel: 'gemini-nano-banana-3',
      requestedCanonicalModel: 'banana3', resolvedCanonicalModel: 'banana3', canonicalModelId: 'b3',
      canonicalModelKey: 'banana3', routeId: 'b3-route', channelId: 'b3-channel',
      prompt: 'product', references: [], aspectRatio: '16:9', resolution: '8k', count: 1,
      outputFormat: 'png', background: 'transparent' });
    expect(request.endpoint).toBe('/v1beta/models/gemini-nano-banana-3:generateContent');
    expect(request.body).toMatchObject({ generationConfig: { responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { imageSize: '8K', aspectRatio: '16:9', background: 'TRANSPARENT' } } });
  });

  it('binds the layer endpoint to the selected upstream model', () => {
    const route = layerRouteSchema.parse({ ...config, enabled: true, creditsPerRequest: '5', imageSize: '8K',
      endpoint: '/v1beta/models/gemini-nano-banana-3:generateContent', maxMegapixels: 200 });
    expect(layerRouteMatchesModel(route, 'gemini-nano-banana-3')).toBe(true);
    expect(layerRouteMatchesModel(route, 'another-model')).toBe(false);
    expect(layerRouteSchema.safeParse({ ...route, endpoint: '//other-host/edit' }).success).toBe(false);
  });

  it('creates an exact same-size white-inside / black-outside rectangular edit mask', async () => {
    const input = canvasLayerInput.parse({ operation: 'edit', image: uri(await raster(1)), prompt: 'change color',
      clientRequestId: 'banana-mask-001', selection: { kind: 'rect', x: .25, y: .25, width: .5, height: .5 } });
    const body = await layerUpstreamBody('gemini-native', input, 'gemini-nano-banana-3', { width: 16, height: 12, alpha: true },
      { canonicalModelKey: 'banana3', maxLayers: 3, imageSize: '8K' });
    const request = body as { contents: Array<{ parts: Array<{ inlineData?: { data: string }; imageMetadata?: { referenceType: string } }> }>; generationConfig: unknown };
    const parts = request.contents[0]!.parts;
    expect(parts[1]?.imageMetadata?.referenceType).toBe('BASE_IMAGE');
    expect(parts[2]?.imageMetadata?.referenceType).toBe('MASK');
    const { data, info } = await sharp(Buffer.from(parts[2]!.inlineData!.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([16, 12]);
    expect(data[0]).toBe(0);
    expect(data[(3 * 16 + 4) * info.channels]).toBe(255);
    expect(data[(9 * 16 + 12) * info.channels]).toBe(0);
    expect(request.generationConfig).toMatchObject({ imageConfig: { imageSize: '8K', background: 'AUTO' } });
    const transparentBody = await layerUpstreamBody('gemini-native', { ...input, image: uri(await raster(.4)) },
      'gemini-nano-banana-3', { width: 16, height: 12, alpha: true }, { canonicalModelKey: 'banana3', maxLayers: 3 });
    expect(transparentBody).toMatchObject({ generationConfig: { imageConfig: { background: 'TRANSPARENT' } } });
  });

  it('normalizes independent full-frame layers into the existing canvas contract', async () => {
    const output = await decodeCanvasLayerResult(config, 'split', reply(await raster(1), await raster(.4), await raster(.2)));
    expect(output.assets).toHaveLength(3);
    expect(output.structure).toMatchObject({ operation: 'split', width: 16, height: 12,
      layers: [{ x: 0, y: 0, width: 16, height: 12, transparent: true }, { transparent: true }] });
  });

  it('keeps mixed inline and file layers in part order, without treating text URLs as layers', async () => {
    const base = await raster(1), front = await raster(.4), last = await raster(.2);
    const url = 'https://images.example.test/front?signature=(abc)';
    const read = vi.fn(async (source: string) => source === url ? front : canvasResultBytes(source));
    const parts = [
      { text: 'https://ignore.example.test' },
      { thought: true, fileData: { fileUri: 'https://exclude.example.test/hypothesis' } },
      { inline_data: { mime_type: 'image/png', data: base.toString('base64') } },
      { file_data: { mime_type: 'image/png', file_uri: url } },
      { inlineData: { mimeType: 'image/png', data: last.toString('base64') } },
    ];
    const output = await decodeCanvasLayerResult(config, 'split', { candidates: [{ content: { parts } }] }, read);
    expect(read.mock.calls.map(([source]) => source)).toEqual([base.toString('base64'), url, last.toString('base64')]);
    expect(output.assets).toHaveLength(3);
    expect(output.structure).toMatchObject({ base: { asset: 0 }, layers: [{ asset: 1 }, { asset: 2 }] });
  });

  it('rejects unsafe, partial and malformed file layers before delivering any bytes', async () => {
    const read = vi.fn(), pictures = reply(await raster(1), await raster(.4)).candidates[0]!.content.parts;
    for (const fileUri of ['file:///tmp/out', 'http://images.example.test/out', '']) {
      const response = { candidates: [{ content: { parts: [...pictures, { fileData: { fileUri } }] } }] };
      await expect(decodeCanvasLayerResult(config, 'split', response, read)).rejects.toMatchObject({ reason: 'invalid_file' });
    }
    const truncated = { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: pictures } }] };
    await expect(decodeCanvasLayerResult(config, 'split', truncated, read)).rejects.toMatchObject({ reason: 'incomplete' });
    expect(read).not.toHaveBeenCalled();
  });

  it('identifies repeated image content behind distinct links, invisible and opaque foregrounds', async () => {
    const base = await raster(1), front = await raster(.4);
    const files = { candidates: [{ content: { parts: [0, 1, 2].map(i => ({
      fileData: { fileUri: 'https://images.example.test/' + i, mimeType: 'image/png' },
    })) } }] };
    await expect(decodeCanvasLayerResult(config, 'split', files, async source => source.endsWith('0') ? base : front))
      .rejects.toMatchObject({ reason: 'duplicate' });
    await expect(decodeCanvasLayerResult(config, 'split', reply(base, await raster(0)))).rejects.toMatchObject({ reason: 'empty' });
    await expect(decodeCanvasLayerResult(config, 'split', reply(base, await raster(1, 16, 30)))).rejects.toMatchObject({ reason: 'opaque' });
    await expect(decodeCanvasLayerResult(config, 'split', reply(base, await raster(.5, 12)))).rejects.toMatchObject({ reason: 'dimensions' });
    await expect(decodeCanvasLayerResult({ ...config, maxLayers: 1 }, 'split', files)).rejects.toMatchObject({ reason: 'count' });
    const square = (alpha: number) => sharp({ create: { width: 800, height: 800, channels: 4,
      background: { r: 30, g: 60, b: 90, alpha } } }).png().toBuffer();
    await expect(decodeCanvasLayerResult(config, 'split', reply(await square(1), await square(.5))))
      .rejects.toMatchObject({ reason: 'pixels' });
  });

  it('rejects collages, alternative answers, duplicate rasters, opaque or differently sized layers', async () => {
    const base = await raster(1), front = await raster(.4);
    for (const response of [reply(base), { candidates: [...reply(base).candidates, ...reply(front).candidates] },
      reply(base, base), reply(base, await raster(1, 16, 120)), reply(base, await raster(.4, 8))]) {
      await expect(decodeCanvasLayerResult(config, 'split', response)).rejects.toThrow();
    }
  });

  it('requires an explicit 8K resolution price before quoting', () => {
    const pricing = { billingType: 'image_resolution', creditsPerImageByResolution: { '2k': '10' } };
    expect(() => validatePricingCapabilities('image', pricing, { supportedResolutions: ['2k', '8k'] })).toThrow(/8k/);
    const snapshot: PricingSnapshot = { schemaVersion: 1, canonicalModelId: 'b3', canonicalModelKey: 'banana3', modality: 'image',
      routeId: 'b3-route', priceVersionId: 'p1', priceVersion: 1, billingType: 'image_resolution', pricing,
      request: { resolution: '8k', count: 1 }, capturedAt: new Date().toISOString() };
    expect(() => calculateSnapshotCharge(snapshot)).toThrow(/missing/);
    snapshot.pricing = { ...pricing, creditsPerImageByResolution: { '2k': '10', '8k': '50' } };
    expect(calculateSnapshotCharge(snapshot).totalCredits).toBe('50.000000');
  });
});
