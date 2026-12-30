import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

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

const configuredWindowFields = ['contextWindowTokens', 'maxContextTokens'];
const configuredOutputFields = ['maxOutputTokens'];
const windowFields = [...configuredWindowFields, 'context_window_tokens', 'max_context_tokens', 'contextWindow',
  'context_window', 'context_length', 'inputTokenLimit', 'input_token_limit'];
const outputFields = [...configuredOutputFields, 'max_output_tokens', 'max_completion_tokens', 'maxCompletionTokens',
  'outputTokenLimit', 'output_token_limit'];

/** Explicit capacity fields only. Price tiers, names and maxInputTokens are not model windows. */
export function readModelCapacity(value: unknown, discovery = false) {
  const source = object(value);
  const records = discovery
    ? [source, object(source?.context), object(source?.capabilities), object(source?.top_provider)]
    : [source];
  const fields = (keys: string[]) => records.flatMap(row => keys.map(key => integer(row?.[key], discovery)));
  return {
    contextWindowTokens: minimum([
      ...(discovery ? [integer(value, true), integer(source?.context, true)] : []),
      ...fields(discovery ? windowFields : configuredWindowFields),
    ]),
    maxOutputTokens: minimum(fields(discovery ? outputFields : configuredOutputFields)),
  };
}

type RouteCapacity = { key: string; override: unknown; discovery: unknown };
function routeEvidence(common: ReturnType<typeof readModelCapacity>, route: RouteCapacity) {
  const configured = readModelCapacity(route.override);
  const discovered = readModelCapacity(route.discovery, true);
  return { key: route.key, common, configured, discovered,
    window: minimum([common.contextWindowTokens, configured.contextWindowTokens, discovered.contextWindowTokens]),
    output: minimum([common.maxOutputTokens, configured.maxOutputTokens, discovered.maxOutputTokens]) };
}

export function projectModelContext(canonicalModelId: string | null, capabilities: unknown, routes: RouteCapacity[]): ModelContextCapacity {
  const common = readModelCapacity(capabilities);
  const sources = new Set<Exclude<ModelContextSource, 'unknown' | 'mixed'>>();
  const evidence = routes.map(route => {
    const limits = routeEvidence(common, route);
    if (common.contextWindowTokens !== undefined) sources.add('canonical-config');
    if (limits.configured.contextWindowTokens !== undefined) sources.add('route-config');
    if (limits.discovered.contextWindowTokens !== undefined) sources.add('discovery');
    return limits;
  }).sort((a, b) => a.key.localeCompare(b.key));
  const windows = evidence.map(route => route.window);
  const outputs = evidence.map(route => route.output);
  // An unknown fallback must not erase a smaller, known constraint. Never
  // advertise a large window on the strength of a partially known route set.
  const smallest = minimum(windows);
  const contextWindowTokens = windows.every(value => value !== undefined) || (smallest ?? Infinity) < 128_000
    ? smallest ?? null : null;
  const maxOutputTokens = minimum(outputs);
  const source: ModelContextSource = contextWindowTokens === null ? 'unknown' : sources.size === 1 ? [...sources][0]! : 'mixed';
  const revision = createHash('sha256').update(JSON.stringify({ version: 1, canonicalModelId, common, evidence })).digest('hex');
  return { canonicalModelId, contextWindowTokens, ...(maxOutputTokens !== undefined && { maxOutputTokens }), source, revision };
}

type CapacityRoute = { channelId: string; upstreamModelId: string; override: unknown; metadata?: unknown };

async function routesWithDiscovery(prisma: PrismaClient, routes: CapacityRoute[]): Promise<RouteCapacity[]> {
  // Sync refreshes metadata.raw on mapped routes. The standalone discovery row
  // may still describe an earlier sync, so never combine those two snapshots.
  const pending: Array<{ channelId: string; upstreamModelId: string }> = [];
  const resolved = routes.map(({ channelId, upstreamModelId, override, metadata }) => {
    const raw = object(object(metadata)?.raw);
    const id = raw?.id ?? raw?.name ?? raw?.model ?? raw?.model_id;
    const current = typeof id === 'string' && id.trim().replace(/^models\//, '') !== upstreamModelId ? undefined : raw;
    if (!current) pending.push({ channelId, upstreamModelId });
    return { key: JSON.stringify([channelId, upstreamModelId]), override, discovery: current };
  });
  if (!pending.length) return resolved;
  const discoveries = await prisma.aiUpstreamDiscovery?.findMany({
    where: { OR: pending },
    select: { channelId: true, upstreamModelId: true, context: true },
  }) ?? [];
  const contexts = new Map(discoveries.map(row => [JSON.stringify([row.channelId, row.upstreamModelId]), row.context]));
  return resolved.map(route => ({ ...route, discovery: route.discovery ?? contexts.get(route.key) }));
}

/** The desktop must admit history before it knows which route will serve the turn. */
export async function resolveRouteCapacity(prisma: PrismaClient, canonicalModelKey: string,
  capabilities: unknown, routes: CapacityRoute[]) {
  return projectModelContext(canonicalModelKey, capabilities, await routesWithDiscovery(prisma, routes));
}

/** Preserve attempt order. A smaller fallback route must never constrain the primary request. */
export async function resolveChatRouteCapacities(prisma: PrismaClient, capabilities: unknown, routes: CapacityRoute[])
  : Promise<Array<Pick<ModelContextCapacity, 'contextWindowTokens' | 'maxOutputTokens'>>> {
  const common = readModelCapacity(capabilities);
  return (await routesWithDiscovery(prisma, routes)).map(route => {
    const { window, output } = routeEvidence(common, route);
    return { contextWindowTokens: window ?? null, ...(output !== undefined && { maxOutputTokens: output }) };
  });
}
