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

type CapacityRoute = { channelId: string; upstreamModelId: string; override: unknown };

/** Share the exact same constraints between the desktop descriptor and dispatch. */
export async function resolveRouteCapacity(prisma: PrismaClient, canonicalModelKey: string,
  capabilities: unknown, routes: CapacityRoute[]) {
  const discoveries = await prisma.aiUpstreamDiscovery?.findMany({
    where: { OR: routes.map(({ channelId, upstreamModelId }) => ({ channelId, upstreamModelId })) },
    select: { channelId: true, upstreamModelId: true, context: true },
  }) ?? [];
  const key = (channel: string, upstream: string) => JSON.stringify([channel, upstream]);
  const contexts = new Map(discoveries.map(row => [key(row.channelId, row.upstreamModelId), row.context]));
  return projectModelContext(canonicalModelKey, capabilities, routes.map(route => ({
    key: key(route.channelId, route.upstreamModelId), override: route.override, discovery: contexts.get(key(route.channelId, route.upstreamModelId)),
  })));
}

// This is a ceiling, not a target. Keep in sync with the desktop context reserve.
// Do not introduce a token parameter on legacy routes with no capacity metadata.
export function chatOutputLimit(capacity: Pick<ModelContextCapacity, 'contextWindowTokens' | 'maxOutputTokens'>) {
  if (capacity.contextWindowTokens == null && capacity.maxOutputTokens == null) return undefined;
  const window = capacity.contextWindowTokens ?? 128_000;
  if (window < 2) return undefined;
  return Math.min(32_768, capacity.maxOutputTokens ?? Infinity, window - 1, Math.max(4096, Math.floor(window / 4)));
}
