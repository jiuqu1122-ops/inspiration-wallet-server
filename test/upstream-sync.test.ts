import type { AiProviderChannel, PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { effectiveDiscoveryModality } from '../src/modules/ai/discovery-modality.js';
import {
  inferSuggestedModality,
  syncUpstreamModels,
  upstreamAdapterFor,
} from '../src/modules/ai/upstream-sync.js';
import { metasoMiniMaxDispatcher } from '../src/modules/providers/metaso-transport.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '1.1.1.1', family: 4 }]),
}));

const provider = (
  kind = 'USELG',
  capabilities = ['IMAGE', 'VIDEO'],
) => ({
  id: 'provider-uselg',
  name: 'USELG',
  kind,
  status: 'ACTIVE',
  priority: 10,
  baseUrl: 'https://8.8.8.8',
  defaultModel: null,
  allowInsecureHttp: false,
  encryptedSecrets: encryptProviderSecrets({ apiKey: 'sk-test', headers: {} }),
  apiKeyLast4: 'test',
  capabilities,
  paramOverrides: null,
  lastTestStatus: null,
  lastTestMessage: null,
  lastTestModelCount: null,
  lastTestedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}) as AiProviderChannel;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('upstream model modality inference', () => {
  it('syncs a saved Bigmodel chat channel with the legacy IMAGE default into the chat catalog', async () => {
    const channel = { ...provider('BIGMODEL', ['IMAGE']), defaultModel: 'gpt-6.1-sol' };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      data: [{ id: 'gpt-6.1-sol', capabilities: {
        supportsVision: true, chatProtocol: 'responses', supportedReasoningEfforts: ['ultra'], defaultReasoningEffort: 'ultra',
      } }, { id: 'custom-chat-alias' }, { id: 'gpt-image-2' }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const upsert = vi.fn();
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: { findFirst: vi.fn(async () => null) },
      aiModel: { findUnique: vi.fn(async () => null) },
      aiModelAlias: { findUnique: vi.fn(async () => null) },
      aiUpstreamDiscovery: { findUnique: vi.fn(async () => null), upsert },
    } as unknown as PrismaClient;
    await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ discovered: 3, unmapped: 3 });
    expect(upsert.mock.calls[0]?.[0].create.capabilities).toEqual({ supportsVision: true });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://8.8.8.8/v1/models', expect.anything());
    const headers = new Headers(fetchMock.mock.calls[0]?.[1].headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test');
    expect(headers.has('x-goog-api-key')).toBe(false);
    expect(upsert.mock.calls.map(([args]) => [args.create.upstreamModelId, args.create.suggestedModality, args.create.metadata.adapter]))
      .toEqual([['gpt-6.1-sol', 'chat', 'openai'], ['custom-chat-alias', 'chat', 'openai'], ['gpt-image-2', 'image', 'openai']]);
  });

  it('combines explicitly configured Bigmodel catalogs and lists shared IDs once', async () => {
    const channel = provider('BIGMODEL', ['LLM', 'IMAGE_NANO_BANANA']);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'model-a' }] }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: 'models/model-a' }, { name: 'models/model-b' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const models = await upstreamAdapterFor(channel).listModels(channel);
    expect(models.map(m => [m.upstreamModelId, m.modality])).toEqual([['model-a', 'chat'], ['model-b', 'image']]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['https://8.8.8.8/v1/models', 'https://8.8.8.8/v1beta/models']);
    expect(new Headers(fetchMock.mock.calls[1]?.[1].headers).get('x-goog-api-key')).toBe('sk-test');
  });

  it('stops a mixed Bigmodel sync before persisting a partial catalog', async () => {
    const channel = provider('BIGMODEL', ['LLM', 'IMAGE_NANO_BANANA']);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-6.1-sol' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const prisma = { aiProviderChannel: { findUnique: vi.fn(async () => channel) } } as unknown as PrismaClient;
    await expect(syncUpstreamModels(prisma, channel.id)).rejects.toThrow('HTTP 503 (/v1beta/models)');
  });

  it('falls back for an untyped Bigmodel key on a protocol rejection, but stops on authentication failure', async () => {
    const channel = provider('BIGMODEL', ['IMAGE']);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-6.1-sol' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = upstreamAdapterFor(channel);
    await expect(adapter.listModels(channel)).resolves.toMatchObject([{ modality: 'chat', metadata: { adapter: 'openai' } }]);
    await expect(adapter.listModels(channel)).rejects.toThrow('HTTP 401 (/v1beta/models)');
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://8.8.8.8/v1beta/models', 'https://8.8.8.8/v1/models', 'https://8.8.8.8/v1beta/models',
    ]);
  });

  it.each(['https://metaso.cn', 'https://metaso.cn/api/minimax'])(
    'syncs the Metaso H3 model through the IPv4 account probe at %s', async baseUrl => {
      const channel = { ...provider('MINIMAX', ['VIDEO_MINIMAX']), baseUrl };
      const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ balance: 50 }));
      vi.stubGlobal('fetch', fetchMock);
      const createRoute = vi.fn(async () => ({ id: 'minimax-h3-route' }));
      const prisma = {
        aiProviderChannel: { findUnique: vi.fn(async () => channel) },
        aiModel: { findUnique: vi.fn(async () => ({ id: 'minimax-h3-canonical' })) },
        aiModelRoute: { findFirst: vi.fn(async () => null), create: createRoute },
        aiUpstreamDiscovery: { findUnique: vi.fn(async () => null), upsert: vi.fn() },
      } as unknown as PrismaClient;

      await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ discovered: 1, mapped: 1, costChanges: 0 });
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://metaso.cn/api/minimax/v2/credits/balance',
        expect.objectContaining({ dispatcher: metasoMiniMaxDispatcher, redirect: 'error' }));
      const headers = new Headers(fetchMock.mock.calls[0]?.[1].headers);
      expect(headers.get('authorization')).toBe('Bearer sk-test');
      expect(headers.has('x-goog-api-key')).toBe(false);
      expect(createRoute).toHaveBeenCalledWith({ data: expect.objectContaining({
        canonicalModelId: 'minimax-h3-canonical', upstreamModelId: 'MiniMax-H3', enabled: false, healthStatus: 'UNKNOWN',
        adapterKey: 'MINIMAX_NATIVE_VIDEO',
        metadata: { adapter: 'minimax-h3', catalogSource: 'configured', inferredModality: 'video' },
      }) });
    },
  );

  it.each([null, 'LEGACY_VIDEO'])('refreshes a Metaso H3 route with adapter %s without overriding health or pricing', async adapterKey => {
    const channel = { ...provider('MINIMAX', ['VIDEO_MINIMAX']), baseUrl: 'https://metaso.cn' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ balance: 50 })));
    const update = vi.fn();
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: { findFirst: vi.fn(async () => ({
        id: 'minimax-h3-route', canonicalModelId: 'minimax-h3-canonical', healthStatus: 'FAILED', costProfile: { credits: 2 }, adapterKey,
      })), update },
    } as unknown as PrismaClient;

    await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ mapped: 1, statusChanges: 0, costChanges: 0 });
    expect(update).toHaveBeenCalledExactlyOnceWith({ where: { id: 'minimax-h3-route' }, data: {
      lastSyncedAt: expect.any(Date), ...(adapterKey ? {} : { adapterKey: 'MINIMAX_NATIVE_VIDEO' }),
    } });
  });

  it('rejects invalid Metaso credentials without changing the catalog or displaying the upstream response', async () => {
    const channel = { ...provider('MINIMAX', ['VIDEO_MINIMAX']), baseUrl: 'https://metaso.cn' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'secret-bearing upstream response' }, { status: 401 })));
    const findFirst = vi.fn();
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: { findFirst },
    } as unknown as PrismaClient;

    await expect(syncUpstreamModels(prisma, channel.id)).rejects.toThrow(/^MiniMax H3 渠道校验失败（HTTP 401）$/);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('discovers Ark model domains and an explicitly configured image endpoint', async () => {
    const channel = { ...provider('VOLCENGINE_ARK', ['IMAGE']), baseUrl: 'https://8.8.8.8/api/v3',
      defaultModel: 'ep-fixture' };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ object: 'list', data: [
      { id: 'seedream-fixture', domain: 'ImageGeneration' },
      { id: 'text-fixture', domain: 'VLM' },
      { id: 'embedding-fixture', domain: 'Embedding' },
    ] }));
    vi.stubGlobal('fetch', fetchMock);
    const items = await upstreamAdapterFor(channel).listModels(channel);
    expect(items.map(item => [item.upstreamModelId, item.modality])).toEqual([
      ['seedream-fixture', 'image'], ['text-fixture', 'chat'], ['embedding-fixture', null], ['ep-fixture', 'image'],
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://8.8.8.8/api/v3/models');
    const headers = new Headers(fetchMock.mock.calls[0]?.[1].headers);
    expect(headers.get('authorization')).toBe('Bearer sk-test');
    expect(headers.has('x-goog-api-key')).toBe(false);
  });

  it('keeps the managed Ark layer route settings when its upstream model is synchronized again', async () => {
    const channel = { ...provider('VOLCENGINE_ARK', ['IMAGE']), baseUrl: 'https://8.8.8.8/api/v3' };
    const canvasLayers = { split: { enabled: true, adapter: 'volcengine-ark', endpoint: '/images/generations',
      maxMegapixels: 16, maxLayers: 10, creditsPerRequest: '12' } };
    const route = { id: 'ark-layer-route', canonicalModelId: 'seedream-model', upstreamAvailable: true,
      healthStatus: 'HEALTHY', costProfile: null, metadata: { canvasLayers } };
    const update = vi.fn();
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: { findFirst: vi.fn(async () => route), update },
    } as unknown as PrismaClient;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ id: 'seedream-fixture', domain: 'ImageGeneration' }] })));
    await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ mapped: 1 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ metadata: expect.objectContaining({ canvasLayers }) }),
    }));
  });
  it.each([
    'sd2.0',
    'sd2.0-900-内置过脸',
    'sd2.0-933-内置过脸',
    'sd2.0-fast-900-卡真人',
    'sd2.0-fast-933-真人',
    'sd2.0-满血-933-真人',
    'sd2.5-10-卡真人',
    'sd-2-fast',
    'seedance-2.0',
    'seedance-2.5',
    'minimax_h3-768p',
  ])('recognizes the USELG alias %s as video', (upstreamModelId) => {
    expect(inferSuggestedModality(provider(), upstreamModelId, { id: upstreamModelId })).toBe('video');
  });

  it.each([
    'wan3.0-image',
    'sdxl',
    'sd3',
    'stable-diffusion-xl',
  ])('does not mistake the image model %s for a USELG video alias', (upstreamModelId) => {
    expect(inferSuggestedModality(provider(), upstreamModelId, { id: upstreamModelId })).toBe('image');
  });

  it('prefers explicit upstream type over a conflicting provider capability hint', () => {
    expect(inferSuggestedModality(
      provider('NEW_API', ['IMAGE']),
      'vendor-opaque-model',
      { id: 'vendor-opaque-model', type: 'video' },
    )).toBe('video');
  });

  it('recognizes supported explicit modality field names and values', () => {
    const imageProvider = provider('NEW_API', ['IMAGE']);
    expect(inferSuggestedModality(imageProvider, 'opaque-1', { model_type: 'text-to-image' })).toBe('image');
    expect(inferSuggestedModality(imageProvider, 'opaque-2', { modelType: 'video_generation' })).toBe('video');
    expect(inferSuggestedModality(imageProvider, 'opaque-3', { task_type: 'image-to-video' })).toBe('video');
    expect(inferSuggestedModality(imageProvider, 'opaque-4', { taskType: 'completion' })).toBe('chat');
    expect(inferSuggestedModality(imageProvider, 'opaque-5', { category: 'not-a-modality' })).toBe('image');
  });

  it('returns unknown when only ambiguous provider hints remain', () => {
    expect(inferSuggestedModality(
      provider('NEW_API', ['IMAGE', 'VIDEO']),
      'vendor-opaque-model',
      { id: 'vendor-opaque-model' },
    )).toBeNull();
  });

  it('uses a manual override as the effective modality', () => {
    expect(effectiveDiscoveryModality({
      modalityOverride: 'image',
      suggestedModality: 'video',
    })).toBe('image');
  });

  it('refreshes the automatic suggestion without overwriting a manual override', async () => {
    const channel = provider();
    const discovery = {
      id: 'discovery-uselg-sd2',
      status: 'UNMAPPED',
      modalityOverride: 'image',
      suggestedModality: 'image',
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'sd2.0-fast-933-真人' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const discoveryUpsert = vi.fn(async ({ update }: { update: Record<string, unknown> }) => {
      Object.assign(discovery, update);
      return discovery;
    });
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: { findFirst: vi.fn(async () => null), create: vi.fn() },
      aiModel: { findUnique: vi.fn(async () => null) },
      aiModelAlias: { findUnique: vi.fn(async () => null) },
      aiUpstreamDiscovery: {
        findUnique: vi.fn(async () => discovery),
        upsert: discoveryUpsert,
      },
    } as unknown as PrismaClient;

    await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ unmapped: 1 });
    expect(discoveryUpsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ suggestedModality: 'video' }),
    }));
    expect(discoveryUpsert.mock.calls[0]?.[0].update).not.toHaveProperty('modalityOverride');
    expect(effectiveDiscoveryModality(discovery)).toBe('image');
  });

  it('reports a mapped route modality mismatch without moving the route', async () => {
    const channel = provider();
    const routeUpdate = vi.fn(async (input: unknown) => input);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'sd2.0-933-内置过脸' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const prisma = {
      aiProviderChannel: { findUnique: vi.fn(async () => channel) },
      aiModelRoute: {
        findFirst: vi.fn(async () => ({
          id: 'route-mapped-to-image',
          canonicalModelId: 'canonical-image',
          upstreamAvailable: true,
          healthStatus: 'HEALTHY',
          costProfile: null,
          metadata: null,
        })),
        update: routeUpdate,
      },
    } as unknown as PrismaClient;

    await expect(syncUpstreamModels(prisma, channel.id)).resolves.toMatchObject({ mapped: 1, unmapped: 0 });
    expect(routeUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'route-mapped-to-image' },
      data: expect.objectContaining({
        metadata: expect.objectContaining({ inferredModality: 'video' }),
      }),
    }));
    for (const [call] of routeUpdate.mock.calls) {
      expect((call as { data: Record<string, unknown> }).data).not.toHaveProperty('canonicalModelId');
    }
  });
});
