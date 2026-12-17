import type { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ensureAiCatalogSeeded } from '../src/modules/ai/catalog-seed.js';
import { getPublicPriceList } from '../src/modules/ai/public-price-list.js';
import { aiRoutes } from '../src/modules/ai/routes.js';

vi.mock('../src/modules/ai/catalog-seed.js', () => ({ ensureAiCatalogSeeded: vi.fn() }));

function model(id: string, modality: string, pricing: Record<string, unknown>, capabilities = {}) {
  return {
    canonicalModelKey: id, displayName: `Model ${id}`, modality, capabilities, billingType: pricing.billingType,
    aliases: [{ alias: 'private-alias' }],
    pricing: { currentVersion: { version: 3, pricing }, pendingPrice: 'draft' },
  };
}

async function list(...rows: ReturnType<typeof model>[]) {
  const findMany = vi.fn(async () => rows);
  const db = { aiModel: { findMany } } as unknown as PrismaClient;
  const { models } = await getPublicPriceList(db);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { enabled: true, visible: true, status: 'PUBLISHED', pricing: { is: { currentVersionId: { not: null } } } },
  }));
  return models;
}

describe('public price list', () => {
  it('requires authentication before reading the catalog and prevents HTTP response caching', async () => {
    const findMany = vi.fn(async () => [model('a', 'chat', { billingType: 'request', creditsPerRequest: '2' })]);
    const app = Fastify();
    app.decorate('prisma', { aiModel: { findMany } } as unknown as PrismaClient);
    app.decorate('authenticateAccessToken', async (request, reply) => {
      if (request.headers.authorization !== 'Bearer test-only') return reply.code(401).send({ error: 'unauthorized' });
    });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    try {
      const url = '/v1/ai/price-list';
      expect((await app.inject(url)).statusCode).toBe(401);
      expect(ensureAiCatalogSeeded).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
      const response = await app.inject({ url, headers: { authorization: 'Bearer test-only' } });
      expect(response.statusCode).toBe(200);
      expect(ensureAiCatalogSeeded).toHaveBeenCalledWith(app.prisma);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual({ models: [
        { id: 'a', displayName: 'Model a', modality: 'chat', rates: [{ label: '每次请求', price: '2', unit: '次' }] },
      ] });
    } finally {
      await app.close();
    }
  });

  it('limits the response to public prices for three modalities, without aliases, drafts or costs', async () => {
    const models = await list(
      model('a', 'audio', { billingType: 'music_flat', creditsPerRequest: '1' }),
      model('b', 'chat', { billingType: 'request', creditsPerRequest: '10.000000', cost: 'private' }),
      model('c', 'image', { billingType: 'image_count', creditsPerImage: 'invalid' }),
      model('d', 'video', { billingType: 'video_flat', credits: '0' }),
    );
    expect(models).toEqual([
      { id: 'b', displayName: 'Model b', modality: 'chat', rates: [{ label: '每次请求', price: '10', unit: '次' }] },
      { id: 'c', displayName: 'Model c', modality: 'image', rates: [] },
      { id: 'd', displayName: 'Model d', modality: 'video', rates: [{ label: '每条视频', price: '0', unit: '条' }] },
    ]);
  });

  it('retains exact token and cache prices across distinct tiers and combines equal tiers', async () => {
    const standard = {
      inputCreditsPerMillion: '120', outputCreditsPerMillion: '600.5',
      cachedInputCreditsPerMillion: '0.000001', cacheWriteCreditsPerMillion: '0',
    };
    const profile = { billingType: 'token', contextThresholdTokens: 200000, standard };
    const [single, tiered] = await list(
      model('single', 'chat', { ...profile, extended: { ...standard, inputCreditsPerMillion: '120.00' } }),
      model('tiered', 'chat', { ...profile, extended: { ...standard, cacheWriteCreditsPerMillion: '9999999999999999.999999' } }),
    );
    expect(single?.rates).toEqual([
      { label: '普通输入', price: '120', unit: '百万 Token' },
      { label: '输出', price: '600.5', unit: '百万 Token' },
      { label: '缓存命中', price: '0.000001', unit: '百万 Token' },
      { label: '缓存写入', price: '0', unit: '百万 Token' },
    ]);
    expect(tiered?.rates).toHaveLength(8);
    expect(tiered?.rates[0]?.label).toBe('输入 ≤ 200,000 Token · 普通输入');
    expect(tiered?.rates[7]).toEqual({ label: '输入 > 200,000 Token · 缓存写入', price: '9999999999999999.999999', unit: '百万 Token' });
  });

  it('respects image count, request overrides, supported resolutions, qualities and separate operation rates', async () => {
    const [count, sizes, operations] = await list(
      model('count', 'image', { billingType: 'image_count', creditsPerImage: '5' }),
      model('sizes', 'image', {
        billingType: 'image_resolution', creditsPerImageByResolution: { '2K': '10', '4k': '20' },
        creditsPerImageByResolutionQuality: { '2k': { high: '11', low: '7' }, '4k': { high: '30' } },
      }, { billingMode: 'per_request', supportedResolutions: ['2k'], supportedQualities: ['high'] }),
      model('operations', 'image', {
        billingType: 'image_flat', creditsPerRequest: '8',
        creditsPerOperation: { imagine: { fast: '10', relax: '0' }, upscale_creative: { turbo: '20' } },
      }),
    );
    expect(count?.rates).toEqual([{ label: '每张图片', price: '5', unit: '张' }]);
    expect(sizes?.rates).toEqual([
      { label: '2K', price: '10', unit: '次' },
      { label: '2K · 高质量', price: '11', unit: '次' },
    ]);
    expect(operations?.rates).toEqual([
      { label: '普通请求', price: '8', unit: '次' },
      { label: '生图 · 快速', price: '10', unit: '次' },
      { label: '生图 · 慢速', price: '0', unit: '次' },
      { label: '创意放大 · 极速', price: '20', unit: '次' },
    ]);
  });

  it('distinguishes video duration totals, per-second defaults, and additive reference charges', async () => {
    const [seconds, durations, sizes] = await list(
      model('seconds', 'video', { billingType: 'video_second', credits: '1.5', creditsByDuration: { 3: '90' } }),
      model('durations', 'video', {
        billingType: 'video_duration', creditsByDuration: { 5: '15', 6: '17' }, creditsPerSecond: '4',
        creditsPerExtraReferenceImage: '1', creditsPerReferenceVideoSecond: '2',
      }, { supportedDurations: [5, 10], supportsReferenceImages: false, supportsReferenceVideo: false }),
      model('sizes', 'video', {
        billingType: 'video_resolution_duration', creditsByResolution: { '1080P': '9', '720p': '4', '4k': '90' },
        includedReferenceImages: 5, creditsPerExtraReferenceImage: '0.25', creditsPerReferenceVideoSecond: '0.1',
        referenceVideoCreditsByResolution: { '1080P': '0.2' },
      }, { supportedResolutions: ['720p', '1080p'] }),
    );
    expect(seconds?.rates).toEqual([{ label: '视频时长', price: '1.5', unit: '秒' }]);
    expect(durations?.rates).toEqual([
      { label: '5 秒视频', price: '15', unit: '条' },
      { label: '其他时长', price: '4', unit: '秒' },
    ]);
    expect(sizes?.rates).toEqual([
      { label: '720p', price: '4', unit: '秒' },
      { label: '1080p', price: '9', unit: '秒' },
      { label: '参考图超过 5 张的部分', price: '0.25', unit: '张' },
      { label: '参考视频 · 1080p', price: '0.3', unit: '秒' },
      { label: '参考视频 · 其他分辨率', price: '0.1', unit: '秒' },
    ]);
  });
});
