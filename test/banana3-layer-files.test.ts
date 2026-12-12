import { expect, test, vi } from 'vitest';
import { startLayerMock } from './fixtures/layer-canvas-mock.js';

vi.mock('node:dns/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: vi.fn(async () => [{ address: '1.1.1.1', family: 4 }]),
}));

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
