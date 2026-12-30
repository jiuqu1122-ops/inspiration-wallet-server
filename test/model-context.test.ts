import Fastify from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { getModelContextCapacity, projectModelContext, readModelCapacity } from '../src/modules/ai/model-context.js';
import { resolveChatRouteCapacities } from '../src/modules/ai/model-capacity.js';
import { normalizeModelCapabilities, normalizePublicModelCapabilities } from '../src/modules/ai/model-catalog.js';
import { chatModelSettings, resolveChatProtocol } from '../src/modules/ai/reasoning-effort.js';
import { upstreamContextMetadata } from '../src/modules/ai/upstream-sync.js';
import { aiRoutes } from '../src/modules/ai/routes.js';
import { aiModelAdminRoutes } from '../src/modules/ai/model-admin-routes.js';

vi.mock('../src/modules/ai/catalog-seed.js', () => ({ ensureAiCatalogSeeded: vi.fn() }));

const route = (id: string, override: unknown = null) => ({ id, channelId: `private-${id}`, upstreamModelId: `upstream-${id}`,
  enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY', channel: { id: `private-${id}`, status: 'ACTIVE' }, capabilitiesOverride: override });
function fixture(capabilities: unknown = {}, routes = [route('one')], routingMode = 'MANAGED') {
  const model = { id: 'internal-db-id', canonicalModelKey: 'selected-chat', modality: 'chat', enabled: true, visible: true,
    status: 'PUBLISHED', routingMode, defaultRouteId: routes[0]?.id, capabilities, routes };
  const discoveries: Array<{ channelId: string; upstreamModelId: string; context: unknown }> = [];
  const prisma = {
    aiModel: { findUnique: vi.fn(async ({ where }: { where: { canonicalModelKey: string } }) => where.canonicalModelKey === model.canonicalModelKey ? model : null), findMany: vi.fn(async () => [model]) },
    aiModelAlias: { findUnique: vi.fn(async () => ({ canonicalModel: model })) },
    aiProviderChannel: { findMany: vi.fn(async () => routes.map(route => ({ id: route.channelId }))) },
    aiUpstreamDiscovery: { findMany: vi.fn(async () => discoveries) },
  };
  return { model, prisma, db: prisma as unknown as PrismaClient, discoveries };
}

describe('explicit model context capacity', () => {
  it('round-trips admin model and route edits via HTTP and revokes desktop options without changing the model protocol', async () => {
    const f = fixture();
    const active = f.model.routes[0]!;
    const update = (record: object) => async ({ data }: { data: object }) => {
      Object.assign(record, data);
      return { count: 1 };
    };
    Object.assign(f.prisma.aiModel, { updateMany: update(f.model), findUniqueOrThrow: async () => f.model });
    Object.assign(f.prisma, {
      $transaction: (operation: (transaction: PrismaClient) => unknown) => operation(f.db),
      aiModelRoute: { findUnique: async () => ({ ...active, canonicalModel: { modality: 'chat' } }),
        updateMany: update(active), findUniqueOrThrow: async () => active },
    });
    const app = Fastify();
    app.decorate('prisma', f.db);
    app.decorate('authenticateAccessToken', async request => { request.user = { sub: 'fixture' } as typeof request.user; });
    await app.register(aiModelAdminRoutes, { prefix: '/admin' });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    const settings = async () => (await app.inject({ method: 'GET', url: '/v1/ai/models/context?model=selected-chat',
      headers: { 'X-Drawer-Model-Capabilities': '1' } })).json();
    const patch = (capabilities: object) => app.inject({ method: 'PATCH', url: '/admin/selected-chat', payload: { capabilities } });
    try {
      const capabilities = { chatProtocol: 'responses', supportedReasoningEfforts: ['none', 'high', 'ultra'], defaultReasoningEffort: 'none' };
      expect((await patch(capabilities)).statusCode).toBe(200);
      expect(await settings()).toMatchObject({ supportedReasoningEfforts: ['none', 'high', 'ultra'], defaultReasoningEffort: 'none' });
      const capabilitiesOverride = { chatProtocol: 'chat_completions', supportedReasoningEfforts: ['none', 'ultra'] };
      const saved = await app.inject({ method: 'PATCH', url: '/admin/routes/one', payload: { capabilitiesOverride } });
      expect(saved.statusCode).toBe(200);
      const admin = (await app.inject({ method: 'GET', url: '/admin/selected-chat' })).json();
      expect(admin).toMatchObject({ capabilities, routes: [{ capabilitiesOverride }] });
      expect(resolveChatProtocol(admin.capabilities, admin.routes[0].capabilitiesOverride)).toBe('chat_completions');
      expect(await settings()).toMatchObject({ supportedReasoningEfforts: ['none', 'ultra'], defaultReasoningEffort: 'none' });
      expect((await patch({ ...capabilities, defaultReasoningEffort: 'low' })).statusCode).toBe(400);
      expect((await patch({ ...capabilities, chatProtocol: 'unknown' })).statusCode).toBe(400);
      expect((await patch({ chatProtocol: 'responses', supportedReasoningEfforts: [] })).statusCode).toBe(200);
      const disabled = await settings();
      expect(disabled).not.toHaveProperty('supportedReasoningEfforts');
      expect(disabled).not.toHaveProperty('defaultReasoningEffort');
      expect(f.model.capabilities).toEqual({ chatProtocol: 'responses', supportedReasoningEfforts: [] });
    } finally { await app.close(); }
  });
  it('uses only configured chat protocols with route precedence', () => {
    expect(resolveChatProtocol({}, undefined)).toBe('chat_completions');
    expect(resolveChatProtocol({ chatProtocol: 'responses' }, {})).toBe('responses');
    expect(resolveChatProtocol({ chatProtocol: 'responses' }, { chatProtocol: 'chat_completions' })).toBe('chat_completions');
    expect(() => normalizeModelCapabilities({ chatProtocol: 'https://other.test' })).toThrow();
  });
  it('requires explicit model settings and applies restrictions on all fallback routes', () => {
    const configured = { supportedReasoningEfforts: ['ultra', 'none', 'high'], defaultReasoningEffort: 'high', supportsVision: true };
    expect(normalizeModelCapabilities(configured)).toMatchObject({ supportedReasoningEfforts: ['none', 'high', 'ultra'] });
    expect(() => normalizeModelCapabilities({ ...configured, defaultReasoningEffort: 'low' })).toThrow();
    expect(() => normalizeModelCapabilities({ supportedReasoningEfforts: ['invalid'] })).toThrow();
    expect(chatModelSettings({}, [configured])).toEqual({ supportsVision: true });
    expect(chatModelSettings({}, [{ supportsVision: true }, {}])).toEqual({});
    expect(chatModelSettings(configured, [null, { supportedReasoningEfforts: ['none', 'low'], supportsVision: false }]))
      .toEqual({ supportedReasoningEfforts: ['none'], supportsVision: false });
    expect(chatModelSettings(configured, [{ supportedReasoningEfforts: [] }])).toEqual({ supportsVision: true });
    expect(chatModelSettings(configured, [null])).toMatchObject({ defaultReasoningEffort: 'high' });
  });
  it('never treats a price tier, input pricing bound, or model name as a window', () => {
    expect(readModelCapacity({ contextTiers: [{ maxInputTokens: 272000 }], maxInputTokens: 272000 })).toEqual({ contextWindowTokens: undefined, maxOutputTokens: undefined });
    expect(projectModelContext('gpt-future-1m', { contextTiers: [{ maxInputTokens: 272000 }] }, [{ key: 'route', override: null, discovery: null }]))
      .toMatchObject({ canonicalModelId: 'gpt-future-1m', contextWindowTokens: null, source: 'unknown' });
  });
  it.each([128_000, 256_000, 1_048_576, 2_000_000])('preserves an explicitly declared %i window without an application clamp', capacity => {
    expect(projectModelContext('model', { contextWindowTokens: capacity, maxOutputTokens: 32768 }, [{ key: 'a', override: null, discovery: null }]))
      .toMatchObject({ contextWindowTokens: capacity, maxOutputTokens: 32768, source: 'canonical-config' });
  });
  it('uses the safe minimum across every fallback and all common/route/discovery constraints', () => {
    const result = projectModelContext('model', { maxContextTokens: 1_048_576, maxOutputTokens: 64000 }, [
      { key: 'a', override: { contextWindowTokens: 512000 }, discovery: { inputTokenLimit: 1_048_576, outputTokenLimit: 32000 } },
      { key: 'b', override: {}, discovery: { context_length: 256000, outputTokenLimit: 16000 } },
    ]);
    expect(result).toMatchObject({ contextWindowTokens: 256000, maxOutputTokens: 16000, source: 'mixed' });
  });
  it('respects a smaller known limit even when a fallback has no metadata', () => {
    const limits = projectModelContext('model', {}, [
      { key: 'a', override: { maxOutputTokens: 6000 }, discovery: 32000 },
      { key: 'b', override: null, discovery: null },
    ]);
    expect(limits).toMatchObject({ contextWindowTokens: 32000, maxOutputTokens: 6000 });
  });
  it('refuses a partial discovery window unless a canonical declaration covers the unknown route', () => {
    const routes = [{ key: 'a', override: null, discovery: 256000 }, { key: 'b', override: null, discovery: null }];
    expect(projectModelContext('model', {}, routes)).toMatchObject({ contextWindowTokens: null, source: 'unknown' });
    expect(projectModelContext('model', { contextWindowTokens: 128000 }, routes)).toMatchObject({ contextWindowTokens: 128000, source: 'mixed' });
  });
  it('accepts only explicit finite integer limits and keeps revision stable under route reordering', () => {
    for (const value of [null, 0, -1, false, 128.5, '1m', Infinity, { max_tokens: 999999 }, [{ maxInputTokens: 272000 }]]) {
      expect(readModelCapacity(value, true).contextWindowTokens).toBeUndefined();
    }
    const routes = [{ key: 'b', override: null, discovery: { context_window: '262144' } }, { key: 'a', override: { maxContextTokens: 128000 }, discovery: null }];
    const one = projectModelContext('model', {}, routes), two = projectModelContext('model', {}, [...routes].reverse());
    expect(one.revision).toMatch(/^[a-f0-9]{64}$/); expect(one).toEqual(two);
    expect(one.revision).not.toBe(projectModelContext('model', {}, [routes[0]]).revision);
    expect(JSON.stringify(one)).not.toMatch(/"key"|context_window|private|upstream/);
  });
  it('keeps Gemini input/output metadata and OpenAI context_length during discovery', () => {
    expect(readModelCapacity(upstreamContextMetadata({ inputTokenLimit: 1_048_576, outputTokenLimit: 65536 }), true))
      .toEqual({ contextWindowTokens: 1_048_576, maxOutputTokens: 65536 });
    expect(readModelCapacity(upstreamContextMetadata({ context_length: 262144, max_output_tokens: 8192 }), true))
      .toEqual({ contextWindowTokens: 262144, maxOutputTokens: 8192 });
    expect(readModelCapacity(upstreamContextMetadata({ context: 128000 }), true).contextWindowTokens).toBe(128000);
    expect(readModelCapacity(upstreamContextMetadata({ context: '272000', top_provider: { max_completion_tokens: '72000' } }), true))
      .toEqual({ contextWindowTokens: 272000, maxOutputTokens: 72000 });
    expect(readModelCapacity(upstreamContextMetadata({ max_tokens: 8192, capabilities: { max_completion_tokens: 96000 } }), true))
      .toEqual({ contextWindowTokens: undefined, maxOutputTokens: 96000 });
  });
  it('publishes only optional explicit canonical capacity fields and preserves pricing data', () => {
    const tiers = [{ maxInputTokens: 272000 }];
    const source = { contextTiers: tiers, contextWindowTokens: 1_048_576, maxOutputTokens: 16384, apiKey: 'must not expose' };
    expect(normalizePublicModelCapabilities(source)).toMatchObject({ contextWindowTokens: 1_048_576, maxOutputTokens: 16384 });
    expect(normalizePublicModelCapabilities({ contextTiers: tiers })).not.toHaveProperty('contextWindowTokens');
    expect(normalizePublicModelCapabilities(source)).not.toHaveProperty('apiKey'); expect(source.contextTiers).toEqual(tiers);
  });
});

describe('read-only catalog capacity resolution', () => {
  it('dispatches with each route’s declared limits in attempt order and keeps the desktop fallback minimum', async () => {
    const primary = route('z-primary');
    const backup = route('a-backup', { maxOutputTokens: 16384 });
    const capacities = { contextWindowTokens: 272000, maxOutputTokens: 272000 };
    const f = fixture(capacities, [primary, backup]);
    f.discoveries.push({ channelId: backup.channelId, upstreamModelId: backup.upstreamModelId,
      context: { context_length: '128000', max_completion_tokens: '8192' } });
    const routes = [primary, backup].map(({ channelId, upstreamModelId, capabilitiesOverride }) =>
      ({ channelId, upstreamModelId, override: capabilitiesOverride }));
    expect(await resolveChatRouteCapacities(f.db, capacities, routes)).toEqual([
      capacities, { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    ]);
    expect(f.prisma.aiUpstreamDiscovery.findMany).toHaveBeenCalledOnce();
    expect(await getModelContextCapacity(f.db, 'selected-chat')).toMatchObject({ contextWindowTokens: 128000, maxOutputTokens: 8192 });
  });
  it('does not derive output limits from a window, a model name, pricing or request defaults', async () => {
    const f = fixture();
    const base = { channelId: 'private', upstreamModelId: 'chat-1m', override: null };
    const entries = [base, { ...base, override: { contextWindowTokens: 32768 } },
      { ...base, override: { maxOutputTokens: 64000 } }];
    const unrelated = { max_tokens: 8192, maxInputTokens: 88000, contextTiers: [{ maxInputTokens: 272000 }] };
    f.discoveries.push({ ...base, context: unrelated });
    expect(await resolveChatRouteCapacities(f.db, unrelated, entries)).toEqual([
      { contextWindowTokens: null }, { contextWindowTokens: 32768 }, { contextWindowTokens: null, maxOutputTokens: 64000 },
    ]);
  });
  it.each(['MANAGED', 'LEGACY'])('prefers the latest %s route snapshot to stale discovery without exposing raw fields', async mode => {
    const primary = { ...route('mapped'), metadata: { raw: {
      id: 'models/upstream-mapped', context: { context_length: '272000' },
      capabilities: { max_output_tokens: '272000' }, privateData: 'unpublished',
    } } };
    const f = fixture({}, [primary], mode);
    f.discoveries.push({ channelId: primary.channelId, upstreamModelId: primary.upstreamModelId,
      context: { context_length: 32768, max_output_tokens: 8192 } });
    const limits = { contextWindowTokens: 272000, maxOutputTokens: 272000 };
    expect(await resolveChatRouteCapacities(f.db, {}, [{ ...primary, override: null }])).toEqual([limits]);
    const descriptor = await getModelContextCapacity(f.db, 'selected-chat', true);
    expect(descriptor).toMatchObject({ ...limits, source: 'discovery' });
    expect(JSON.stringify(descriptor)).not.toMatch(/private|unpublished|upstream|raw/);
    expect(f.prisma.aiUpstreamDiscovery.findMany).not.toHaveBeenCalled();
  });
  it('uses exact upstream identities and does not carry old limits into a fresh partial sync', async () => {
    const f = fixture({ maxOutputTokens: 272000 });
    const base = { channelId: 'shared', upstreamModelId: 'new', override: null };
    f.discoveries.push({ ...base, context: { context_length: 180000, max_output_tokens: 8192 } });
    expect(await resolveChatRouteCapacities(f.db, f.model.capabilities, [
      { ...base, metadata: { raw: { id: 'new', context_length: 200000 } } },
      { ...base, metadata: { raw: { id: 'old', max_output_tokens: 2000 } } },
      { ...base, upstreamModelId: 'other', override: { maxOutputTokens: 96000 } },
    ])).toEqual([
      { contextWindowTokens: 200000, maxOutputTokens: 272000 },
      { contextWindowTokens: 180000, maxOutputTokens: 8192 },
      { contextWindowTokens: null, maxOutputTokens: 96000 },
    ]);
  });
  it('resolves aliases and automatic selection using the real catalog resolvers', async () => {
    const f = fixture({ contextWindowTokens: 256000 });
    expect(await getModelContextCapacity(f.db, 'known-alias')).toMatchObject({ canonicalModelId: 'selected-chat', contextWindowTokens: 256000 });
    expect(f.prisma.aiModelAlias.findUnique).toHaveBeenCalledOnce();
    for (const selected of [undefined, '', 'auto', 'default', 'recommended', 'unmind-agent']) {
      expect(await getModelContextCapacity(f.db, selected)).toMatchObject({ canonicalModelId: 'selected-chat', contextWindowTokens: 256000 });
    }
    expect(f.prisma.aiModel.findMany).toHaveBeenCalledTimes(6);
  });
  it('looks up exact channel/upstream pairs and excludes ineligible managed routes', async () => {
    const disabled = { ...route('disabled'), enabled: false };
    const f = fixture({}, [route('one'), disabled]);
    f.discoveries.push({ channelId: 'other-private-channel', upstreamModelId: 'upstream-one', context: 1_048_576 });
    expect(await getModelContextCapacity(f.db, 'selected-chat')).toMatchObject({ contextWindowTokens: null, source: 'unknown' });
    expect(f.prisma.aiUpstreamDiscovery.findMany).toHaveBeenCalledWith({
      where: { OR: [{ channelId: 'private-one', upstreamModelId: 'upstream-one' }] }, select: { channelId: true, upstreamModelId: true, context: true },
    });
    f.discoveries.push({ channelId: 'private-one', upstreamModelId: 'upstream-one', context: { inputTokenLimit: 1_048_576 } });
    expect(await getModelContextCapacity(f.db, 'selected-chat')).toMatchObject({ contextWindowTokens: 1_048_576, source: 'discovery' });
  });
  it('covers active legacy fallback channels that do not have a mapped route', async () => {
    const f = fixture({}, [route('one')], 'LEGACY');
    f.prisma.aiProviderChannel.findMany.mockResolvedValue([{ id: 'private-one' }, { id: 'unmapped-active' }]);
    f.discoveries.push({ channelId: 'private-one', upstreamModelId: 'upstream-one', context: 256000 });
    expect(await getModelContextCapacity(f.db, 'selected-chat')).toMatchObject({ contextWindowTokens: null, source: 'unknown' });
    expect(f.prisma.aiUpstreamDiscovery.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [
      { channelId: 'private-one', upstreamModelId: 'upstream-one' }, { channelId: 'unmapped-active', upstreamModelId: 'selected-chat' },
    ] } }));
  });
  it('does not invent a canonical identity when the compatibility catalog is absent', async () => {
    expect(await getModelContextCapacity({} as PrismaClient, 'auto')).toMatchObject({ canonicalModelId: null, contextWindowTokens: null, source: 'unknown' });
  });
  it('authenticates GET, validates its query and returns no private route or raw discovery data', async () => {
    const f = fixture({ contextWindowTokens: 1_048_576, maxOutputTokens: 32768, supportsVision: true,
      supportedReasoningEfforts: ['high', 'none'], defaultReasoningEffort: 'none' });
    const app = Fastify(); app.decorate('prisma', f.db);
    app.decorate('authenticateAccessToken', async (request, reply) => {
      if (request.headers.authorization !== 'Bearer test-only') return reply.code(401).send({ error: 'unauthorized' });
      request.user = { sub: 'test-user' } as typeof request.user;
    });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    try {
      expect((await app.inject({ method: 'GET', url: '/v1/ai/models/context?model=selected-chat' })).statusCode).toBe(401);
      expect(f.prisma.aiModel.findUnique).not.toHaveBeenCalled();
      const headers = { authorization: 'Bearer test-only' };
      expect((await app.inject({ method: 'GET', url: '/v1/ai/models/context?model=selected-chat&window=999999', headers })).statusCode).toBe(400);
      const result = await app.inject({ method: 'GET', url: '/v1/ai/models/context?model=selected-chat', headers });
      expect(result.statusCode).toBe(200); expect(result.json()).toMatchObject({ canonicalModelId: 'selected-chat', contextWindowTokens: 1_048_576, maxOutputTokens: 32768 });
      expect(result.body).not.toMatch(/private-one|upstream-one|internal-db-id/);
      expect(result.body).not.toMatch(/Reasoning|supportsVision/);
      const extended = await app.inject({ method: 'GET', url: '/v1/ai/models/context?model=selected-chat',
        headers: { ...headers, 'X-Drawer-Model-Capabilities': '1' } });
      expect(extended.json()).toMatchObject({ supportedReasoningEfforts: ['none', 'high'], defaultReasoningEffort: 'none', supportsVision: true });
      expect(extended.body).not.toMatch(/private-one|upstream-one|internal-db-id/);
    } finally { await app.close(); }
  });
});
