import { randomUUID } from 'node:crypto';
import { AdminOperationType, Prisma, type PrismaClient } from '@prisma/client';
import {
  canonicalDisplayName,
  catalogAliasKey,
  defaultModelCapabilities,
  isGptImage2CatalogIdentity,
  normalizeModelCapabilities,
  safeCanonicalModelKey,
  withGptImage2DimensionCapabilities,
  type AiModality,
} from './model-catalog.js';
import {
  roundSuggestedPoints,
  setPendingPrice,
  publishPendingPrice,
  toInputJson,
  validatePricingProfile,
  type CatalogPricingProfile,
} from './pricing-center.js';
import { validateGenericAsyncVideoConfig } from './video-adapters/generic-async-video.js';
import { validateMikotoVideoConfig } from './video-adapters/mikoto-video.js';
import { imageAdapterConfig } from './image-adapters/types.js';
import {
  imageRouteExecutionMode,
  normalizeImageTaskExecutionConfig,
} from './image-execution.js';
import { assertVideoCapabilitiesSubset } from './video-capabilities.js';
import { effectiveDiscoveryModality } from './discovery-modality.js';

export type AdminMutationContext = {
  actor: string;
  requestId: string;
};

export class AiModelAdminError extends Error {
  constructor(
    public readonly code: 'CONFLICT' | 'INVALID_REQUEST' | 'NOT_FOUND',
    message: string,
    public readonly statusCode: 400 | 404 | 409,
  ) {
    super(message);
    this.name = 'AiModelAdminError';
  }
}

const routeAliasSources = new Set(['ADMIN_MAPPING', 'ROUTE_MAPPING']);

const operationKey = (context: AdminMutationContext, type: AdminOperationType) => (
  `ai-model:${type.toLowerCase()}:${context.requestId}:${randomUUID()}`
);

export async function recordAdminOperation(
  transaction: Prisma.TransactionClient,
  type: AdminOperationType,
  context: AdminMutationContext,
  result: Prisma.InputJsonValue,
) {
  await transaction.adminOperation.create({
    data: {
      idempotencyKey: operationKey(context, type),
      type,
      description: `${context.actor} · AI Model Center`,
      result,
    },
  });
}

const asIso = (value: Date | string) => (
  value instanceof Date ? value.toISOString() : new Date(value).toISOString()
);

const jsonObject = (value: unknown): Record<string, Prisma.JsonValue> => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, Prisma.JsonValue>
    : {}
);

async function bestEnabledRouteId(
  transaction: Prisma.TransactionClient,
  canonicalModelId: string,
  excludedRouteId?: string,
) {
  const replacement = await transaction.aiModelRoute.findFirst({
    where: {
      canonicalModelId,
      enabled: true,
      ...(excludedRouteId ? { id: { not: excludedRouteId } } : {}),
    },
    orderBy: [{ priority: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  return replacement?.id ?? null;
}

async function repairDefaultRoute(
  transaction: Prisma.TransactionClient,
  canonicalModelId: string,
  movedOrDisabledRouteId: string,
  context: AdminMutationContext,
) {
  const model = await transaction.aiModel.findUnique({
    where: { id: canonicalModelId },
    select: { id: true, canonicalModelKey: true, defaultRouteId: true },
  });
  if (!model || model.defaultRouteId !== movedOrDisabledRouteId) return null;
  const replacementId = await bestEnabledRouteId(transaction, canonicalModelId, movedOrDisabledRouteId);
  await transaction.aiModel.update({
    where: { id: canonicalModelId },
    data: replacementId
      ? { defaultRoute: { connect: { id: replacementId } } }
      : { defaultRoute: { disconnect: true } },
  });
  await recordAdminOperation(transaction, AdminOperationType.DEFAULT_ROUTE_CHANGED, context, {
    schemaVersion: 1,
    modelId: model.id,
    modelKey: model.canonicalModelKey,
    before: movedOrDisabledRouteId,
    after: replacementId,
  });
  return replacementId;
}

export async function listAdminAiModels(
  prisma: PrismaClient,
  filters: { modality?: AiModality | undefined; status?: string | undefined },
) {
  const models = await prisma.aiModel.findMany({
    where: {
      ...(filters.modality ? { modality: filters.modality } : {}),
      status: filters.status ?? { not: 'ARCHIVED' },
    },
    include: {
      routes: { include: { channel: { select: { id: true, name: true, kind: true, status: true } } }, orderBy: [{ priority: 'asc' }, { id: 'asc' }] },
      pricing: { include: { currentVersion: true } },
    },
    orderBy: [{ modality: 'asc' }, { sortOrder: 'asc' }, { canonicalModelKey: 'asc' }],
  });
  return {
    items: models.map(model => {
      const costs = model.routes.filter(route => route.costProfile).map(route => route.costProfile);
      return {
        id: model.id,
        canonicalModelKey: model.canonicalModelKey,
        displayName: model.displayName,
        modality: model.modality,
        enabled: model.enabled,
        visible: model.visible,
        sortOrder: model.sortOrder,
        billingType: model.billingType,
        routingMode: model.routingMode,
        capabilities: model.capabilities,
        status: model.status,
        updatedAt: model.updatedAt,
        defaultRouteId: model.defaultRouteId,
        currentRoute: model.routes.find(route => route.id === model.defaultRouteId) ?? model.routes.find(route => route.enabled) ?? null,
        routes: model.routes,
        currentPrice: model.pricing?.currentVersion?.pricing ?? null,
        pendingPrice: model.pricing?.pendingPrice ?? null,
        suggestedPrice: model.pricing?.suggestedPrice ?? null,
        pricingMode: model.pricing?.pricingMode ?? 'MANUAL',
        markupMultiplier: model.pricing?.markupMultiplier.toString() ?? '1.320000',
        priceVersion: model.pricing?.currentVersion?.version ?? null,
        upstreamCosts: costs,
        lastSync: model.routes.reduce<Date | null>((latest, route) => (
          route.lastSyncedAt && (!latest || route.lastSyncedAt > latest) ? route.lastSyncedAt : latest
        ), null),
      };
    }),
  };
}

export async function getAdminAiModel(prisma: PrismaClient, canonicalModelKey: string) {
  return prisma.aiModel.findUnique({
    where: { canonicalModelKey },
    include: {
      aliases: { orderBy: { createdAt: 'asc' } },
      routes: {
        include: { channel: { select: { id: true, name: true, kind: true, status: true } }, costHistory: { orderBy: { observedAt: 'desc' }, take: 20 } },
        orderBy: [{ priority: 'asc' }, { id: 'asc' }],
      },
      pricing: { include: { currentVersion: true } },
      priceVersions: { orderBy: { version: 'desc' }, take: 50 },
      _count: { select: { routes: true, priceVersions: true, requests: true, billingSettlements: true, usageBindings: true } },
    },
  });
}

// A model with billing history must keep its identity. Keep routes and aliases
// attached so provider sync cannot rediscover it as a new model.
export async function setAdminAiModelArchive(
  prisma: PrismaClient,
  canonicalModelKey: string,
  action: 'archive' | 'restore',
  expectedUpdatedAt: string,
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const model = await transaction.aiModel.findUnique({
      where: { canonicalModelKey },
      select: {
        id: true, status: true, enabled: true, visible: true, updatedAt: true,
        _count: { select: { usageBindings: true, priceVersions: true } },
      },
    });
    if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    if (asIso(model.updatedAt) !== asIso(expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    const archive = action === 'archive';
    if (archive && model.status === 'ARCHIVED') {
      throw new AiModelAdminError('CONFLICT', 'Model is already archived', 409);
    }
    if (!archive && model.status !== 'ARCHIVED') {
      throw new AiModelAdminError('CONFLICT', 'Model is not archived', 409);
    }
    if (archive && model._count.usageBindings > 0) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Move internal usage bindings before archiving this model', 400);
    }
    // Restoring a row never publishes it or turns on paid calls.
    const status = archive ? 'ARCHIVED' : model._count.priceVersions > 0 ? 'RETIRED' : 'DRAFT';
    const after = { status, enabled: false, visible: false };
    const updated = await transaction.aiModel.updateMany({
      where: { id: model.id, updatedAt: model.updatedAt, status: model.status },
      data: after,
    });
    if (updated.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    await recordAdminOperation(transaction, AdminOperationType.MODEL_VISIBILITY_CHANGED, context, {
      schemaVersion: 1, action, modelId: model.id, modelKey: canonicalModelKey,
      before: { status: model.status, enabled: model.enabled, visible: model.visible },
      after,
    });
    return { modelKey: canonicalModelKey, ...after };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function deleteAdminAiModel(
  prisma: PrismaClient,
  canonicalModelKey: string,
  expectedUpdatedAt: string | undefined,
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  return prisma.$transaction(async (transaction) => {
    const model = await transaction.aiModel.findUnique({
      where: { canonicalModelKey },
      include: {
        _count: { select: { routes: true, priceVersions: true, requests: true, billingSettlements: true, usageBindings: true } },
      },
    });
    if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    if (expectedUpdatedAt && asIso(model.updatedAt) !== asIso(expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    if (model.status !== 'DRAFT' || model.enabled || model.visible) {
      throw new AiModelAdminError(
        'INVALID_REQUEST',
        'Only a hidden, disabled draft model can be deleted',
        400,
      );
    }
    if (model._count.routes > 0) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Remove all upstream route mappings before deleting this model', 400);
    }
    if (model._count.priceVersions > 0) {
      throw new AiModelAdminError('INVALID_REQUEST', 'A model with published price history cannot be deleted', 400);
    }
    if (model._count.requests > 0 || model._count.billingSettlements > 0) {
      throw new AiModelAdminError('INVALID_REQUEST', 'A model with request or billing history cannot be deleted', 400);
    }
    if (model._count.usageBindings > 0) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Move internal usage bindings before deleting this model', 400);
    }
    const deleted = await transaction.aiModel.deleteMany({
      where: { id: model.id, updatedAt: model.updatedAt },
    });
    if (deleted.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    await recordAdminOperation(transaction, AdminOperationType.MODEL_DELETED, context, {
      schemaVersion: 1,
      modelId: model.id,
      modelKey: model.canonicalModelKey,
      displayName: model.displayName,
      modality: model.modality,
    });
    return { deleted: true, modelKey: model.canonicalModelKey };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function updateAdminAiModel(
  prisma: PrismaClient,
  canonicalModelKey: string,
  input: {
    displayName?: string | undefined;
    enabled?: boolean | undefined;
    visible?: boolean | undefined;
    sortOrder?: number | undefined;
    status?: string | undefined;
    routingMode?: 'LEGACY' | 'MANAGED' | undefined;
    capabilities?: Prisma.InputJsonValue | undefined;
    defaultRouteId?: string | null | undefined;
    expectedUpdatedAt?: string | undefined;
  },
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  return prisma.$transaction(async (transaction) => {
    const current = await transaction.aiModel.findUnique({ where: { canonicalModelKey } });
    if (!current) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    if (current.status === 'ARCHIVED') {
      throw new AiModelAdminError('CONFLICT', 'Restore the archived model before editing it', 409);
    }
    if (input.expectedUpdatedAt && asIso(current.updatedAt) !== asIso(input.expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    if (input.defaultRouteId) {
      const route = await transaction.aiModelRoute.findFirst({
        where: { id: input.defaultRouteId, canonicalModelId: current.id, enabled: true },
      });
      if (!route) throw new AiModelAdminError(
        'INVALID_REQUEST',
        'Default route must be an enabled route owned by the canonical model',
        400,
      );
    }
    const data: Prisma.AiModelUncheckedUpdateManyInput = {};
    if (input.displayName !== undefined) data.displayName = input.displayName;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.visible !== undefined) data.visible = input.visible;
    if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;
    if (input.status !== undefined) data.status = input.status;
    if (input.routingMode !== undefined) data.routingMode = input.routingMode;
    const nextDisplayName = input.displayName ?? current.displayName;
    if (input.capabilities !== undefined
      || (current.modality === 'image'
        && isGptImage2CatalogIdentity(current.canonicalModelKey, nextDisplayName))) {
      data.capabilities = normalizeModelCapabilities((current.modality === 'image'
        ? withGptImage2DimensionCapabilities(
          input.capabilities ?? current.capabilities,
          current.canonicalModelKey,
          nextDisplayName,
        )
        : input.capabilities) as Prisma.InputJsonValue);
    }
    if (input.defaultRouteId !== undefined) data.defaultRouteId = input.defaultRouteId;
    const updated = await transaction.aiModel.updateMany({
      where: { id: current.id, updatedAt: current.updatedAt },
      data,
    });
    if (updated.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Model configuration was modified by another administrator', 409);
    }
    if (input.visible !== undefined && input.visible !== current.visible) {
      await recordAdminOperation(transaction, AdminOperationType.MODEL_VISIBILITY_CHANGED, context, {
        schemaVersion: 1,
        modelId: current.id,
        modelKey: current.canonicalModelKey,
        before: current.visible,
        after: input.visible,
      });
    }
    if (input.enabled !== undefined && input.enabled !== current.enabled) {
      await recordAdminOperation(transaction, AdminOperationType.MODEL_ENABLED_CHANGED, context, {
        schemaVersion: 1,
        modelId: current.id,
        modelKey: current.canonicalModelKey,
        before: current.enabled,
        after: input.enabled,
      });
    }
    if (input.defaultRouteId !== undefined && input.defaultRouteId !== current.defaultRouteId) {
      await recordAdminOperation(transaction, AdminOperationType.DEFAULT_ROUTE_CHANGED, context, {
        schemaVersion: 1,
        modelId: current.id,
        modelKey: current.canonicalModelKey,
        before: current.defaultRouteId,
        after: input.defaultRouteId,
      });
    }
    return transaction.aiModel.findUniqueOrThrow({ where: { id: current.id } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function updateAdminAiRoute(
  prisma: PrismaClient,
  routeId: string,
  input: {
    enabled?: boolean | undefined;
    priority?: number | undefined;
    healthStatus?: string | undefined;
    upstreamAvailable?: boolean | undefined;
    costProfile?: Prisma.InputJsonValue | null | undefined;
    capabilitiesOverride?: Prisma.InputJsonValue | null | undefined;
    adapterKey?: string | null | undefined;
    adapterConfig?: Prisma.InputJsonValue | null | undefined;
    executionMode?: 'INHERIT' | 'DIRECT' | 'TASK' | undefined;
    executionConfig?: Prisma.InputJsonValue | null | undefined;
    expectedUpdatedAt?: string | undefined;
  },
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  return prisma.$transaction(async (transaction) => {
    const current = await transaction.aiModelRoute.findUnique({
      where: { id: routeId },
      include: { canonicalModel: { select: { modality: true, capabilities: true } } },
    });
    if (!current) throw new AiModelAdminError('NOT_FOUND', 'Model route was not found', 404);
    if (input.expectedUpdatedAt && asIso(current.updatedAt) !== asIso(input.expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Route configuration was modified by another administrator', 409);
    }
    if (input.enabled === true && !current.canonicalModelId) {
      throw new AiModelAdminError('INVALID_REQUEST', 'An unmapped route cannot be enabled', 400);
    }
    if ((input.adapterKey !== undefined && input.adapterKey !== null
      || input.adapterConfig !== undefined && input.adapterConfig !== null)
      && current.canonicalModel?.modality === 'chat') {
      throw new AiModelAdminError('INVALID_REQUEST', 'Media adapters may only be configured on image or video model routes', 400);
    }
    const executionChanged = input.executionMode !== undefined
      || input.executionConfig !== undefined;
    if (executionChanged && current.canonicalModel?.modality !== 'image') {
      throw new AiModelAdminError(
        'INVALID_REQUEST',
        'Image execution settings may only be configured on image model routes',
        400,
      );
    }
    const nextExecutionMode = imageRouteExecutionMode(
      input.executionMode ?? current.executionMode,
    );
    const nextExecutionConfig = input.executionConfig !== undefined
      ? input.executionConfig
      : current.executionConfig;
    let normalizedExecutionConfig: Prisma.InputJsonValue | null | undefined;
    if (executionChanged && nextExecutionMode === 'TASK') {
      try {
        normalizedExecutionConfig = toInputJson(
          normalizeImageTaskExecutionConfig(nextExecutionConfig),
        );
      } catch (error) {
        throw new AiModelAdminError(
          'INVALID_REQUEST',
          error instanceof Error ? error.message : 'Image task execution configuration is invalid',
          400,
        );
      }
    } else if (executionChanged && nextExecutionConfig !== null) {
      throw new AiModelAdminError(
        'INVALID_REQUEST',
        'executionConfig must be null unless executionMode is TASK',
        400,
      );
    }
    const effectiveAdapterKey = input.adapterKey === undefined ? current.adapterKey : input.adapterKey;
    if (effectiveAdapterKey === 'GENERIC_OPENAI_IMAGE' || effectiveAdapterKey === 'SEEDREAM_IMAGES_API') {
      const effectiveConfig = imageAdapterConfig(input.adapterConfig === undefined ? current.adapterConfig : input.adapterConfig);
      const execution = nextExecutionConfig && typeof nextExecutionConfig === 'object' && !Array.isArray(nextExecutionConfig)
        ? nextExecutionConfig as Record<string, unknown> : {};
      if (effectiveConfig.referenceSerializer === 'multipart_image_array' && (nextExecutionMode !== 'TASK' || execution.profile !== 'GENERIC_TASK')) {
        throw new AiModelAdminError('INVALID_REQUEST', 'Multipart image-array routes require Generic TASK execution', 400);
      }
      if (effectiveConfig.enableTaskOperations && (nextExecutionMode !== 'TASK' || execution.profile !== 'GENERIC_TASK')) {
        throw new AiModelAdminError('INVALID_REQUEST', 'Task operations require Generic TASK execution', 400);
      }
    }
    const costChanged = input.costProfile !== undefined
      && JSON.stringify(current.costProfile) !== JSON.stringify(input.costProfile);
    const data: Prisma.AiModelRouteUpdateManyMutationInput = {};
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.priority !== undefined) data.priority = input.priority;
    if (input.healthStatus !== undefined) data.healthStatus = input.healthStatus;
    if (input.upstreamAvailable !== undefined) data.upstreamAvailable = input.upstreamAvailable;
    if (input.capabilitiesOverride !== undefined) {
      if (input.capabilitiesOverride !== null
        && current.canonicalModel?.modality === 'video') {
        assertVideoCapabilitiesSubset(current.canonicalModel.capabilities, input.capabilitiesOverride);
      }
      data.capabilitiesOverride = input.capabilitiesOverride === null
        ? Prisma.JsonNull
        : normalizeModelCapabilities(input.capabilitiesOverride);
      data.metadata = {
        ...jsonObject(current.metadata),
        capabilitiesOverrideSource: input.capabilitiesOverride === null ? 'INHERIT' : 'MANUAL',
      };
    }
    if (input.adapterKey !== undefined) data.adapterKey = input.adapterKey;
    if (input.adapterKey === 'MIKOTO_VIDEO' && current.adapterKey !== 'MIKOTO_VIDEO'
      && input.adapterConfig === undefined) {
      data.adapterConfig = toInputJson(validateMikotoVideoConfig({}));
    } else if (input.adapterConfig !== undefined) {
      const nextAdapterKey = input.adapterKey === undefined ? current.adapterKey : input.adapterKey;
      data.adapterConfig = input.adapterConfig === null
        ? Prisma.DbNull
        : nextAdapterKey === 'MIKOTO_VIDEO'
          ? toInputJson(validateMikotoVideoConfig(input.adapterConfig))
          : nextAdapterKey === 'GENERIC_ASYNC_VIDEO' || nextAdapterKey === 'AI_MEDIA_VIDEOS_API'
            ? toInputJson(validateGenericAsyncVideoConfig(input.adapterConfig))
            : nextAdapterKey === 'GENERIC_OPENAI_IMAGE' || nextAdapterKey === 'SEEDREAM_IMAGES_API'
              ? toInputJson(imageAdapterConfig(input.adapterConfig))
              : input.adapterConfig;
    }
    if (input.executionMode !== undefined) data.executionMode = input.executionMode;
    if (input.executionConfig !== undefined) {
      data.executionConfig = normalizedExecutionConfig === null
        ? Prisma.DbNull
        : normalizedExecutionConfig!;
    }
    if (input.costProfile !== undefined) {
      data.costProfile = input.costProfile === null ? Prisma.JsonNull : input.costProfile;
      data.costUpdatedAt = new Date();
      data.pricingSyncStatus = input.costProfile === null ? 'WARNING_COST_UNAVAILABLE' : 'MANUAL';
    }
    const updated = await transaction.aiModelRoute.updateMany({
      where: { id: routeId, updatedAt: current.updatedAt },
      data,
    });
    if (updated.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Route configuration was modified by another administrator', 409);
    }
    if (input.enabled === true && current.canonicalModelId) {
      await transaction.aiModel.update({
        where: { id: current.canonicalModelId },
        data: { routingMode: 'MANAGED' },
      });
    }
    if (input.enabled === false && current.enabled && current.canonicalModelId) {
      await recordAdminOperation(transaction, AdminOperationType.ROUTE_DISABLED, context, {
        schemaVersion: 1,
        routeId,
        modelId: current.canonicalModelId,
        before: true,
        after: false,
      });
      await repairDefaultRoute(transaction, current.canonicalModelId, routeId, context);
    }
    if (costChanged && input.costProfile) {
      await transaction.aiRouteCostHistory.create({
        data: { routeId, costProfile: input.costProfile, pricingSyncStatus: 'MANUAL' },
      });
      if (current.canonicalModelId) {
        await refreshSuggestedPriceForModel(transaction as unknown as PrismaClient, current.canonicalModelId);
      }
    }
    return transaction.aiModelRoute.findUniqueOrThrow({ where: { id: routeId } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function listUnmappedModels(prisma: PrismaClient) {
  const discoveries = await prisma.aiUpstreamDiscovery.findMany({
    where: { status: 'UNMAPPED' },
    include: { channel: { select: { id: true, name: true, kind: true, status: true } } },
    orderBy: [{ lastSyncedAt: 'desc' }, { provider: 'asc' }, { upstreamModelId: 'asc' }],
  });
  return discoveries.map(discovery => ({
    ...discovery,
    effectiveModality: effectiveDiscoveryModality(discovery),
  }));
}

export async function updateDiscoveryModalityOverride(
  prisma: PrismaClient,
  discoveryId: string,
  modalityOverride: AiModality | null,
) {
  const discovery = await prisma.aiUpstreamDiscovery.findUnique({ where: { id: discoveryId } });
  if (!discovery) throw new AiModelAdminError('NOT_FOUND', 'Upstream discovery was not found', 404);
  if (discovery.status !== 'UNMAPPED') {
    throw new AiModelAdminError('CONFLICT', 'Upstream discovery is no longer awaiting review', 409);
  }
  const updated = await prisma.aiUpstreamDiscovery.update({
    where: { id: discoveryId },
    data: { modalityOverride },
    include: { channel: { select: { id: true, name: true, kind: true, status: true } } },
  });
  return {
    ...updated,
    effectiveModality: effectiveDiscoveryModality(updated),
  };
}

async function updateRouteGeneratedAlias(
  transaction: Prisma.TransactionClient,
  route: { id: string; upstreamModelId: string },
  sourceModel: { id: string; modality: string },
  targetModel: { id: string; modality: string } | null,
) {
  const aliasKey = catalogAliasKey(route.upstreamModelId);
  if (!aliasKey) return;
  const alias = await transaction.aiModelAlias.findUnique({
    where: { modality_aliasKey: { modality: sourceModel.modality, aliasKey } },
  });
  if (alias && routeAliasSources.has(alias.source)) {
    if (alias.canonicalModelId !== sourceModel.id) {
      throw new AiModelAdminError('CONFLICT', 'The route alias belongs to a different model', 409);
    }
    if (targetModel) {
      await transaction.aiModelAlias.update({
        where: { id: alias.id },
        data: {
          canonicalModelId: targetModel.id,
          modality: targetModel.modality,
          alias: route.upstreamModelId,
          aliasKey,
          source: 'ROUTE_MAPPING',
          confirmed: true,
        },
      });
    } else {
      await transaction.aiModelAlias.delete({ where: { id: alias.id } });
    }
    return;
  }
  if (alias && targetModel && alias.canonicalModelId !== targetModel.id) {
    throw new AiModelAdminError(
      'CONFLICT',
      'A manually managed alias conflicts with this route mapping',
      409,
    );
  }
  // Manual aliases are intentionally retained when a route is unmapped.
  if (alias || !targetModel) return;
  await transaction.aiModelAlias.create({
    data: {
      canonicalModelId: targetModel.id,
      modality: targetModel.modality,
      alias: route.upstreamModelId,
      aliasKey,
      source: 'ROUTE_MAPPING',
      confirmed: true,
    },
  });
}

export async function remapAdminAiRoute(
  prisma: PrismaClient,
  routeId: string,
  input: {
    canonicalModelKey: string;
    currentCanonicalModelId: string;
    expectedUpdatedAt: string;
  },
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const [route, targetModel] = await Promise.all([
      transaction.aiModelRoute.findUnique({
        where: { id: routeId },
        include: { canonicalModel: true },
      }),
      transaction.aiModel.findUnique({ where: { canonicalModelKey: input.canonicalModelKey } }),
    ]);
    if (!route?.canonicalModel) throw new AiModelAdminError('NOT_FOUND', 'Mapped route was not found', 404);
    if (!targetModel) throw new AiModelAdminError('NOT_FOUND', 'Target canonical model was not found', 404);
    if (route.canonicalModelId !== input.currentCanonicalModelId
      || asIso(route.updatedAt) !== asIso(input.expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Route mapping was modified by another administrator', 409);
    }
    if (route.canonicalModel.modality !== targetModel.modality) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Route modality does not match the target canonical model', 400);
    }
    if (route.canonicalModelId === targetModel.id) {
      return { route, previousModelId: route.canonicalModelId, replacementDefaultRouteId: null };
    }
    await updateRouteGeneratedAlias(transaction, route, route.canonicalModel, targetModel);
    const moved = await transaction.aiModelRoute.updateMany({
      where: {
        id: route.id,
        canonicalModelId: route.canonicalModelId,
        updatedAt: route.updatedAt,
      },
      data: { canonicalModelId: targetModel.id },
    });
    if (moved.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Route mapping was modified by another administrator', 409);
    }
    const replacementDefaultRouteId = await repairDefaultRoute(
      transaction,
      route.canonicalModelId,
      route.id,
      context,
    );
    if (route.channelId) {
      await transaction.aiUpstreamDiscovery.updateMany({
        where: { channelId: route.channelId, upstreamModelId: route.upstreamModelId },
        data: { status: 'MAPPED', suggestedModelId: targetModel.id },
      });
    }
    await recordAdminOperation(transaction, AdminOperationType.ROUTE_REMAPPED, context, {
      schemaVersion: 1,
      routeId: route.id,
      upstreamModelId: route.upstreamModelId,
      provider: route.provider,
      before: { canonicalModelId: route.canonicalModelId, canonicalModelKey: route.canonicalModel.canonicalModelKey },
      after: { canonicalModelId: targetModel.id, canonicalModelKey: targetModel.canonicalModelKey },
      preserved: { priority: route.priority, enabled: route.enabled, costProfile: route.costProfile },
    });
    await refreshSuggestedPriceForModel(transaction as unknown as PrismaClient, route.canonicalModelId);
    await refreshSuggestedPriceForModel(transaction as unknown as PrismaClient, targetModel.id);
    return {
      route: await transaction.aiModelRoute.findUniqueOrThrow({ where: { id: route.id } }),
      previousModelId: route.canonicalModelId,
      replacementDefaultRouteId,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function unmapAdminAiRoute(
  prisma: PrismaClient,
  routeId: string,
  input: { currentCanonicalModelId: string; expectedUpdatedAt: string },
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const route = await transaction.aiModelRoute.findUnique({
      where: { id: routeId },
      include: { canonicalModel: true, channel: true },
    });
    if (!route?.canonicalModel) throw new AiModelAdminError('NOT_FOUND', 'Mapped route was not found', 404);
    if (route.canonicalModelId !== input.currentCanonicalModelId
      || asIso(route.updatedAt) !== asIso(input.expectedUpdatedAt)) {
      throw new AiModelAdminError('CONFLICT', 'Route mapping was modified by another administrator', 409);
    }
    await updateRouteGeneratedAlias(transaction, route, route.canonicalModel, null);
    const unmapped = await transaction.aiModelRoute.updateMany({
      where: {
        id: route.id,
        canonicalModelId: route.canonicalModelId,
        updatedAt: route.updatedAt,
      },
      data: { canonicalModelId: null, enabled: false },
    });
    if (unmapped.count !== 1) {
      throw new AiModelAdminError('CONFLICT', 'Route mapping was modified by another administrator', 409);
    }
    const replacementDefaultRouteId = await repairDefaultRoute(
      transaction,
      route.canonicalModelId,
      route.id,
      context,
    );
    // Provider deletion sets channelId to null. The historical route still needs
    // to be detachable, but cannot be put back in the review queue because an
    // upstream discovery must belong to an existing channel.
    const discovery = route.channelId && route.channel
      ? await transaction.aiUpstreamDiscovery.upsert({
        where: {
          channelId_upstreamModelId: {
            channelId: route.channelId,
            upstreamModelId: route.upstreamModelId,
          },
        },
        create: {
          provider: route.provider,
          channelId: route.channelId,
          upstreamModelId: route.upstreamModelId,
          suggestedModality: route.canonicalModel.modality,
          availability: route.upstreamAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
          ...(route.capabilitiesOverride ? { capabilities: route.capabilitiesOverride } : {}),
          ...(route.costProfile ? { discoveredCost: route.costProfile } : {}),
          ...(route.metadata ? { metadata: route.metadata } : {}),
          status: 'UNMAPPED',
          lastSyncedAt: route.lastSyncedAt ?? new Date(),
        },
        update: {
          provider: route.provider,
          suggestedModality: route.canonicalModel.modality,
          availability: route.upstreamAvailable ? 'AVAILABLE' : 'UNAVAILABLE',
          ...(route.capabilitiesOverride ? { capabilities: route.capabilitiesOverride } : {}),
          ...(route.costProfile ? { discoveredCost: route.costProfile } : {}),
          ...(route.metadata ? { metadata: route.metadata } : {}),
          status: 'UNMAPPED',
          suggestedModelId: null,
          ...(route.lastSyncedAt ? { lastSyncedAt: route.lastSyncedAt } : {}),
        },
      })
      : null;
    await recordAdminOperation(transaction, AdminOperationType.ROUTE_UNMAPPED, context, {
      schemaVersion: 1,
      routeId: route.id,
      provider: route.provider,
      upstreamModelId: route.upstreamModelId,
      before: { canonicalModelId: route.canonicalModelId, canonicalModelKey: route.canonicalModel.canonicalModelKey },
      after: discovery
        ? { canonicalModelId: null, discoveryId: discovery.id, status: 'UNMAPPED' }
        : { canonicalModelId: null, discoveryId: null, status: 'CHANNEL_DELETED' },
      preserved: {
        priority: route.priority,
        costProfile: route.costProfile,
        lastSyncedAt: route.lastSyncedAt,
        metadata: route.metadata,
      },
    });
    await refreshSuggestedPriceForModel(transaction as unknown as PrismaClient, route.canonicalModelId);
    return {
      route: await transaction.aiModelRoute.findUniqueOrThrow({ where: { id: route.id } }),
      discovery,
      previousModelId: route.canonicalModelId,
      replacementDefaultRouteId,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

async function mapDiscoveryToCanonicalTransaction(
  transaction: Prisma.TransactionClient,
  discoveryId: string,
  canonicalModelKey: string,
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  const [discovery, model] = await Promise.all([
    transaction.aiUpstreamDiscovery.findUnique({ where: { id: discoveryId }, include: { channel: true } }),
    transaction.aiModel.findUnique({ where: { canonicalModelKey } }),
  ]);
  if (!discovery) throw new AiModelAdminError('NOT_FOUND', 'Upstream discovery was not found', 404);
  if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
  if (discovery.status !== 'UNMAPPED') {
    throw new AiModelAdminError('CONFLICT', 'Upstream mapping was modified by another administrator', 409);
  }
  const effectiveModality = effectiveDiscoveryModality(discovery);
  if (!effectiveModality) {
    throw new AiModelAdminError('INVALID_REQUEST', 'Discovery modality must be confirmed before mapping', 400);
  }
  if (effectiveModality !== model.modality) {
    throw new AiModelAdminError('INVALID_REQUEST', 'Discovery modality does not match the canonical model', 400);
  }
  const route = await transaction.aiModelRoute.upsert({
    where: {
      provider_channelId_upstreamModelId: {
        provider: discovery.provider,
        channelId: discovery.channelId,
        upstreamModelId: discovery.upstreamModelId,
      },
    },
    create: {
      canonicalModelId: model.id,
      provider: discovery.provider,
      channelId: discovery.channelId,
      upstreamModelId: discovery.upstreamModelId,
      enabled: false,
      priority: discovery.channel.priority,
      healthStatus: discovery.availability === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'HEALTHY',
      upstreamAvailable: discovery.availability !== 'UNAVAILABLE',
      lastSyncedAt: discovery.lastSyncedAt,
      ...(discovery.discoveredCost ? { costProfile: discovery.discoveredCost } : {}),
      ...(discovery.capabilities ? { capabilitiesOverride: discovery.capabilities } : {}),
      ...(discovery.metadata ? { metadata: discovery.metadata } : {}),
      pricingSyncStatus: discovery.discoveredCost ? 'OK' : 'WARNING_COST_UNAVAILABLE',
      ...(discovery.discoveredCost ? { costUpdatedAt: new Date() } : {}),
    },
    update: { canonicalModelId: model.id, enabled: false },
  });
  const aliasKey = catalogAliasKey(discovery.upstreamModelId);
  const existingAlias = await transaction.aiModelAlias.findUnique({
    where: { modality_aliasKey: { modality: model.modality, aliasKey } },
  });
  if (existingAlias && existingAlias.canonicalModelId !== model.id && !routeAliasSources.has(existingAlias.source)) {
    throw new AiModelAdminError('CONFLICT', 'A manually managed alias conflicts with this route mapping', 409);
  }
  if (existingAlias && existingAlias.canonicalModelId !== model.id) {
    await transaction.aiModelAlias.update({
      where: { id: existingAlias.id },
      data: { canonicalModelId: model.id, alias: discovery.upstreamModelId, source: 'ROUTE_MAPPING' },
    });
  } else if (!existingAlias) {
    await transaction.aiModelAlias.create({
      data: {
        canonicalModelId: model.id,
        modality: model.modality,
        alias: discovery.upstreamModelId,
        aliasKey,
        source: 'ROUTE_MAPPING',
        confirmed: true,
      },
    });
  }
  const discoveryUpdate = await transaction.aiUpstreamDiscovery.updateMany({
    where: { id: discovery.id, status: 'UNMAPPED' },
    data: { status: 'MAPPED', suggestedModelId: model.id },
  });
  if (discoveryUpdate.count !== 1) {
    throw new AiModelAdminError('CONFLICT', 'Upstream mapping was modified by another administrator', 409);
  }
  await recordAdminOperation(transaction, AdminOperationType.ROUTE_REMAPPED, context, {
    schemaVersion: 1,
    routeId: route.id,
    provider: route.provider,
    upstreamModelId: route.upstreamModelId,
    before: { canonicalModelId: null, discoveryId: discovery.id },
    after: { canonicalModelId: model.id, canonicalModelKey: model.canonicalModelKey },
  });
  await refreshSuggestedPriceForModel(transaction as unknown as PrismaClient, model.id);
  return route;
}

export async function mapDiscoveryToCanonical(
  prisma: PrismaClient,
  discoveryId: string,
  canonicalModelKey: string,
  expectedUpdatedAt?: string,
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  // Retained for compatibility with older callers. Discovery timestamps are
  // synchronization state and must not participate in the mapping CAS.
  void expectedUpdatedAt;
  return prisma.$transaction(
    transaction => mapDiscoveryToCanonicalTransaction(
      transaction,
      discoveryId,
      canonicalModelKey,
      context,
    ),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function createCanonicalFromDiscovery(
  prisma: PrismaClient,
  discoveryId: string,
  input: {
    canonicalModelKey?: string | undefined;
    displayName?: string | undefined;
    modality: AiModality;
    billingType: string;
    capabilities?: Prisma.InputJsonValue | undefined;
    pendingPrice?: Prisma.InputJsonValue | undefined;
    visible?: boolean | undefined;
    enabled?: boolean | undefined;
    expectedUpdatedAt?: string | undefined;
  },
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  return prisma.$transaction(async (transaction) => {
    const discovery = await transaction.aiUpstreamDiscovery.findUnique({ where: { id: discoveryId } });
    if (!discovery) throw new AiModelAdminError('NOT_FOUND', 'Upstream discovery was not found', 404);
    if (discovery.status !== 'UNMAPPED') {
      throw new AiModelAdminError('CONFLICT', 'Upstream mapping was modified by another administrator', 409);
    }
    const effectiveModality = effectiveDiscoveryModality(discovery);
    if (!effectiveModality) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Discovery modality must be confirmed before creating a model', 400);
    }
    if (effectiveModality !== input.modality) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Discovery modality does not match the requested canonical model', 400);
    }
    const canonicalModelKey = input.canonicalModelKey?.trim().toLowerCase()
      || safeCanonicalModelKey(discovery.upstreamModelId, input.modality);
    const displayName = input.displayName?.trim()
      || canonicalDisplayName(canonicalModelKey, discovery.upstreamModelId);
    const initialCapabilities = input.capabilities
      ?? defaultModelCapabilities(canonicalModelKey, input.modality);
    const capabilities = normalizeModelCapabilities((input.modality === 'image'
      ? withGptImage2DimensionCapabilities(
        initialCapabilities,
        canonicalModelKey,
        displayName,
        discovery.upstreamModelId,
      )
      : initialCapabilities) as Prisma.InputJsonValue);
    const model = await transaction.aiModel.create({
      data: {
        canonicalModelKey,
        displayName,
        modality: input.modality,
        billingType: input.billingType,
        routingMode: 'MANAGED',
        capabilities,
        // New upstream products stay hidden and disabled until explicitly published.
        visible: input.visible ?? false,
        enabled: input.enabled ?? false,
        status: 'DRAFT',
      },
    });
    if (input.pendingPrice) {
      await setPendingPrice(transaction as unknown as PrismaClient, canonicalModelKey, input.pendingPrice);
    }
    await mapDiscoveryToCanonicalTransaction(
      transaction,
      discoveryId,
      canonicalModelKey,
      context,
    );
    return model;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function ignoreDiscovery(prisma: PrismaClient, discoveryId: string) {
  return prisma.aiUpstreamDiscovery.update({ where: { id: discoveryId }, data: { status: 'IGNORED' } });
}

export async function createAdminAiModelAlias(
  prisma: PrismaClient,
  canonicalModelKey: string,
  aliasValue: string,
  context: AdminMutationContext,
) {
  const alias = aliasValue.trim();
  const aliasKey = catalogAliasKey(alias);
  if (!aliasKey) throw new AiModelAdminError('INVALID_REQUEST', 'Alias is invalid', 400);
  return prisma.$transaction(async (transaction) => {
    const model = await transaction.aiModel.findUnique({ where: { canonicalModelKey } });
    if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    const existing = await transaction.aiModelAlias.findUnique({
      where: { modality_aliasKey: { modality: model.modality, aliasKey } },
    });
    if (existing) {
      if (existing.canonicalModelId !== model.id) {
        throw new AiModelAdminError('CONFLICT', 'Alias is already assigned to another model', 409);
      }
      return existing;
    }
    const created = await transaction.aiModelAlias.create({
      data: {
        canonicalModelId: model.id,
        modality: model.modality,
        alias,
        aliasKey,
        source: 'ADMIN',
        confirmed: true,
      },
    });
    await recordAdminOperation(transaction, AdminOperationType.MODEL_ALIAS_CREATED, context, {
      schemaVersion: 1,
      modelId: model.id,
      modelKey: model.canonicalModelKey,
      aliasId: created.id,
      alias,
    });
    return created;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function deleteAdminAiModelAlias(
  prisma: PrismaClient,
  canonicalModelKey: string,
  aliasId: string,
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const alias = await transaction.aiModelAlias.findUnique({
      where: { id: aliasId },
      include: { canonicalModel: true },
    });
    if (!alias || alias.canonicalModel.canonicalModelKey !== canonicalModelKey) {
      throw new AiModelAdminError('NOT_FOUND', 'Alias was not found', 404);
    }
    if (routeAliasSources.has(alias.source)) {
      throw new AiModelAdminError('INVALID_REQUEST', 'Aliases maintained by route mappings cannot be removed manually', 400);
    }
    await transaction.aiModelAlias.delete({ where: { id: alias.id } });
    await recordAdminOperation(transaction, AdminOperationType.MODEL_ALIAS_DELETED, context, {
      schemaVersion: 1,
      modelId: alias.canonicalModelId,
      modelKey: canonicalModelKey,
      aliasId: alias.id,
      alias: alias.alias,
    });
    return { deleted: true, aliasId: alias.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function setAdminPendingPrice(
  prisma: PrismaClient,
  canonicalModelKey: string,
  pricing: Prisma.InputJsonValue,
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const before = await transaction.aiModel.findUnique({
      where: { canonicalModelKey },
      include: { pricing: true },
    });
    if (!before) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    const updated = await setPendingPrice(transaction as unknown as PrismaClient, canonicalModelKey, pricing);
    await recordAdminOperation(transaction, AdminOperationType.PRICING_PENDING_UPDATED, context, {
      schemaVersion: 1,
      modelId: before.id,
      modelKey: canonicalModelKey,
      before: before.pricing?.pendingPrice ?? null,
      after: pricing,
    });
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

export async function clearAdminPendingPrice(
  prisma: PrismaClient,
  canonicalModelKey: string,
  context: AdminMutationContext,
) {
  return prisma.$transaction(async (transaction) => {
    const model = await transaction.aiModel.findUnique({
      where: { canonicalModelKey },
      include: { pricing: true },
    });
    if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
    const updated = await transaction.aiModelPricing.update({
      where: { canonicalModelId: model.id },
      data: { pendingPrice: Prisma.JsonNull },
      include: { currentVersion: true },
    });
    await recordAdminOperation(transaction, AdminOperationType.PRICING_PENDING_UPDATED, context, {
      schemaVersion: 1,
      modelId: model.id,
      modelKey: canonicalModelKey,
      before: model.pricing?.pendingPrice ?? null,
      after: null,
    });
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

function costProfileToSuggestedPrice(
  modality: AiModality,
  costProfile: Record<string, unknown>,
  markupMultiplier: number,
): CatalogPricingProfile | null {
  const points = (value: unknown) => {
    const cny = Number(value);
    return Number.isFinite(cny) && cny >= 0
      ? roundSuggestedPoints(cny * 100 * markupMultiplier)
      : null;
  };
  if (modality === 'audio') {
    const creditsPerRequest = points(costProfile.cnyPerRequest);
    return creditsPerRequest ? { billingType: 'music_flat', creditsPerRequest } : null;
  }
  if (modality === 'chat') {
    const convertTier = (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const tier = value as Record<string, unknown>;
      const converted = {
        inputCreditsPerMillion: points(tier.upstreamInputCnyPer1m),
        outputCreditsPerMillion: points(tier.upstreamOutputCnyPer1m),
        cachedInputCreditsPerMillion: points(tier.upstreamCacheReadCnyPer1m),
        cacheWriteCreditsPerMillion: points(tier.upstreamCacheWriteCnyPer1m),
      };
      return Object.values(converted).every(Boolean) ? converted : null;
    };
    const standard = convertTier(costProfile.standard);
    const extended = convertTier(costProfile.extended);
    if (!standard || !extended) return null;
    return {
      billingType: 'token',
      contextThresholdTokens: Number(costProfile.contextThresholdTokens) || 272000,
      standard,
      extended,
    };
  }
  if (modality === 'image') {
    // Do not invent an exchange rate for USD procurement costs.  Existing
    // CNY records remain valid; USD records need an explicitly configured
    // local price before an operator can publish a suggestion.
    if (costProfile.currency === 'USD') return null;
    const costs = costProfile.cnyPerImageByResolution;
    if (!costs || typeof costs !== 'object' || Array.isArray(costs)) return null;
    const prices = Object.fromEntries(Object.entries(costs).flatMap(([resolution, cost]) => {
      const suggested = points(cost);
      return suggested ? [[resolution.toLowerCase(), suggested]] : [];
    }));
    const qualityCosts = costProfile.cnyPerImageByResolutionQuality;
    const qualityPrices: Record<string, Record<string, string>> = {};
    if (qualityCosts && typeof qualityCosts === 'object' && !Array.isArray(qualityCosts)) {
      for (const [resolution, row] of Object.entries(qualityCosts as Record<string, unknown>)) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
        const entries = Object.entries(row).map(([quality, cost]) => [quality, points(cost)] as const);
        if (entries.some(([, price]) => price === null)) return null;
        qualityPrices[resolution.toLowerCase()] = Object.fromEntries(entries) as Record<string, string>;
      }
    }
    return prices['2k'] && prices['4k']
      ? { billingType: 'image_resolution', creditsPerImageByResolution: prices, ...(Object.keys(qualityPrices).length ? { creditsPerImageByResolutionQuality: qualityPrices } : {}) }
      : null;
  }
  const billingType = videoCostBillingType(costProfile);
  if (billingType === 'video_flat') {
    const perVideo = points(costProfile.amountPerVideo ?? costProfile.cnyPerRequest);
    return perVideo ? { billingType: 'video_flat', creditsPerVideo: perVideo } : null;
  }
  if (billingType === 'video_second') {
    const perSecond = points(costProfile.amountPerSecond ?? costProfile.cnyPerSecond);
    return perSecond ? { billingType: 'video_second', credits: perSecond, creditsPerSecond: perSecond } : null;
  }
  return null;
}

function videoCostBillingType(costProfile: Record<string, unknown>) {
  if (costProfile.billingType === 'video_flat' || costProfile.billingType === 'video_second') {
    return costProfile.billingType;
  }
  const hasLegacyPerVideo = costProfile.cnyPerRequest !== undefined;
  const hasLegacyPerSecond = costProfile.cnyPerSecond !== undefined;
  return hasLegacyPerVideo !== hasLegacyPerSecond
    ? hasLegacyPerVideo ? 'video_flat' as const : 'video_second' as const
    : null;
}

function suggestedPriceForRoutes(
  modality: AiModality,
  routes: Array<{ enabled: boolean; costProfile: Prisma.JsonValue | null }>,
  markupMultiplier: number,
) {
  const candidates = routes
    .filter(route => route.costProfile && typeof route.costProfile === 'object' && !Array.isArray(route.costProfile));
  const effective = candidates.some(route => route.enabled)
    ? candidates.filter(route => route.enabled)
    : candidates;
  const costProfiles = effective.map(route => route.costProfile as Record<string, unknown>);
  if (modality === 'video') {
    const modes = costProfiles.map(videoCostBillingType);
    if (modes.some(mode => mode === null) || new Set(modes).size > 1) return null;
  }
  const suggestions = costProfiles.flatMap(costProfile => {
    const suggested = costProfileToSuggestedPrice(
      modality,
      costProfile,
      markupMultiplier,
    );
    return suggested ? [suggested] : [];
  });
  if (modality === 'video' && suggestions.length !== effective.length) return null;
  return suggestions[0] ?? null;
}

export async function refreshSuggestedPriceForModel(
  prisma: PrismaClient,
  canonicalModelId: string,
) {
  const model = await prisma.aiModel.findUnique({
    where: { id: canonicalModelId },
    include: {
      pricing: true,
      routes: {
        where: { costProfile: { not: Prisma.JsonNull } },
        orderBy: [{ priority: 'asc' }, { id: 'asc' }],
      },
    },
  });
  if (!model?.pricing || model.pricing.pricingMode !== 'MARKUP') return null;
  const multiplier = Number(model.pricing.markupMultiplier);
  const routes = [
    ...model.routes.filter(route => route.enabled),
    ...model.routes.filter(route => !route.enabled),
  ];
  const suggestedPrice = suggestedPriceForRoutes(model.modality as AiModality, routes, multiplier);
  await prisma.aiModelPricing.update({
    where: { canonicalModelId },
    data: { suggestedPrice: suggestedPrice === null ? Prisma.JsonNull : toInputJson(suggestedPrice) },
  });
  return suggestedPrice;
}

export async function updatePricingPolicy(
  prisma: PrismaClient,
  canonicalModelKey: string,
  input: { pricingMode: 'MANUAL' | 'MARKUP'; markupMultiplier: string },
) {
  const model = await prisma.aiModel.findUnique({
    where: { canonicalModelKey },
    include: { routes: { where: { costProfile: { not: Prisma.JsonNull } }, orderBy: [{ priority: 'asc' }, { id: 'asc' }] } },
  });
  if (!model) throw new Error('Canonical model was not found');
  const multiplier = Number(input.markupMultiplier);
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) throw new Error('Markup multiplier is invalid');
  const suggestedPrice = input.pricingMode === 'MARKUP'
    ? suggestedPriceForRoutes(model.modality as AiModality, model.routes, multiplier)
    : null;
  return prisma.aiModelPricing.upsert({
    where: { canonicalModelId: model.id },
    create: {
      canonicalModelId: model.id,
      pricingMode: input.pricingMode,
      markupMultiplier: input.markupMultiplier,
      ...(suggestedPrice ? { suggestedPrice: toInputJson(suggestedPrice) } : {}),
    },
    update: {
      pricingMode: input.pricingMode,
      markupMultiplier: input.markupMultiplier,
      suggestedPrice: suggestedPrice === null ? Prisma.JsonNull : toInputJson(suggestedPrice),
    },
    include: { currentVersion: true },
  });
}

export async function publishAdminPendingPrice(
  prisma: PrismaClient,
  canonicalModelKey: string,
  publishedBy?: string,
  context: AdminMutationContext = { actor: 'admin-api', requestId: randomUUID() },
) {
  const model = await prisma.aiModel.findUnique({
    where: { canonicalModelKey },
    include: { pricing: { include: { currentVersion: true } } },
  });
  if (!model) throw new AiModelAdminError('NOT_FOUND', 'Canonical model was not found', 404);
  const beforeVersion = model.pricing?.currentVersion?.version ?? null;
  return publishPendingPrice(
    prisma,
    canonicalModelKey,
    publishedBy,
    async (transaction, result) => {
      await recordAdminOperation(transaction, AdminOperationType.PRICING_PUBLISHED, context, {
        schemaVersion: 1,
        modelId: model.id,
        modelKey: canonicalModelKey,
        beforeVersion,
        afterVersion: result.version,
        pricing: result.pricing,
      });
    },
  );
}

export { validatePricingProfile };
