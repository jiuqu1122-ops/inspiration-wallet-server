import type { PrismaClient } from '@prisma/client';
import { legacyUpstreamModelForCanonical, ModelCatalogError, resolveAutomaticChatModel, resolveCatalogModel } from './model-catalog.js';
import { isDefaultAgentModelSentinel } from './service.js';
import { chatModelSettings } from './reasoning-effort.js';
import { projectModelContext, resolveRouteCapacity } from './model-capacity.js';
export { projectModelContext, readModelCapacity, type ModelContextSource, type ModelContextCapacity } from './model-capacity.js';

/** Mirrors the actual managed/legacy fallback set without contacting an upstream or spending credits. */
export async function getModelContextCapacity(prisma: PrismaClient, selectedModel?: string, includeSettings = false) {
  const resolved = isDefaultAgentModelSentinel(selectedModel) ? await resolveAutomaticChatModel(prisma)
    : await resolveCatalogModel(prisma, selectedModel ?? '', 'chat', { requireEnabled: true });
  if (!resolved) return projectModelContext(null, {}, []);
  const { model } = resolved;
  const routes = model.routingMode === 'MANAGED'
    ? resolved.enabledRoutes.filter(route => route.channelId && route.channel).map(route => ({
      channelId: route.channelId!, upstreamModelId: route.upstreamModelId, override: route.capabilitiesOverride, metadata: route.metadata,
    }))
    : (await prisma.aiProviderChannel.findMany({ where: { status: 'ACTIVE', capabilities: { has: 'LLM' } }, select: { id: true } })).map(channel => {
      const route = resolved.enabledRoutes.find(route => route.channelId === channel.id);
      return {
        channelId: channel.id,
        upstreamModelId: route?.upstreamModelId ?? legacyUpstreamModelForCanonical(model.canonicalModelKey, 'chat'),
        override: route?.capabilitiesOverride,
        metadata: route?.metadata,
      };
    });
  if (!routes.length) throw new ModelCatalogError('MODEL_ROUTE_NOT_AVAILABLE', 'No operational Chat route is available', 503);
  const capacity = await resolveRouteCapacity(prisma, model.canonicalModelKey, model.capabilities, routes);
  // Legacy clients reject unknown metadata fields. Extend only the negotiated response.
  return includeSettings
    ? { ...capacity, ...chatModelSettings(model.capabilities, routes.map(route => route.override)) }
    : capacity;
}
