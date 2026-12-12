import { expect, test, vi } from 'vitest';
import sharp from 'sharp';
import { startLayerMock } from './fixtures/layer-canvas-mock.js';
import { downloadGeminiLayerBytes, prepareGenericImageDataUrlReference } from '../src/modules/ai/seedream-references.js';

vi.mock('node:dns/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: vi.fn(async () => [{ address: '1.1.1.1', family: 4 }]),
}));

test('only Gemini result downloads accept mislabeled, fully decoded rasters', async () => {
  const url = 'https://banana-images.example.test/signed.png';
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#00ff0088' } }).png().toBuffer();
  const read = (limit = 1024) => downloadGeminiLayerBytes(url, AbortSignal.timeout(2000), limit);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(new Uint8Array(png), { headers: { 'content-type': 'image/jpeg' } }));
  try {
    await expect(read()).resolves.toEqual(png);
    await expect(prepareGenericImageDataUrlReference(url)).rejects.toThrow(/MIME type/);
    await expect(read(10)).rejects.toThrow(/exceeds/);
    fetch.mockResolvedValueOnce(new Response('<html>sign in</html>', { headers: { 'content-type': 'image/png' } }));
    await expect(read()).rejects.toThrow(/invalid/);
    fetch.mockResolvedValueOnce(new Response(new Uint8Array(png), { status: 206 }));
    await expect(read()).rejects.toThrow(/incomplete/);
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(read()).rejects.toMatchObject({ statusCode: 403 });
  } finally { fetch.mockRestore(); }
});

test('delivers 5 signed Gemini files once, charging for 5 of 7 reserved images', async () => {
  const mock = await startLayerMock(0);
  try {
    const save = await mock.app.inject({ method: 'PUT', url: '/v1/admin/ai-models/local-layer-model/layer-routes/mock-a/split',
      payload: { config: { enabled: true, endpoint: '/v1beta/models/mock-a-model:generateContent', adapter: 'gemini-native',
        imageSize: '2K', creditsPerOutputImage: '12', maxMegapixels: 64, maxLayers: 6 } } });
    expect(save.statusCode).toBe(200);
    const post = async (prompt = 'native-files-fixture') => (await mock.app.inject({ method: 'POST', url: '/v1/ai/canvas-layers', payload: {
      operation: 'split', image: mock.paths.poster, prompt, clientRequestId: prompt + '-001',
      expectedCredits: '84', expectedCreditsPerOutputImage: '12',
    } })).json();
    const failed = await post('native-unavailable-fixture');
    expect(failed).toMatchObject({ status: 'failed', chargedCredits: '0.000000',
      message: '上游返回了图片地址，但下载失败。预留积分已释放。' });
    expect(failed.result).toBeUndefined();
    expect(await post('native-unavailable-fixture')).toEqual(failed);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({ balance: '100', reservations: '0' });
    const calls = mock.upstreamCalls().length;
    expect(calls).toBe(1);
    const result = await post();
    expect(result).toMatchObject({ status: 'success', chargedCredits: '60.000000',
      result: { operation: 'split', width: 2015, height: 2015, base: { asset: 0 } } });
    expect(result.result.assets).toHaveLength(5);
    expect(result.result.layers.map((layer: { asset: number }) => layer.asset)).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(result)).not.toContain('signature=');
    expect(await post()).toEqual(result);
    expect(mock.upstreamCalls()).toHaveLength(calls + 1);
    expect(mock.uselgReads()).toEqual(['/unavailable', '/0', '/1', '/2', '/3', '/4']);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({ balance: '40', reservations: '0' });
  } finally { await mock.close(); }
}, 20_000);

test('reads a completed USELG media_tasks receipt once and delivers its five signed layers in order', async () => {
  const mock = await startLayerMock(0);
  try {
    mock.useMockAProviderKind('USELG');
    const save = await mock.app.inject({ method: 'PUT', url: '/v1/admin/ai-models/local-layer-model/layer-routes/mock-a/split',
      payload: { config: { enabled: true, endpoint: '/v1beta/models/mock-a-model:generateContent', adapter: 'gemini-native',
        imageSize: '2K', creditsPerOutputImage: '12', maxMegapixels: 64, maxLayers: 6 } } });
    expect(save.statusCode).toBe(200);
    const clientRequestId = 'native-media-tasks-fixture-001';
    const post = async () => (await mock.app.inject({ method: 'POST', url: '/v1/ai/canvas-layers', payload: {
      operation: 'split', image: mock.paths.poster, prompt: 'native-media-tasks-fixture', clientRequestId,
      expectedCredits: '84', expectedCreditsPerOutputImage: '12',
    } })).json();
    const result = await post();
    expect(result).toMatchObject({ status: 'success', chargedCredits: '60.000000', imageBilling: { imageCount: 5 },
      result: { operation: 'split', width: 2709, height: 1504, base: { asset: 0 } } });
    expect(result.result.layers.map((layer: { asset: number }) => layer.asset)).toEqual([1, 2, 3, 4]);
    expect(result.result.assets).toHaveLength(5);
    for (const [index, asset] of result.result.assets.entries()) {
      const png = await mock.app.inject(new URL(asset).pathname);
      expect(png.headers['content-type']).toBe('image/png');
      const pixel = await sharp(png.rawPayload).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
      expect(pixel[0]).toBe(index * 30);
    }
    expect(JSON.stringify(result)).not.toContain('signature=');
    expect((await mock.app.inject('/v1/ai/canvas-layers/by-request/' + clientRequestId)).json()).toEqual(result);
    expect(await post()).toEqual(result);
    expect(mock.upstreamCalls()).toHaveLength(1);
    expect(mock.uselgReads()).toEqual(['/v1/images/tasks/imgtask_fixturedemo',
      '/task/0', '/task/1', '/task/2', '/task/3', '/task/4']);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({
      balance: '40', reservations: '0', ledger: [
        { type: 'RESERVE', amount: '-84' }, { type: 'CHARGE', amount: '60' }, { type: 'RELEASE', amount: '24' },
      ],
    });
  } finally { await mock.close(); }
}, 20_000);

test('delivers six USELG layers despite a provisional count of one, mislabeled PNGs and an expired signed URL', async () => {
  const mock = await startLayerMock(0);
  try {
    mock.useMockAProviderKind('USELG');
    const save = await mock.app.inject({ method: 'PUT', url: '/v1/admin/ai-models/local-layer-model/layer-routes/mock-a/split',
      payload: { config: { enabled: true, endpoint: '/v1beta/models/mock-a-model:generateContent', adapter: 'gemini-native',
        imageSize: '2K', creditsPerOutputImage: '12', maxMegapixels: 64, maxLayers: 6 } } });
    expect(save.statusCode).toBe(200);
    const clientRequestId = 'native-pending-layers-fixture-001';
    const result = (await mock.app.inject({ method: 'POST', url: '/v1/ai/canvas-layers', payload: {
      operation: 'split', image: mock.paths.poster, prompt: 'native-pending-layers-fixture', clientRequestId,
      expectedCredits: '84', expectedCreditsPerOutputImage: '12',
    } })).json();
    expect(result).toMatchObject({ status: 'success', chargedCredits: '72.000000', imageBilling: { imageCount: 6 },
      result: { operation: 'split', width: 2720, height: 1530, base: { asset: 0 } } });
    expect(result.result.layers.map((layer: { asset: number }) => layer.asset)).toEqual([1, 2, 3, 4, 5]);
    expect(result.result.assets).toHaveLength(6);
    for (const [index, asset] of result.result.assets.entries()) {
      const png = await mock.app.inject(new URL(asset).pathname);
      expect(png.headers['content-type']).toBe('image/png');
      const pixel = await sharp(png.rawPayload).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
      expect(pixel[0]).toBe(index * 30);
    }
    expect(JSON.stringify(result)).not.toContain('signature=');
    const read = async () => (await mock.app.inject('/v1/ai/canvas-layers/by-request/' + clientRequestId)).json();
    expect(await read()).toEqual(result);
    expect(await read()).toEqual(result);
    expect(mock.upstreamCalls()).toMatchObject([{ method: 'POST' }]);
    expect(mock.uselgReads()).toEqual(['/v1/images/tasks/imgtask_pendinglayers?view=summary',
      '/summary/0', '/summary/1', '/summary/2', '/summary/3',
      '/v1/images/tasks/imgtask_pendinglayers/assets/result-3.png?download=1',
      '/v1/images/tasks/imgtask_pendinglayers/assets/result-3.png', '/summary/4', '/summary/5']);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({
      balance: '28', reservations: '0', ledger: [
        { type: 'RESERVE', amount: '-84' }, { type: 'CHARGE', amount: '72' }, { type: 'RELEASE', amount: '12' },
      ],
    });
  } finally { await mock.close(); }
}, 20_000);

test('does not download or bill an incomplete successful manifest', async () => {
  const mock = await startLayerMock(0);
  try {
    mock.useMockAProviderKind('USELG');
    const save = await mock.app.inject({ method: 'PUT', url: '/v1/admin/ai-models/local-layer-model/layer-routes/mock-a/split',
      payload: { config: { enabled: true, endpoint: '/v1beta/models/mock-a-model:generateContent', adapter: 'gemini-native',
        imageSize: '2K', creditsPerOutputImage: '12', maxMegapixels: 64, maxLayers: 6 } } });
    expect(save.statusCode).toBe(200);
    const post = async () => (await mock.app.inject({ method: 'POST', url: '/v1/ai/canvas-layers', payload: {
      operation: 'split', image: mock.paths.poster, prompt: 'native-incomplete-fixture', clientRequestId: 'native-incomplete-001',
      expectedCredits: '84', expectedCreditsPerOutputImage: '12',
    } })).json();
    const result = await post();
    expect(result).toMatchObject({ status: 'failed', chargedCredits: '0.000000', message: expect.stringContaining('未完整') });
    expect(JSON.stringify(result)).not.toMatch(/signature|imgtask|https:/);
    expect(await post()).toEqual(result);
    expect(mock.upstreamCalls()).toHaveLength(1);
    expect(mock.uselgReads()).toEqual([]);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({ balance: '100', reservations: '0' });
  } finally { await mock.close(); }
}, 20_000);

test('delivers direct Gemini edit output on USELG without treating generateContent as a task endpoint', async () => {
  const mock = await startLayerMock(0);
  try {
    mock.useMockAProviderKind('USELG');
    const save = await mock.app.inject({ method: 'PUT', url: '/v1/admin/ai-models/local-layer-model/layer-routes/mock-a/edit',
      payload: { config: { enabled: true, endpoint: '/v1beta/models/mock-a-model:generateContent', adapter: 'gemini-native',
        imageSize: '2K', creditsPerRequest: '8', maxMegapixels: 2, maxLayers: 1 } } });
    expect(save.statusCode).toBe(200);
    const post = async () => (await mock.app.inject({ method: 'POST', url: '/v1/ai/canvas-layers', payload: {
      operation: 'edit', image: mock.paths.poster, prompt: 'native-direct-edit-fixture',
      clientRequestId: 'native-direct-edit-fixture-001', expectedCredits: '8',
    } })).json();
    const result = await post();
    expect(result).toMatchObject({ status: 'success', chargedCredits: '8.000000',
      result: { operation: 'edit', image: { width: 320, height: 400 }, assets: [expect.any(String)] } });
    expect(await post()).toEqual(result);
    expect(mock.upstreamCalls()).toHaveLength(1);
    expect(mock.uselgReads()).toEqual([]);
    expect((await mock.app.inject('/fixture/receipt')).json()).toMatchObject({ balance: '92', reservations: '0' });
  } finally { await mock.close(); }
}, 20_000);
