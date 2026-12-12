import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { legacyUpstreamModelForCanonical, ModelCatalogError, resolveAutomaticChatModel, resolveCatalogModel } from './model-catalog.js';
import { isDefaultAgentModelSentinel } from './service.js';
import { chatModelSettings } from './reasoning-effort.js';

export type ModelContextSource = 'canonical-config' | 'route-config' | 'discovery' | 'mixed' | 'unknown';
export type ModelContextCapacity = {
  canonicalModelId: string | null;
  contextWindowTokens: number | null;
  maxOutputTokens?: number;
  source: ModelContextSource;
  revision: string;
};
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const integer = (value: unknown, numericStrings: boolean) => {
  const parsed = numericStrings && typeof value === 'string' && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 1_000_000_000 ? parsed : undefined;
};
const minimum = (values: Array<number | undefined>) => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? Math.min(...known) : undefined;
};

/** Explicit capacity fields only. Price tiers, names and maxInputTokens are not model windows. */
export function readModelCapacity(value: unknown, discovery = false) {
  const source = object(value);
  const scalar = discovery ? integer(value, true) : undefined;
  const windowKeys = discovery
    ? ['contextWindowTokens', 'maxContextTokens', 'context_window_tokens', 'max_context_tokens', 'contextWindow', 'context_window', 'context_length', 'inputTokenLimit', 'input_token_limit']
    : ['contextWindowTokens', 'maxContextTokens'];
  const outputKeys = discovery ? ['maxOutputTokens', 'max_output_tokens', 'outputTokenLimit', 'output_token_limit'] : ['maxOutputTokens'];
  return {
    contextWindowTokens: minimum([scalar, ...windowKeys.map(key => integer(source?.[key], discovery))]),
    maxOutputTokens: minimum(outputKeys.map(key => integer(source?.[key], discovery))),
  };
}

type RouteCapacity = { key: string; override: unknown; discovery: unknown };
export function projectModelContext(canonicalModelId: string | null, capabilities: unknown, routes: RouteCapacity[]): ModelContextCapacity {
  const common = readModelCapacity(capabilities);
  const sources = new Set<Exclude<ModelContextSource, 'unknown' | 'mixed'>>();
  const evidence = routes.map(route => {
    const configured = readModelCapacity(route.override), discovered = readModelCapacity(route.discovery, true);
    if (common.contextWindowTokens !== undefined) sources.add('canonical-config');
    if (configured.contextWindowTokens !== undefined) sources.add('route-config');
    if (discovered.contextWindowTokens !== undefined) sources.add('discovery');
    return { key: route.key, common, configured, discovered,
      window: minimum([common.contextWindowTokens, configured.contextWindowTokens, discovered.contextWindowTokens]),
      output: minimum([common.maxOutputTokens, configured.maxOutputTokens, discovered.maxOutputTokens]) };
  }).sort((a, b) => a.key.localeCompare(b.key));
  const windows = evidence.map(route => route.window);
  const outputs = evidence.map(route => route.output);
  const contextWindowTokens = windows.length && windows.every(value => value !== undefined) ? Math.min(...windows) : null;
  const maxOutputTokens = outputs.length && outputs.every(value => value !== undefined) ? Math.min(...outputs) : undefined;
  const source: ModelContextSource = contextWindowTokens === null ? 'unknown' : sources.size === 1 ? [...sources][0]! : 'mixed';
  const revision = createHash('sha256').update(JSON.stringify({ version: 1, canonicalModelId, common, evidence })).digest('hex');
  return { canonicalModelId, contextWindowTokens, ...(maxOutputTokens !== undefined && { maxOutputTokens }), source, revision };
}

/** Mirrors the actual managed/legacy fallback set without contacting an upstream or spending credits. */
export async function getModelContextCapacity(prisma: PrismaClient, selectedModel?: string, includeSettings = false) {
  const resolved = isDefaultAgentModelSentinel(selectedModel) ? await resolveAutomaticChatModel(prisma)
    : await resolveCatalogModel(prisma, selectedModel ?? '', 'chat', { requireEnabled: true });
  if (!resolved) return projectModelContext(null, {}, []);
  const { model } = resolved;
  const routes = model.routingMode === 'MANAGED'
    ? resolved.enabledRoutes.filter(route => route.channelId && route.channel).map(route => ({
      channelId: route.channelId!, upstreamModelId: route.upstreamModelId, override: route.capabilitiesOverride,
    }))
    : (await prisma.aiProviderChannel.findMany({ where: { status: 'ACTIVE', capabilities: { has: 'LLM' } }, select: { id: true } })).map(channel => {
      const route = resolved.enabledRoutes.find(route => route.channelId === channel.id);
      return { channelId: channel.id, upstreamModelId: route?.upstreamModelId ?? legacyUpstreamModelForCanonical(model.canonicalModelKey, 'chat'), override: route?.capabilitiesOverride };
    });
  if (!routes.length) throw new ModelCatalogError('MODEL_ROUTE_NOT_AVAILABLE', 'No operational Chat route is available', 503);
  const discoveries = await prisma.aiUpstreamDiscovery.findMany({
    where: { OR: routes.map(({ channelId, upstreamModelId }) => ({ channelId, upstreamModelId })) },
    select: { channelId: true, upstreamModelId: true, context: true },
  });
  const key = (channel: string, upstream: string) => JSON.stringify([channel, upstream]);
  const contexts = new Map(discoveries.map(row => [key(row.channelId, row.upstreamModelId), row.context]));
  const capacity = projectModelContext(model.canonicalModelKey, model.capabilities, routes.map(route => ({
    key: key(route.channelId, route.upstreamModelId), override: route.override, discovery: contexts.get(key(route.channelId, route.upstreamModelId)),
  })));
  // Legacy clients reject unknown metadata fields. Extend only the negotiated response.
  return includeSettings
    ? { ...capacity, ...chatModelSettings(model.capabilities, routes.map(route => route.override)) }
    : capacity;
}
