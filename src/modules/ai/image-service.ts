import { billingAccount, selectedMember } from '../enterprise/billing.js';
import { observeTime, perf, registerImageGauges } from '../../lib/performance-metrics.js';
// MODEL_CATALOG_STABILITY_PATCH_V1
import { configuredCatalogFallback } from './configured-catalog-fallback.js';
import { imageRecoveryDiagnostic } from './image-recovery-diagnostic.js';
import { GEMINI_NATIVE_RESPONSE_MAX_BYTES } from './gemini-native-limits.js';
import {
  retryImageRead, imageExplicitTaskId, imagePollDelayMs, imageRetryAfterMs, withoutImageControlFields,
  parseImageRetryAfter, withImagePollHint, imageTaskStopPollingReason,
  ImageTaskRecoveryRequiredError, ImageTaskTerminalFailureError,
  isTransientImageTransferError, isTransientImageReadError, exhaustedImageReads, imageLookupMiss, imageTaskPending, IMAGE_READ_ATTEMPTS,
  pollAcceptedImageTask, type ImageTaskSnapshot,
} from './image-task-retry.js';
import { buildFailureDiagnostic, imageProviderFailureCode, readFailureDiagnostic, type FailureDiagnostic } from './failure-diagnostic.js';
import { Prisma } from '@prisma/client';
import type { AiCapability, AiProviderChannel, PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import sharp from 'sharp';
import { Agent } from 'undici';
import { env } from '../../config/env.js';
import { decryptProviderSecrets, type ProviderSecrets } from '../../lib/provider-secrets.js';
import { metasoMiniMaxDispatcher } from '../providers/metaso-transport.js';
import { assertPublicProviderUrl, isMetasoMiniMax, minimaxH3EndpointPath, minimaxH3StatusPath, providerEndpoint } from '../providers/url.js';
import { canRetrySingleAgentProvider, CloudAiError } from './service.js';
import {
  aiPricingModelToken as imageModelToken,
  calculateVideoRequestCredits,
  defaultImageUnitCredits,
  type PricedImageResolution,
} from './pricing.js';
import {
  createImageResultFromFile,
  createImageStagingDirectory,
  pinImageResult,
  createImageResultFromResponse,
  clearImageResultStorageMirrorPending,
  getImageResult,
  isStoredImageResultUrl,
  markImageResultStorageMirrorPending,
} from './image-result-store.js';
import { storageService } from '../storage/service.js';
import { imageResultFallbackStore, safeImageDeliveryError } from './image-result-fallback.js';
import { mirrorGeneratedVideoResultToStorage } from './video-result-store.js';
import { ReferenceUploadError, resolveReferenceImageSources, resolveVideoReferenceSources } from './reference-upload-service.js';
import { prepareGenericImageDataUrlReference, prepareSeedreamReference, stageMultipartImageReference, referenceSourceType, type ReferenceSourceType } from './seedream-references.js';
import { removeProviderReference } from './provider-reference-store.js';
import { imageAdapterConfig } from './image-adapters/types.js';
import { validateConfiguredImagesInput } from './image-adapters/images-api-config.js';
import { genericOpenAiImageTaskUsesNativeEdit } from './image-adapters/generic-openai-image.js';
import { genericImageRequestHeaders } from './image-adapters/generic-request-headers.js';
import { extractImageTaskMetadata, mergeImageTaskMetadata, projectImageTaskMetadata, type ImageTaskMetadata } from './image-task-metadata.js';
import { imageOperationProviderFingerprint, parseImageOperationContext, type ImageOperationContext } from './image-operation-protocol.js';
import { isImageOperation, isImageOperationSpeed } from './image-operation-pricing.js';
import { seedreamReferenceTransport, usesSeedreamReferences } from './image-adapters/seedream.js';
import { creditDecimal, serializeCredit } from '../wallets/credit-amount.js';
import { ensureAiCatalogSeeded } from './catalog-seed.js';
import {
  GPT_IMAGE_2_ASPECT_RATIO_OPTIONS_BY_RESOLUTION,
  assertCanonicalModelIdentity,
  catalogDelegateAvailable,
  catalogAliasKey,
  explicitCanonicalModelKey,
  getPublicAiCatalog,
  isGptImage2CatalogIdentity,
  legacyUpstreamModelForCanonical,
  ModelCatalogError,
  normalizePublicModelCapabilities,
  resolveCatalogModel,
  routeCanReceiveTraffic,
  withGptImage2DimensionCapabilities,
} from './model-catalog.js';
import {
  calculateSnapshotCharge,
  capturePricingSnapshot,
  estimateSnapshotCredits,
  type PricingSnapshot,
  buildClientPricingProjection,
  toInputJson,
} from './pricing-center.js';
import {
  applyMembershipQuotaCharge,
  membershipQuotaFromPricingSnapshot,
  membershipQuotaSettlementUnits,
  releaseMembershipQuota,
  reserveMembershipQuota,
  settleMembershipQuota,
  withMembershipQuota,
} from '../membership/quota-billing.js';
import {
  ImageAdapterError,
  getImageModelAdapter,
  prepareImageAdapterRequest,
  type PreparedImageAdapterRequest,
} from './image-adapters/registry.js';
import {
  imageRouteExecutionMode,
  isGptImage25Identity,
  normalizeImageTaskExecutionConfig,
  type ImageTaskExecutionConfig,
} from './image-execution.js';
import {
  markImageFetchStarted,
  markImageExtractComplete,
  markImageRequestPayloadReady,
  markImageResponseBodyComplete,
  markImageResponseHeaders,
  markImageResponseParseComplete,
  runImageResponseDiagnosticRequest,
  startImageResponseDiagnostic,
  type ImageResponseDiagnosticScope,
  type ParsedProviderValue,
} from './image-response-diagnostics.js';
import { normalizeManagedVideoRequest, ManagedVideoRequestError, type NormalizedVideoRequest } from './video-request.js';
import { imageQualityFields, imageResultLimit, resolveImageOutputCapabilities } from './image-capabilities.js';
import { aiMediaMidjourneyPrompt, aiMediaMidjourneyRequestHeaders } from './ai-media-midjourney-request.js';
import { isUselgMidjourneyImagine, uselgMidjourneyImagineHeaders, validateUselgMidjourneyImagineSubmission } from './uselg-midjourney-imagine.js';
import { isUselgMidjourneyFull, uselgMidjourneyFullPrompt, uselgMidjourneyFullHeaders, validateUselgMidjourneyFullSubmission } from './uselg-midjourney-full.js';
import { resolveVideoCapabilities, videoAspectRatioAllowed, videoCapabilitiesSupportRequest, videoDurationAllowed } from './video-capabilities.js';
import { selectManagedVideoRoutes } from './video-routing.js';
import { getVideoAdapter } from './video-adapters/registry.js';
import {
  clampVideoPollAfterMs,
  getVideoRequestByClientId,
  publicVideoRequest,
  sealVideoDispatch,
  type VideoDispatch,
} from './video-task-service.js';

export const IMAGE_GENERATION_TIMEOUT_MS = 15 * 60_000;
export { IMAGE_ADAPTER_SUBMIT_TIMEOUT_MS } from './image-execution.js';
const USELG_IMAGE_STATUS_POLL_TIMEOUT_MS = 10_000;
const longImageRequestDispatcher = new Agent({
  headersTimeout: IMAGE_GENERATION_TIMEOUT_MS,
  bodyTimeout: IMAGE_GENERATION_TIMEOUT_MS,
});
const NEW_API_IMAGE_TASK_POLL_INTERVAL_MS = 3_000;
const NEW_API_REFERENCE_DOWNLOAD_ATTEMPTS = 3;
const NEW_API_REFERENCE_DOWNLOAD_RETRY_DELAYS_MS = [500, 1_500];
const IMAGE_REFERENCE_FETCH_TIMEOUT_MS = 30_000;
const MAX_IMAGE_REFERENCE_BYTES = 16 * 1024 * 1024;
const IMAGE_REFERENCE_CACHE_TTL_MS = 10 * 60_000;
const IMAGE_REFERENCE_CACHE_MAX_ENTRIES = 32;
const XAIS_ATTACHMENT_REGISTRATION_ATTEMPTS = 4;
const XAIS_ATTACHMENT_CACHE_TTL_MS = 10 * 60_000;
const XAIS_ATTACHMENT_CACHE_MAX_ENTRIES = 64;
const XAIS_ATTACHMENT_UPLOAD_CONCURRENCY = 2;
const XAIS_REFERENCE_DOWNLOAD_ATTEMPTS = 3;
const XAIS_REFERENCE_DOWNLOAD_RETRY_DELAYS_MS = [500, 1_500];
const XAIS_IMAGE_TASK_POLL_INTERVAL_MS = 1_200;
const XAIS_IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS = 6_000;
const XAIS_RESULT_MIRROR_TIMEOUT_MS = 30_000;
const IMAGE_RESULT_DOWNLOAD_ATTEMPTS = 3;
const IMAGE_RESULT_STORAGE_UPLOAD_ATTEMPTS = 3;
const IMAGE_RESULT_RETRY_BASE_DELAY_MS = 250;
const MAX_GENERATED_IMAGE_BYTES = 64 * 1024 * 1024;
const GPT_IMAGE_2_CHROMA_KEY = { red: 255, green: 0, blue: 255 } as const;
const imageReferenceCache = new Map<string, { dataUrl: string; expiresAt: number }>();
const pendingImageReferenceFetches = new Map<string, Promise<string>>();

export type WalletImageGenerationResult = {
  taskMetadata?: ImageTaskMetadata;
  imageAssets?: Array<{ assetType: 'image'; url: string }>;
  images: string[];
  provider: string;
  providerChannelId: string;
  providerChannelName: string;
  model: string;
  chargedCredits: string;
};

const isWalletImageGenerationResult = (value: unknown): value is WalletImageGenerationResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<WalletImageGenerationResult>;
  return Array.isArray(candidate.images)
    && candidate.images.length > 0
    && candidate.images.every(image => typeof image === 'string' && image.length > 0)
    && typeof candidate.provider === 'string'
    && typeof candidate.providerChannelId === 'string'
    && typeof candidate.providerChannelName === 'string'
    && typeof candidate.model === 'string'
    && typeof candidate.chargedCredits === 'string';
};

export const parseWalletImageGenerationResult = (
  value: Prisma.JsonValue | null | undefined,
): WalletImageGenerationResult | null => {
  if (!isWalletImageGenerationResult(value)) return null;
  const taskMetadata = projectImageTaskMetadata(value.taskMetadata);
  return {
    images: value.images, provider: value.provider, providerChannelId: value.providerChannelId,
    providerChannelName: value.providerChannelName, model: value.model, chargedCredits: value.chargedCredits,
    ...(value.imageAssets ? { imageAssets: value.imageAssets } : {}),
    ...(taskMetadata ? { taskMetadata } : {}),
  };
};

/** Read the actual owned result file; never infer mask dimensions from references. */
export async function imageOperationResultDimensions(images: readonly string[]) {
  if (images.length !== 1 || !isStoredImageResultUrl(images[0]!)) return undefined;
  const stored = await getImageResult(images[0]!.split('/').at(-1)!);
  if (!stored) return undefined;
  try {
    const info = await sharp(stored.path, { limitInputPixels: 40_000_000 }).timeout({ seconds: 5 }).metadata();
    if (info.width && info.height && (info.pages ?? 1) === 1) return { width: info.width, height: info.height };
  } catch { /* Image delivery succeeds even if an optional operation has no readable dimensions. */ }
  return undefined;
}
const xaisAttachmentCache = new Map<string, { name: string; expiresAt: number }>();
const pendingXaisAttachmentUploads = new Map<string, Promise<string>>();
const XAIS_MODEL_MAP: Record<string, string> = {
  'Xais Nano Pro_2K': 'Nano_Banana_Pro_2K_0',
  'Xais Nano Pro_4K': 'Nano_Banana_Pro_4K_0',
  'Xais Nano2_2K': 'Nano_Banana_2_2K_0',
  'Xais Nano2_4K': 'Nano_Banana_2_4K_0',
  'Xais Nano_Lite_1K': 'Xais_Nano_Lite_1K',
  'Xais Nano Pro_4K_png': 'Nano_Banana_Pro_4K_5',
  'Xais Nano2_4K_png': 'Nano_Banana_2_4K_5',
  'Xais Img2_2K': 'Image2_2K',
  'Xais Img2_4K': 'Image2_4K',
  'Xais Img2_2K(高画质)': 'Xais_Img2_2K_H',
  'Xais Img2_4K(高画质)': 'Xais_Img2_4K_H',
};

const NEW_API_IMAGE_MODEL_MAP: Record<string, string> = {
  nanobananapro: 'gemini-3-pro-image',
  gemini3pro: 'gemini-3-pro-image',
  gemini3proimage: 'gemini-3-pro-image',
  gemini31proimage: 'gemini-3-pro-image',
  googlegemini3proimage: 'gemini-3-pro-image',
  googlegemini31proimage: 'gemini-3-pro-image',
  modelsgemini3proimage: 'gemini-3-pro-image',
  modelsgemini31proimage: 'gemini-3-pro-image',
  nanobanana2: 'gemini-3.1-flash-image',
  gemini31flashimage: 'gemini-3.1-flash-image',
  gemini3flashimage: 'gemini-3.1-flash-image',
  gptimage2: 'gpt-image-2',
};

const USELG_GROK_GENERATION_MODEL = 'grok-imagine-image-quality';
const USELG_GROK_EDIT_MODEL = 'grok-imagine-image-edit';

export function imageUnitCredits(model: string, resolution?: string) {
  return defaultImageUnitCredits(model, resolution);
}

export function resolveNewApiImageModel(model: string) {
  const trimmed = model.trim();
  const token = imageModelToken(trimmed);
  const exact = NEW_API_IMAGE_MODEL_MAP[token];
  if (exact) return exact;
  return trimmed;
}

const IMAGE_PROVIDER_CAPABILITIES: AiCapability[] = [
  'IMAGE',
  'IMAGE_NANO_BANANA',
  'IMAGE_NANO_BANANA_2',
  'IMAGE_NANO_BANANA_PRO_FAST',
  'IMAGE_NANO_BANANA_2_FAST',
  'IMAGE_NANO_BANANA_DUAL_2K',
  // Kept during the transition so existing database rows remain routable.
  'IMAGE_NANO_BANANA_PRO_1K',
  'IMAGE_GPT',
  'IMAGE_GPT_1K',
  'IMAGE_GROK',
];
const VIDEO_PROVIDER_CAPABILITIES: AiCapability[] = ['VIDEO', 'VIDEO_MINIMAX'];

export function imageCapabilityForModel(model: string, resolution?: string): AiCapability {
  const token = imageModelToken(model);
  if (token.includes('grokimagineimage') || token.includes('grokimage')) {
    return 'IMAGE_GROK';
  }
  if (token.includes('gptimage') || token.includes('image2') || token.includes('img2')) {
    const requestedResolution = String(resolution || '').trim().toLowerCase();
    if (requestedResolution === '1k' || token.includes('1k')) return 'IMAGE_GPT_1K';
    return 'IMAGE_GPT';
  }
  if ((token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')
    || token.includes('nano2'))
    && token.includes('fast')) {
    return 'IMAGE_NANO_BANANA_2_FAST';
  }
  if (isNanoBananaProModelToken(token) && token.includes('fast')) {
    return 'IMAGE_NANO_BANANA_PRO_FAST';
  }
  if (token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')
    || token.includes('xaisnano2')
    || token.includes('nano2')) {
    return 'IMAGE_NANO_BANANA_2';
  }
  if (
    token.includes('nanobanana')
    || (token.includes('gemini') && token.includes('image'))
    || token.includes('xaisnano')
    || token.includes('nanopro')
    || token.includes('nano2')
  ) {
    const isNanoBananaPro = isNanoBananaProModelToken(token);
    const requestedResolution = String(resolution || '').trim().toLowerCase();
    if (isNanoBananaPro && (requestedResolution === '1k' || token.includes('1k'))) {
      return 'IMAGE_NANO_BANANA_PRO_1K';
    }
    return 'IMAGE_NANO_BANANA';
  }
  return 'IMAGE';
}

export function providerSupportsImageModel(
  provider: { capabilities: readonly AiCapability[] },
  model: string,
  resolution?: string,
) {
  const capability = imageCapabilityForModel(model, resolution);
  const modelToken = imageModelToken(model);
  const requestedResolution = String(resolution || '').trim().toLowerCase();
  const specificCapabilities = provider.capabilities.filter(candidate => (
    candidate !== 'IMAGE' && IMAGE_PROVIDER_CAPABILITIES.includes(candidate)
  ));
  if (provider.capabilities.includes('IMAGE') && specificCapabilities.length === 0) return true;
  const modelResolution = modelToken.includes('4k')
    ? '4k'
    : modelToken.includes('2k') ? '2k' : modelToken.includes('1k') ? '1k' : '';
  const hasBananaDual2K = provider.capabilities.includes('IMAGE_NANO_BANANA_DUAL_2K')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_1K');
  if (hasBananaDual2K
    && (!requestedResolution || requestedResolution === '2k')
    && (!modelResolution || modelResolution === '2k')
    && (capability === 'IMAGE_NANO_BANANA' || capability === 'IMAGE_NANO_BANANA_2')) {
    return true;
  }
  if (capability === 'IMAGE_GPT'
    && provider.capabilities.includes('IMAGE_GPT_1K')
    && !resolution
    && !modelToken.includes('2k')
    && !modelToken.includes('4k')) {
    // A generic Image2 model can be listed for a 1K-only channel; the
    // requested resolution is checked again when a generation is started.
    return true;
  }
  return provider.capabilities.includes(capability);
}

export function imageRouteSupportsRequest<T extends {
  channel: { capabilities: readonly AiCapability[] } | null;
  capabilitiesOverride?: unknown;
  metadata?: unknown;
}>(
  route: T,
  model: string,
  resolution?: string,
  aspectRatio?: string,
  managedRouting = false,
) {
  if (!route.channel) return false;
  // A managed route is an explicit administrator-approved mapping. Its model
  // and route capabilities are authoritative, so a legacy provider enum must
  // not block newly discovered upstream models.
  if (!managedRouting && !providerSupportsImageModel(route.channel, model, resolution)) return false;
  const requestedResolution = String(resolution || '').trim().toLowerCase();
  const routeCapabilities = normalizePublicModelCapabilities(
    effectiveRouteCapabilitiesOverride(route, managedRouting),
  );
  const supportedResolutions = Array.isArray(routeCapabilities.resolutions)
    ? routeCapabilities.resolutions.map(item => String(item).trim().toLowerCase())
    : [];
  if (requestedResolution
    && supportedResolutions.length > 0
    && !supportedResolutions.includes(requestedResolution)) return false;
  return capabilitiesSupportImageAspectRatio(
    routeCapabilities,
    requestedResolution,
    aspectRatio,
    true,
  );
}

function supportsAnimatedGif(capabilities: unknown) {
  const formats = normalizePublicModelCapabilities(capabilities).supportedOutputFormats;
  return Array.isArray(formats) && formats.some(format => typeof format === 'string' && format.trim().toLowerCase() === 'gif');
}

export function gifImageRouteSupportsRequest(
  route: {
    channel?: { status: string; kind?: string } | null;
    adapterKey?: string | null;
    upstreamModelId?: string;
    capabilitiesOverride?: unknown;
    metadata?: unknown;
  },
  modelCapabilities: unknown,
  managedRouting: boolean,
) {
  if (route.channel?.status !== 'ACTIVE') return false;
  const adapter = route.adapterKey?.trim() || 'LEGACY';
  const usesLegacyImagesApi = route.channel.kind === 'NEW_API'
    || (route.channel.kind === 'USELG'
      && (adapter === 'GPT_IMAGE' || newApiImageFamily(route.upstreamModelId ?? '') === 'gpt-image-2'));
  const forwardsOutputFormat = adapter === 'GENERIC_OPENAI_IMAGE'
    || (usesLegacyImagesApi && ['GPT_IMAGE', 'LEGACY'].includes(adapter));
  // Discovery can declare a format on the route even when the logical model
  // only describes the static formats common to all of its routes.
  const routeCapabilities = managedRouting && routeCapabilityOverrideSource(route.metadata) === 'INHERIT'
    ? undefined
    : route.capabilitiesOverride;
  const override = normalizePublicModelCapabilities(routeCapabilities);
  return forwardsOutputFormat && supportsAnimatedGif(
    override.supportedOutputFormats === undefined ? modelCapabilities : override,
  );
}

function projectGifFormat(capabilities: ReturnType<typeof normalizePublicModelCapabilities>, available: boolean) {
  if (supportsAnimatedGif(capabilities) === available) return capabilities;
  const existingFormats = Array.isArray(capabilities.supportedOutputFormats)
    ? capabilities.supportedOutputFormats : ['jpg', 'png'];
  const formats = existingFormats.filter((format: unknown): format is string => (
    typeof format === 'string' && format.trim().toLowerCase() !== 'gif'
  ));
  return { ...capabilities, supportedOutputFormats: available ? [...formats, 'gif'] : formats };
}

function effectiveRouteCapabilitiesOverride(
  route: { capabilitiesOverride?: unknown; metadata?: unknown },
  managedRouting: boolean,
) {
  if (!managedRouting) return route.capabilitiesOverride;
  return routeCapabilityOverrideSource(route.metadata) === 'MANUAL'
    ? route.capabilitiesOverride
    : undefined;
}

function routeCapabilityOverrideSource(metadata: unknown) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  return (metadata as Record<string, unknown>).capabilitiesOverrideSource;
}

function capabilitiesSupportImageAspectRatio(
  capabilities: ReturnType<typeof normalizePublicModelCapabilities>,
  requestedResolution: string,
  aspectRatio?: string,
  allowUnspecifiedExactDimensions = false,
) {
  const requested = String(aspectRatio || '').trim().replace(/×/g, 'x').toLowerCase();
  if (!requested) return true;
  const usesExactDimensions = /^\d+x\d+$/.test(requested);
  const supportedAspectRatios = Array.isArray(capabilities.aspectRatios)
    ? capabilities.aspectRatios.map(item => String(item).trim().replace(/×/g, 'x').toLowerCase())
    : [];
  const byResolution = capabilities.aspectRatiosByResolution;
  const resolutionOptions = byResolution
    && typeof byResolution === 'object'
    && !Array.isArray(byResolution)
    ? (byResolution as Record<string, string[]>)[requestedResolution]
    : undefined;
  if (Array.isArray(resolutionOptions) && resolutionOptions.length > 0) {
    if (resolutionOptions.some(item => (
      String(item).trim().replace(/×/g, 'x').toLowerCase() === requested
    ))) return true;
    // Keep ratio requests from older clients valid after the catalog starts
    // advertising exact Image 2 dimensions. Exact pixel requests remain
    // strictly constrained to the selected resolution's allow-list.
    if (usesExactDimensions) return false;
  }
  // Older route discovery data only advertised the five legacy ratios. The
  // canonical model has already validated exact Image2 dimensions, so the
  // absence of a route-level dimension table must not reject those requests.
  // A route that explicitly supplies a per-resolution table remains narrower.
  if (usesExactDimensions && allowUnspecifiedExactDimensions) return true;
  if (supportedAspectRatios.includes(requested)) return true;
  return supportedAspectRatios.length === 0;
}

export function catalogModelSupportsImageRequest(
  capabilities: unknown,
  resolution?: string,
  aspectRatio?: string,
) {
  const requestedResolution = String(resolution || '').trim().toLowerCase();
  const normalized = normalizePublicModelCapabilities(capabilities);
  const supportedResolutions = Array.isArray(normalized.resolutions)
    ? normalized.resolutions.map(item => String(item).trim().toLowerCase())
    : [];
  if (requestedResolution
    && supportedResolutions.length > 0
    && !supportedResolutions.includes(requestedResolution)) return false;
  return capabilitiesSupportImageAspectRatio(normalized, requestedResolution, aspectRatio);
}

export function filterProviderImageModels(
  provider: { capabilities: readonly AiCapability[] },
  models: string[],
) {
  return models.filter((model) => {
    if (providerSupportsImageModel(provider, model)) return true;
    const canonical = explicitCanonicalModelKey('image', model, provider.capabilities);
    return (canonical === 'nano-banana-pro-fast' && provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_FAST'))
      || (canonical === 'nano-banana-2-fast' && provider.capabilities.includes('IMAGE_NANO_BANANA_2_FAST'));
  });
}

export type ImageInput = {
  quality?: string | undefined;
  imageCapabilities?: unknown;
  userId: string;
  clientRequestId: string;
  clientPlatform?: 'tablet' | undefined;
  provider?: 'new-api' | 'xais-chat' | 'mikoto' | 'bigmodel' | 'uselg' | 'openai-compatible' | 'custom' | undefined;
  providerChannelId?: string | undefined;
  model: string;
  prompt: string;
  negativePrompt?: string | undefined;
  preserveReferenceIdentity?: boolean | undefined;
  inputImages: string[];
  referenceSourceTypes?: ReferenceSourceType[];
  aspectRatio: string;
  resolution?: string | undefined;
  outputFormat: 'jpg' | 'jpeg' | 'png' | 'webp' | 'gif';
  background?: 'transparent' | undefined;
  count: number;
};

type UselgImageDiagnosticContext = {
  clientRequestId: string;
  providerId: string;
  model: string;
  canonicalModel?: string;
  routeId?: string;
  adapterKey?: string;
  adapterExecutionStartedAt?: number;
  statusAddressSource?: 'upstream' | 'execution_config';
  resultAddressSource?: 'upstream' | 'execution_config';
};

type UselgImageResolveSourceType =
  | 'immediate'
  | 'status'
  | 'result_url'
  | 'signed_url'
  | 'download_url'
  | 'url'
  | 'asset_content';

type ImageAdapterTaskDiagnosticContext = {
  clientRequestId: string;
  canonicalModel: string;
  routeId: string;
  providerId: string;
  adapterKey: string;
  adapterExecutionStartedAt: number;
  configuredModel?: string;
  submittedModel?: string;
  profile?: ImageTaskExecutionConfig['profile'];
};

type ImageAdapterRouteContext = {
  adapterKey: string | null;
  adapterConfig: unknown;
  executionMode?: string | null;
  executionConfig?: unknown;
  requestedCanonicalModel: string;
  resolvedCanonicalModel: string;
  canonicalModelId: string;
  canonicalModelKey: string;
  routeId: string;
  channelId: string;
  upstreamModel: string;
};

export type ImageResultPersistenceContext = {
  requireAnimatedGif?: boolean;
  clientRequestId: string;
  canonicalModel: string;
  routeId: string | null;
  providerId: string;
  adapterKey: string;
};

export class ImageResultPersistenceError extends Error {
  readonly code = 'IMAGE_RESULT_PERSISTENCE_FAILED';

  constructor(cause?: unknown) {
    super('Generated image result could not be persisted to object storage', { cause });
    this.name = 'ImageResultPersistenceError';
  }
}

const pendingImageStorageMirrors = new Map<string, { task: Promise<void>; started: number }>();

registerImageGauges(() => {
  const now = Date.now();
  let referenceBytes = 0;
  let expiredReferenceBytes = 0;
  // Values are ASCII data URLs. Count stored encoded bytes, without decoding
  // or allocating buffers, refreshing LRU order or purging expired entries.
  for (const [source, value] of imageReferenceCache) {
    const bytes = Buffer.byteLength(source) + value.dataUrl.length;
    referenceBytes += bytes;
    if (value.expiresAt <= now) expiredReferenceBytes += bytes;
  }
  const oldest = pendingImageStorageMirrors.values().next().value;
  return { referenceBytes, expiredReferenceBytes, mirrorPending: pendingImageStorageMirrors.size,
    oldestMirrorMs: oldest ? Math.round(performance.now() - oldest.started) : 0 };
});

class UpstreamImageError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly responseValue?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'UpstreamImageError';
  }
}

function upstreamErrorMessage(status: number, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return `HTTP ${status}`;
  let detail = trimmed;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const nested = record.error && typeof record.error === 'object'
        ? record.error as Record<string, unknown>
        : null;
      const candidate = nested?.message ?? record.message ?? record.error;
      if (typeof candidate === 'string' && candidate.trim()) detail = candidate.trim();
    }
  } catch {
    // Plain-text upstream errors are already useful.
  }
  return `HTTP ${status}: ${detail.replace(/\s+/g, ' ').slice(0, 800)}`;
}

async function listImageProviders(prisma: PrismaClient) {
  const providers = await prisma.aiProviderChannel.findMany({
    where: {
      status: 'ACTIVE',
      capabilities: { hasSome: IMAGE_PROVIDER_CAPABILITIES },
    },
    orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }],
  });
  return providers.filter(providerCanServeImageAlongsideAgent);
}

async function listVideoProviders(prisma: PrismaClient) {
  const providers = await prisma.aiProviderChannel.findMany({
    where: {
      status: 'ACTIVE',
      capabilities: { hasSome: VIDEO_PROVIDER_CAPABILITIES },
    },
    orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }],
  });
  return providers.filter((provider) => !provider.capabilities.includes('LLM'));
}

/**
 * Bigmodel, Mikoto, and uselg expose separate native image and OpenAI-compatible text
 * routes, so one channel may safely advertise both capabilities. Other
 * providers keep the historical isolation between Agent and image channels.
 */
export function providerCanServeImageAlongsideAgent(
  provider: Pick<AiProviderChannel, 'kind' | 'capabilities'>,
) {
  // Ark uses explicit managed routes with a data-plane API prefix.
  if (provider.kind === 'VOLCENGINE_ARK') return false;
  const hasImageCapability = provider.capabilities.some((capability) => (
    IMAGE_PROVIDER_CAPABILITIES.includes(capability)
  ));
  if (!hasImageCapability) return false;
  return provider.kind === 'BIGMODEL'
    || provider.kind === 'MIKOTO'
    || provider.kind === 'USELG'
    || provider.kind === 'OPENAI_COMPATIBLE'
    || !provider.capabilities.includes('LLM');
}

export class AmbiguousImageTaskSubmissionError extends Error {
  readonly code = 'AMBIGUOUS_SUBMIT';

  constructor(
    public readonly status: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AmbiguousImageTaskSubmissionError';
  }
}

async function selectImageProviders(
  prisma: PrismaClient,
  providerChannelId: string | undefined,
  requestedModel: string,
  requestedResolution?: string,
  clientPlatform?: ImageInput['clientPlatform'],
) {
  const providers = await listImageProviders(prisma);
  const compatible = providers.filter((candidate) => {
    const model = requestedModel.trim() || candidate.defaultModel?.trim() || '';
    if (clientPlatform === 'tablet'
      && candidate.kind === 'XAIS'
      && imageCapabilityForModel(model, requestedResolution) === 'IMAGE_GPT_1K') {
      return false;
    }
    return model
      ? providerSupportsImageModel(candidate, model, requestedResolution)
      : candidate.capabilities.includes('IMAGE');
  });
  const selected = providerChannelId
    ? providers.find((candidate) => candidate.id === providerChannelId)
    : compatible[0];
  if (!selected) {
    throw new CloudAiError(
      'provider_unavailable',
      providerChannelId ? '所选生图渠道不可用或已被停用' : '当前没有可用的生图渠道',
      503,
    );
  }
  const effectiveModel = requestedModel.trim() || selected.defaultModel?.trim() || '';
  if (effectiveModel && !providerSupportsImageModel(selected, effectiveModel, requestedResolution)) {
    throw new CloudAiError(
      'provider_model_family_mismatch',
      '所选生图模型与该渠道启用的模型家族不匹配',
      400,
    );
  }
  return [selected, ...compatible.filter((candidate) => candidate.id !== selected.id)];
}

export function isImageProviderFailoverStatus(status: number) {
  return [401, 402, 403, 404, 405, 408, 425, 429].includes(status) || status >= 500 && status <= 599;
}

export const isTabletImageProviderFailoverStatus = isImageProviderFailoverStatus;

function imageConnectionFailedBeforeSubmit(error: unknown) {
  return error instanceof UpstreamImageError && error.status === 0 && canRetrySingleAgentProvider(error.cause);
}

function imageProviderCanFailOver(error: unknown) {
  const eligible = error instanceof ImageTaskRecoveryRequiredError ? exhaustedImageReads(error)
    : error instanceof ImageTaskTerminalFailureError ? ['failed', 'failure', 'error'].includes(error.taskState)
    : error instanceof UpstreamImageError && (isImageProviderFailoverStatus(error.status) || imageConnectionFailedBeforeSubmit(error));
  if (!eligible) return false;
  const diagnostic = buildFailureDiagnostic(error, { stage: 'image_generation' });
  if (['PROVIDER_CONTENT_REJECTED', 'PROVIDER_PROMPT_TOO_LONG', 'PROVIDER_IMAGE_URL_BLOCKED'].includes(diagnostic.code)) return false;
  const cause = error instanceof Error ? error.cause : undefined;
  const response = error instanceof UpstreamImageError ? error.responseValue : undefined;
  const message = [error instanceof Error ? error.message : '', cause instanceof Error ? cause.message : '',
    getFailure(response)].join(' ');
  return !/content[_ ]policy|moderation|safety[_ ]system|sensitive content|安全审核|敏感内容|违规内容|审核不通过/i.test(message);
}

export function chooseProviderForCapability<T extends Pick<AiProviderChannel, 'capabilities'>>(
  providers: T[],
  capability: AiCapability,
) {
  const eligible = capability === 'LLM'
    ? providers
    : providers.filter((provider) => !provider.capabilities.includes('LLM'));
  return eligible[0];
}

export function resolveImageModel(
  provider: Pick<AiProviderChannel, 'defaultModel' | 'kind'>,
  requestedModel: string,
  hasInputImages = false,
) {
  const requested = requestedModel.trim();
  if (requested) {
    if (provider.kind === 'NEW_API') return resolveNewApiImageModel(requested);
    if (provider.kind === 'BIGMODEL') return resolveBigmodelImageModel(requested);
    if (provider.kind === 'MIKOTO') return resolveMikotoImageModel(requested);
    if (provider.kind === 'USELG') return resolveUselgImageModel(requested, hasInputImages);
    return requested;
  }
  const configured = provider.defaultModel?.trim();
  if (configured) {
    if (provider.kind === 'NEW_API') return resolveNewApiImageModel(configured);
    if (provider.kind === 'BIGMODEL') return resolveBigmodelImageModel(configured);
    if (provider.kind === 'MIKOTO') return resolveMikotoImageModel(configured);
    if (provider.kind === 'USELG') return resolveUselgImageModel(configured, hasInputImages);
    return configured;
  }
  throw new CloudAiError('provider_model_missing', '生图请求和渠道都没有配置模型', 503);
}

function upstreamHeaders(secrets: ProviderSecrets, extraHeaders?: Record<string, string>) {
  const headers = new Headers({
    accept: 'application/json, text/plain, */*',
    authorization: `Bearer ${secrets.apiKey}`,
    'content-type': 'application/json',
    'user-agent': 'Inspiration-Wallet-Server/1',
  });
  for (const [name, value] of Object.entries(secrets.headers)) headers.set(name, value);
  for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
  return headers;
}

export function resolveXaisPublicImageModel(model: string, resolution?: string) {
  const trimmed = model.trim();
  const token = imageModelToken(trimmed);
  const suffix = String(resolution || '').trim().toLowerCase() === '4k' ? '4K' : '2K';
  if (isNanoBananaProModelToken(token)) return `Xais Nano Pro_${suffix}`;
  if (token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')
    || token.includes('xaisnano2')
    || token.includes('nano2')) {
    return `Xais Nano2_${suffix}`;
  }
  if (token.includes('gptimage2') || token.includes('image2') || token.includes('img2')) {
    return `Xais Img2_${suffix}`;
  }
  return trimmed;
}

function providerRequestUrl(provider: Pick<AiProviderChannel, 'baseUrl'>, pathOrUrl: string) {
  if (!/^https?:\/\//i.test(pathOrUrl)) return providerEndpoint(provider.baseUrl, pathOrUrl);
  const base = new URL(provider.baseUrl);
  const target = new URL(pathOrUrl);
  if (target.origin !== base.origin) {
    throw new UpstreamImageError(502, 'Upstream task URL changed origin unexpectedly');
  }
  return target.toString();
}

export function normalizeUselgImageStatusUrl(
  provider: Pick<AiProviderChannel, 'baseUrl'>,
  statusUrl: string,
  taskId: string,
) {
  let target: URL;
  try {
    target = new URL(providerRequestUrl(provider, statusUrl));
  } catch {
    // Keep the original value so providerRequest performs the existing URL
    // validation and reports the same error when the poll is attempted.
    return statusUrl;
  }
  const providerOrigin = new URL(provider.baseUrl).origin;
  const expectedPath = `/v1/images/tasks/${encodeURIComponent(taskId)}`;
  if (
    target.origin !== providerOrigin
    || target.pathname !== expectedPath
    || target.searchParams.has('view')
  ) {
    return statusUrl;
  }

  target.searchParams.append('view', 'summary');
  return /^https?:\/\//i.test(statusUrl)
    ? target.toString()
    : `${target.pathname}${target.search}${target.hash}`;
}

function providerDiagnosticTarget(
  provider: Pick<AiProviderChannel, 'baseUrl'>,
  pathOrUrl: string,
) {
  try {
    return providerRequestUrl(provider, pathOrUrl);
  } catch {
    // Diagnostics must never change the request result. The real request path
    // still performs its normal URL validation and reports the original error.
    return pathOrUrl;
  }
}

export function parseProviderResponse(text: string): ParsedProviderValue {
  let firstContentIndex = 0;
  while (firstContentIndex < text.length && /\s/.test(text[firstContentIndex]!)) {
    firstContentIndex += 1;
  }
  if (firstContentIndex === text.length) return { value: null, parseType: 'empty' };

  const firstCharacter = text[firstContentIndex]!;
  let jsonParseAttempted = false;
  if (firstCharacter === '{' || firstCharacter === '[' || firstCharacter === '"'
    || firstCharacter === '-' || /[0-9tfn]/.test(firstCharacter)) {
    jsonParseAttempted = true;
    try {
      // JSON.parse accepts ordinary surrounding JSON whitespace. Passing the
      // original string avoids copying a large inline image via trim().
      return { value: JSON.parse(text) as unknown, parseType: 'json' };
    } catch {
      // A leading BOM is JSON whitespace to our detector but not to JSON.parse.
      if (firstContentIndex > 0) {
        try {
          return {
            value: JSON.parse(text.slice(firstContentIndex)) as unknown,
            parseType: 'json',
          };
        } catch { /* fall through */ }
      }
    }
  }

  // Only reach the SSE scan after a JSON fast-path failed (or when the body
  // did not look like JSON), so successful multi-megabyte JSON is not scanned
  // by an unrelated line-oriented regular expression.
  const eventValues = Array.from(text.matchAll(/^data:\s*(.+)$/gmi))
    .map((match) => match[1]?.trim())
    .filter((value): value is string => Boolean(value && value !== '[DONE]'));
  if (eventValues.length) {
    return { value: eventValues.map((value) => {
      try { return JSON.parse(value) as unknown; } catch { return value; }
    }), parseType: 'sse' };
  }

  if (!jsonParseAttempted) {
    try { return { value: JSON.parse(text) as unknown, parseType: 'json' }; } catch { /* fall through */ }
  }
  return { value: text.trim(), parseType: 'text' };
}

export function parseProviderValue(text: string): unknown {
  return parseProviderResponse(text).value;
}

function isAmbiguousImageTaskSubmitError(error: unknown): error is UpstreamImageError {
  return error instanceof UpstreamImageError
    && !imageConnectionFailedBeforeSubmit(error)
    && (error.status === 0 || [502, 503, 504].includes(error.status));
}

type ProviderResponseTimeoutPhase = 'response_body' | 'response_body_idle';

class ProviderResponseTimeoutError extends Error {
  readonly code = 'IMAGE_PROVIDER_RESPONSE_TIMEOUT';

  constructor(timeoutMs: number, public readonly phase?: ProviderResponseTimeoutPhase) {
    super(`Provider response exceeded the ${timeoutMs}ms deadline`);
    this.name = 'ProviderResponseTimeoutError';
  }
}

class ProviderResponseSizeLimitError extends Error {
  readonly code = 'IMAGE_PROVIDER_RESPONSE_SIZE_LIMIT';

  constructor() {
    super('Provider response exceeds the byte limit');
    this.name = 'ProviderResponseSizeLimitError';
  }
}

async function readProviderResponseText(
  response: Response,
  waitForDeadline: <T>(operation: Promise<T>) => Promise<T>,
  setActiveReader: (
    reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  ) => void,
  maxResponseBytes?: number,
  onProgress?: (bytesReceived: number) => void,
) {
  if (!response.body) return '';
  if (maxResponseBytes !== undefined && !response.headers.has('content-encoding')) {
    const declaredLength = response.headers.get('content-length');
    if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxResponseBytes) {
      const error = new ProviderResponseSizeLimitError();
      void response.body.cancel(error).catch(() => {});
      throw error;
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let responseBytes = 0;
  setActiveReader(reader);
  try {
    while (true) {
      const { done, value } = await waitForDeadline(reader.read());
      if (done) break;
      if (value.byteLength > 0 && (maxResponseBytes !== undefined || onProgress)) {
        responseBytes += value.byteLength;
        onProgress?.(responseBytes);
        if (maxResponseBytes !== undefined && responseBytes > maxResponseBytes) {
          const error = new ProviderResponseSizeLimitError();
          void reader.cancel(error).catch(() => {});
          throw error;
        }
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    setActiveReader(undefined);
    try {
      reader.releaseLock();
    } catch {
      // A deadline cancellation may still be settling the active read. The
      // cancellation owns the reader until that operation has completed.
    }
  }
}

type ProviderRequestOptions = {
  maxResponseBytes?: number;
  responseBodyTimeoutMs?: number;
  responseBodyIdleTimeoutMs?: number;
  onResponseBodyProgress?: (bytesReceived: number) => void;
};

export async function providerRequest(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  path: string,
  body?: unknown,
  timeoutOverrideMs?: number,
  extraHeaders?: Record<string, string>,
  onResponseStatus?: (status: number, headers: Headers) => void,
  diagnosticScope?: ImageResponseDiagnosticScope,
  dispatcher?: Agent,
  options?: ProviderRequestOptions,
) {
  const { maxResponseBytes, responseBodyTimeoutMs, responseBodyIdleTimeoutMs, onResponseBodyProgress } = options ?? {};
  if (maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 0)) {
    throw new RangeError('Provider response byte limit must be a nonnegative safe integer');
  }
  if ([responseBodyTimeoutMs, responseBodyIdleTimeoutMs].some(value => value !== undefined
    && (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647))) {
    throw new RangeError('Provider response body timeouts must be positive timer durations');
  }
  const controller = new AbortController();
  const timeoutMs = timeoutOverrideMs ?? (/(?:video|workerTask)/i.test(path) ? 10 * 60_000 : 4 * 60_000);
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let rejectDeadline: (error: ProviderResponseTimeoutError) => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const waitForDeadline = <T>(operation: Promise<T>) => Promise.race([operation, deadline]);
  const expire = (duration: number, phase?: ProviderResponseTimeoutPhase) => {
    if (controller.signal.aborted) return;
    if (diagnosticScope) diagnosticScope.timeoutTriggered = true;
    const error = new ProviderResponseTimeoutError(duration, phase);
    rejectDeadline(error);
    controller.abort(error);
    if (activeReader) {
      const reader = activeReader;
      activeReader = undefined;
      void reader.cancel(error).finally(() => {
        try {
          reader.releaseLock();
        } catch {
          // The stream implementation may have released the lock on abort.
        }
      }).catch(() => {
        // The controller abort above is the second best-effort cancellation
        // path. The explicit deadline rejection must not wait on either one.
      });
    }
  };
  let timeout = setTimeout(() => expire(timeoutMs), timeoutMs);
  let bodyIdleTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = providerRequestUrl(provider, path);
    const requestDispatcher = dispatcher ?? (
      provider.kind === 'MINIMAX' && isMetasoMiniMax(url) ? metasoMiniMaxDispatcher : undefined
    );
    const response = await waitForDeadline(fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: upstreamHeaders(secrets, extraHeaders),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(requestDispatcher ? { dispatcher: requestDispatcher } : {}),
      redirect: 'error',
      signal: controller.signal,
    }));
    if (diagnosticScope) markImageResponseHeaders(diagnosticScope, response);
    onResponseStatus?.(response.status, response.headers);
    if (response.ok && responseBodyTimeoutMs !== undefined) {
      clearTimeout(timeout);
      timeout = setTimeout(() => expire(responseBodyTimeoutMs, 'response_body'), responseBodyTimeoutMs);
    }
    const resetBodyIdleTimeout = response.ok && responseBodyIdleTimeoutMs !== undefined ? () => {
      clearTimeout(bodyIdleTimeout);
      bodyIdleTimeout = setTimeout(() => expire(responseBodyIdleTimeoutMs, 'response_body_idle'), responseBodyIdleTimeoutMs);
    } : undefined;
    resetBodyIdleTimeout?.();
    const bodyProgress = response.ok && (resetBodyIdleTimeout || onResponseBodyProgress) ? (bytesReceived: number) => {
      resetBodyIdleTimeout?.();
      try { onResponseBodyProgress?.(bytesReceived); }
      catch { /* Diagnostic callbacks must not interrupt response delivery. */ }
    } : undefined;
    const bodyStartedAt = performance.now();
    const text = await readProviderResponseText(
      response,
      waitForDeadline,
      reader => { activeReader = reader; },
      maxResponseBytes,
      bodyProgress,
    );
    clearTimeout(bodyIdleTimeout);
    if (diagnosticScope) markImageResponseBodyComplete(diagnosticScope, text, bodyStartedAt);
    const parseStartedAt = performance.now();
    const parsed = parseProviderResponse(text);
    if (diagnosticScope) markImageResponseParseComplete(diagnosticScope, parsed, parseStartedAt);
    if (!response.ok) {
      throw Object.assign(new UpstreamImageError(
        response.status,
        upstreamErrorMessage(response.status, text),
        parsed.value,
      ), { retryAfterMs: parseImageRetryAfter(response.headers.get('retry-after')) });
    }
    return withImagePollHint(parsed.value, response.headers.get('retry-after'));
  } catch (error) {
    if (error instanceof UpstreamImageError) throw error;
    if (error instanceof ProviderResponseSizeLimitError) controller.abort(error);
    throw new UpstreamImageError(
      0,
      error instanceof Error ? error.message : String(error),
      undefined,
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
    clearTimeout(bodyIdleTimeout);
  }
}

const IMAGE_DATA_URL_PREFIX = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i;
const RAW_IMAGE_BASE64_CONTEXT_KEYS = new Set([
  'data',
  'base64',
  'b64_json',
  'image_base64',
  'inlinedata',
  'inline_data',
]);
const EXPLICIT_IMAGE_BASE64_CONTEXT_KEYS = new Set([
  'base64',
  'b64_json',
  'image_base64',
]);
const INLINE_IMAGE_PAYLOAD_KEYS = new Set([
  'data',
  'base64',
  'b64_json',
  'image_base64',
  'inlinedata',
  'inline_data',
]);

function rawImageBase64Prefix(value: string) {
  let prefix = '';
  for (let index = 0; index < value.length && prefix.length < 12; index += 1) {
    const character = value[index]!;
    if (!/\s/.test(character)) prefix += character;
  }
  return prefix;
}

function looksLikeRawImageBase64(value: string) {
  if (value.length < 32) return false;
  return /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/.test(rawImageBase64Prefix(value));
}

function rawImageBase64Mime(value: string) {
  const prefix = rawImageBase64Prefix(value);
  if (prefix.startsWith('/9j/')) return 'image/jpeg';
  if (prefix.startsWith('R0lGOD')) return 'image/gif';
  if (prefix.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

function appendImageString(value: string, output: string[], contextKey: string) {
  if (/^(?:error|err|errors|message|msg|detail|fail_reason|failure_reason|error_message|stack|trace|debug|prompt|negative_prompt)$/i.test(contextKey)) return;
  if (IMAGE_DATA_URL_PREFIX.test(value)) {
    output.push(value);
    return;
  }
  const normalizedContextKey = contextKey.toLowerCase();
  // Structured image URLs are values, not prose. Preserve their full path and
  // query (including parentheses/trailing punctuation in valid signed tokens).
  if (['url', 'signed_url', 'download_url'].includes(normalizedContextKey) && /^https?:\/\//i.test(value)) {
    if (!isUselgTaskControlUrl(value)) output.push(value.trim());
    return;
  }

  if (value && EXPLICIT_IMAGE_BASE64_CONTEXT_KEYS.has(normalizedContextKey)) {
    output.push(`data:${rawImageBase64Mime(value)};base64,${value}`);
    return;
  }
  if (looksLikeRawImageBase64(value)) {
    if (RAW_IMAGE_BASE64_CONTEXT_KEYS.has(normalizedContextKey)
      || /(?:image|result|output|data|base64|source)/i.test(normalizedContextKey)) {
      output.push(`data:${rawImageBase64Mime(value)};base64,${value}`);
    }
    return;
  }
  const dataUrls = value.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=]+/g);
  if (dataUrls) output.push(...dataUrls);
  output.push(...Array.from(value.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)).map((match) => match[1] ?? ''));
  const urls = value.match(/https?:\/\/[^\s"'<>)}\]]+/gi);
  if (urls) {
    output.push(...urls
      .map((url) => url.replace(/[.,;，。；]+$/g, ''))
      .filter((url) => !isUselgTaskControlUrl(url)));
  }
}

const IMAGE_ASSET_URL_KEYS = new Set(['url', 'signed_url', 'download_url']);

function appendInlineImage(
  record: Record<string, unknown>, output: string[],
  aliases: Map<string, string>, preferUrls = false,
) {
  const inlineMime = record.mime_type ?? record.mimeType ?? record.media_type ?? record.mediaType;
  const inlineData = record.data
    ?? record.base64
    ?? record.b64_json
    ?? record.image_base64
    ?? record.inlineData
    ?? record.inline_data;
  const explicitBytes = record.b64_json ?? record.image_base64 ?? record.base64;
  const bytes = typeof inlineMime === 'string' && inlineMime.startsWith('image/') && typeof inlineData === 'string'
    ? inlineData : typeof explicitBytes === 'string' ? explicitBytes : '';
  if (!bytes) return false;
  const inlineSource = IMAGE_DATA_URL_PREFIX.test(bytes) ? bytes
    : `data:${typeof inlineMime === 'string' && inlineMime.startsWith('image/') ? inlineMime : rawImageBase64Mime(bytes)};base64,${bytes}`;
  const urls = ['signed_url', 'download_url', 'url'].flatMap(key => {
    const value = record[key];
    return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? [value.trim()] : [];
  });
  // A descriptor's bytes and URLs are alternate representations of one asset.
  // Remember aliases across the envelope too: its normalized assets/raw fields
  // can repeat the same URL outside this descriptor.
  const source = preferUrls && urls.length ? urls[0]! : inlineSource;
  for (const url of urls) aliases.set(url, source);
  output.push(source);
  return true;
}

export function collectImageStrings(value: unknown, output: string[] = [], contextKey = '', preferUrls = false): string[] {
  const aliases = new Map<string, string>();
  const firstCollected = output.length;
  const visited = new Set<object>();
  const stack: Array<{ nested: unknown; contextKey: string }> = [{ nested: value, contextKey }];
  while (stack.length) {
    const current = stack.pop()!;
    if (!current.nested) continue;
    if (typeof current.nested === 'string') {
      appendImageString(current.nested, output, current.contextKey);
      continue;
    }
    if (typeof current.nested !== 'object' || visited.has(current.nested)) continue;
    visited.add(current.nested);
    if (Array.isArray(current.nested)) {
      for (let index = current.nested.length - 1; index >= 0; index -= 1) {
        stack.push({ nested: current.nested[index], contextKey: current.contextKey });
      }
      continue;
    }
    const record = current.nested as Record<string, unknown>;
    const hasInlineImage = appendInlineImage(record, output, aliases, preferUrls);
    const keys = Object.keys(record);
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const key = keys[index]!;
      const normalized = key.toLowerCase();
      if (hasInlineImage && (INLINE_IMAGE_PAYLOAD_KEYS.has(normalized) || IMAGE_ASSET_URL_KEYS.has(normalized))) continue;
      stack.push({ nested: record[key], contextKey: normalized });
    }
  }
  for (let index = firstCollected; index < output.length; index += 1) {
    const source = output[index]!;
    if (/^https?:\/\//i.test(source)) output[index] = aliases.get(source.trim()) ?? source;
  }
  return output;
}

function normalizeCollectedImageString(value: string) {
  if (!value) return '';
  if (IMAGE_DATA_URL_PREFIX.test(value) && !/\s/.test(value[value.length - 1]!)) return value;
  return value.trim();
}

export function collectProviderModelIds(value: unknown) {
  if (!value || typeof value !== 'object') return [];
  const root = value as Record<string, unknown>;
  const data: unknown = root.data ?? root.models;
  if (!Array.isArray(data)) return [];
  return Array.from(new Set(data.map((item: unknown) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return null;
    const record = item as Record<string, unknown>;
    const id = record.id ?? record.name ?? record.model ?? record.model_id;
    return typeof id === 'string' ? id.replace(/^models\//, '') : null;
  }).filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map((id) => id.trim())))
    .slice(0, 200);
}

function publicWalletImageProviderKind(provider: Pick<AiProviderChannel, 'kind'>) {
  // USELG is an internal routing channel. The desktop client only needs the
  // existing OpenAI-compatible protocol hint plus providerChannelId.
  return provider.kind === 'USELG' ? 'NEW_API' as const : provider.kind;
}

export function buildWalletCatalogMetadata(
  publicModels: Array<{
    id: string;
    displayName: string;
    modality: string;
    aliases: string[];
    capabilities: Record<string, unknown>;
  }>,
  channels: Array<{ models: string[] }>,
  videoChannels: Array<{ models: string[] }>,
) {
  const defaultImageModel = publicModels.find(model => (
    model.modality === 'image' && channels.some(channel => channel.models.includes(model.id))
  ))?.id ?? publicModels.find(model => model.modality === 'image')?.id ?? null;
  const defaultVideoModel = publicModels.find(model => (
    model.modality === 'video' && videoChannels.some(channel => channel.models.includes(model.id))
  ))?.id ?? publicModels.find(model => model.modality === 'video')?.id ?? null;
  const defaultAudioModel = publicModels.find(model => model.modality === 'audio')?.id ?? null;
  const catalog = publicModels.map(model => ({
    id: model.id,
    displayName: model.displayName,
    modality: model.modality,
    aliases: model.aliases,
    capabilities: model.capabilities,
    enabled: true,
    visible: true,
    isDefault: model.id === (model.modality === 'image' ? defaultImageModel : model.modality === 'audio' ? defaultAudioModel : defaultVideoModel),
  }));
  return {
    defaultImageModel,
    defaultVideoModel,
    catalog,
    capabilities: Object.fromEntries(catalog.map(model => [model.id, model.capabilities])),
  };
}

export async function listWalletImageModels(
  prisma: PrismaClient,
) {
  await ensureAiCatalogSeeded(prisma);
  const [legacyImageProviders, legacyVideoProviders, pricing, publicCatalog, routes] = await Promise.all([
    listImageProviders(prisma),
    listVideoProviders(prisma),
    buildClientPricingProjection(prisma),
    catalogDelegateAvailable(prisma) ? getPublicAiCatalog(prisma) : null,
    catalogDelegateAvailable(prisma) ? prisma.aiModelRoute.findMany({
      where: { enabled: true, upstreamAvailable: true },
      select: {
        enabled: true,
        upstreamAvailable: true,
        healthStatus: true,
        channelId: true,
        channel: true,
        upstreamModelId: true,
        adapterKey: true,
        metadata: true,
        capabilitiesOverride: true,
        canonicalModel: {
          select: {
            canonicalModelKey: true,
            displayName: true,
            enabled: true,
            visible: true,
            status: true,
            modality: true,
            routingMode: true,
            capabilities: true,
          },
        },
      },
    }) : [],
  ]);
  const managedImageProviders = routes.flatMap(route => (
    route.canonicalModel?.routingMode === 'MANAGED'
      && route.canonicalModel.modality === 'image'
      && route.channel?.status === 'ACTIVE'
      ? [route.channel]
      : []
  ));
  const managedVideoProviders = routes.flatMap(route => (
    route.canonicalModel?.routingMode === 'MANAGED'
      && route.canonicalModel.modality === 'video'
      && route.channel?.status === 'ACTIVE'
      ? [route.channel]
      : []
  ));
  const providers = Array.from(new Map(
    [...managedImageProviders, ...legacyImageProviders].map(provider => [provider.id, provider]),
  ).values());
  const videoProviders = Array.from(new Map(
    [...managedVideoProviders, ...legacyVideoProviders].map(provider => [provider.id, provider]),
  ).values());
  const audioRoutes = routes.filter(route => route.canonicalModel?.modality === 'audio'
    && route.channel?.status === 'ACTIVE'
    && routeCanReceiveTraffic(route));
  if (!providers.length && !videoProviders.length && !audioRoutes.length) {
    throw new CloudAiError('provider_unavailable', '当前没有可用的生图渠道', 503);
  }
  const gifRoutes = routes.filter(route => {
    const model = route.canonicalModel;
    const managed = model?.routingMode === 'MANAGED';
    return model?.modality === 'image'
      && routeCanReceiveTraffic(route) && gifImageRouteSupportsRequest(route, model.capabilities, managed)
      && imageRouteSupportsRequest(route, model.canonicalModelKey, undefined, undefined, managed);
  });
  const gifModelIds = new Set(gifRoutes.map(route => route.canonicalModel!.canonicalModelKey));
  const gifChannelModels = new Set(gifRoutes.map(route => `${route.channelId}:${route.canonicalModel!.canonicalModelKey}`));
  const publicModels = (publicCatalog?.models ?? []).filter(model => (
    model.modality === 'image' || model.modality === 'video' || model.modality === 'audio'
  )).map(model => model.modality !== 'image' ? model : ({
    ...model, capabilities: projectGifFormat(model.capabilities, gifModelIds.has(model.id)),
  }));
  const publicKeys = new Set(publicModels.map(model => `${model.modality}:${model.id}`));
  const aliasMap = new Map(publicModels.flatMap(model => model.aliases.map(alias => ([
    `${model.modality}:${catalogAliasKey(alias)}`,
    model,
  ] as const))));
  const canonicalForUpstream = (provider: AiProviderChannel, upstreamModelId: string, modality: 'image' | 'video') => {
    const explicit = explicitCanonicalModelKey(modality, upstreamModelId, provider.capabilities);
    if (explicit && publicKeys.has(`${modality}:${explicit}`)) return explicit;
    const aliased = aliasMap.get(`${modality}:${catalogAliasKey(upstreamModelId)}`);
    return aliased?.id ?? null;
  };
  const providerById = new Map([...providers, ...videoProviders].map(provider => [provider.id, provider]));
  const routeMatchesChannelCapability = (route: typeof routes[number], modality: 'image' | 'video') => {
    if (!route.channelId || !route.canonicalModel) return false;
    const channel = providerById.get(route.channelId);
    if (!channel) return false;
    return modality === 'image'
      ? imageRouteSupportsRequest(
        { channel, capabilitiesOverride: route.capabilitiesOverride },
        route.canonicalModel.canonicalModelKey,
        undefined,
        undefined,
        route.canonicalModel.routingMode === 'MANAGED',
      )
      : videoRouteSupportsRequest(
        { channel, capabilitiesOverride: route.capabilitiesOverride },
        route.canonicalModel.canonicalModelKey,
        undefined,
        undefined,
        route.canonicalModel.routingMode === 'MANAGED',
      );
  };
  const routeModelsForChannel = (channelId: string, modality: 'image' | 'video') => routes
    .filter(route => route.channelId === channelId
      && route.canonicalModel !== null
      && route.canonicalModel.modality === modality
      && route.canonicalModel.enabled
      && route.canonicalModel.visible
      && route.canonicalModel.status === 'PUBLISHED'
      && routeMatchesChannelCapability(route, modality))
    .map(route => route.canonicalModel!.canonicalModelKey);
  const modelCapabilitiesForChannel = (channelId: string, modality: 'image' | 'video') => Object.fromEntries(routes
    .filter(route => route.channelId === channelId
      && route.canonicalModel !== null
      && route.canonicalModel.modality === modality
      && route.canonicalModel.enabled
      && route.canonicalModel.visible
      && route.canonicalModel.status === 'PUBLISHED'
      && routeMatchesChannelCapability(route, modality))
    .map(route => {
      const model = route.canonicalModel!;
      const capabilities = normalizePublicModelCapabilities(withGptImage2DimensionCapabilities(
        route.capabilitiesOverride ?? model.capabilities, model.canonicalModelKey, model.displayName, route.upstreamModelId,
      ));
      return [model.canonicalModelKey, modality === 'image'
        ? projectGifFormat(capabilities, gifChannelModels.has(`${channelId}:${model.canonicalModelKey}`))
        : capabilities];
    }));
  const channels = await Promise.all(providers.map(async (provider) => {
    try {
      await assertPublicProviderUrl(provider.baseUrl);
      const secrets = decryptProviderSecrets(provider.encryptedSecrets);
      const value = provider.kind === 'BIGMODEL'
        ? undefined
        : await providerRequest(provider, secrets, '/v1/models', undefined, 15_000);
      const upstreamModels = provider.kind === 'BIGMODEL'
        ? bigmodelConfiguredImageModels(provider)
        : provider.kind === 'USELG'
          ? uselgConfiguredImageModels(provider, collectProviderModelIds(value))
          : filterProviderImageModels(provider, collectProviderModelIds(value));
      const models = Array.from(new Set([
        ...routeModelsForChannel(provider.id, 'image'),
        ...upstreamModels.map(model => canonicalForUpstream(provider, model, 'image')).filter((model): model is string => Boolean(model)),
      ]));
      const defaultModel = provider.defaultModel
        && providerSupportsImageModel(provider, provider.defaultModel)
        ? canonicalForUpstream(provider, provider.defaultModel, 'image')
        : null;
      return {
        id: provider.id,
        name: provider.name,
        provider: publicWalletImageProviderKind(provider),
        defaultModel,
        models,
        capabilities: provider.capabilities,
        modelCapabilities: modelCapabilitiesForChannel(provider.id, 'image'),
        error: null,
      };
    } catch (error) {
      // Discovery health must not erase administrator-configured public SKUs.
      // These helpers already enforce enabled/published/visible and route
      // compatibility. Deliberately do not resurrect IDs from old responses.
      const configured = configuredCatalogFallback(
        routeModelsForChannel(provider.id, 'image'),
        modelCapabilitiesForChannel(provider.id, 'image'),
        provider.defaultModel
          ? canonicalForUpstream(provider, provider.defaultModel, 'image')
          : null,
      );
      return {
        id: provider.id,
        name: provider.name,
        provider: publicWalletImageProviderKind(provider),
        ...configured,
        capabilities: provider.capabilities,
        // Keep health error visible; generation still performs route checks.
        error: error instanceof Error ? error.message.slice(0, 800) : '读取模型失败',
      };
    }
  }));
  const firstAvailable = channels.find((channel) => !channel.error && channel.models.length > 0)
    ?? channels.find(channel => !channel.error)
    ?? channels[0];
  const videoChannels = videoProviders.map((provider) => ({
    id: provider.id,
    name: provider.name,
    provider: provider.kind,
    defaultModel: provider.defaultModel,
    models: Array.from(new Set([
      ...routeModelsForChannel(provider.id, 'video'),
      ...(provider.defaultModel
        ? [canonicalForUpstream(provider, provider.defaultModel, 'video')].filter((model): model is string => Boolean(model))
        : []),
    ])),
    capabilities: provider.capabilities,
    modelCapabilities: modelCapabilitiesForChannel(provider.id, 'video'),
    error: null,
  }));
  const availableModelIds = new Set([
    ...channels.flatMap(channel => channel.models),
    ...videoChannels.flatMap(channel => channel.models),
    ...audioRoutes.map(route => route.canonicalModel!.canonicalModelKey),
  ]);
  const catalogMetadata = buildWalletCatalogMetadata(
    publicModels.filter(model => availableModelIds.has(model.id)),
    channels,
    videoChannels,
  );
  return {
    provider: firstAvailable?.provider ?? videoProviders[0]?.kind ?? publicWalletImageProviderKind(audioRoutes[0]!.channel!),
    defaultModel: firstAvailable?.defaultModel ?? catalogMetadata.defaultImageModel,
    defaultImageModel: catalogMetadata.defaultImageModel,
    defaultVideoModel: catalogMetadata.defaultVideoModel,
    models: Array.from(new Set(channels.flatMap((channel) => channel.models))),
    catalog: catalogMetadata.catalog,
    capabilities: catalogMetadata.capabilities,
    channels,
    videoChannels,
    pricing,
  };
}

function bigmodelHeaders(secrets: ProviderSecrets, extraHeaders?: Record<string, string>) {
  const headers = new Headers({
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'user-agent': 'Inspiration-Wallet-Server/1',
  });
  for (const [name, value] of Object.entries(secrets.headers)) headers.set(name, value);
  for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
  // Bigmodel's native Gemini endpoint uses the Google-style API key header.
  headers.set('x-goog-api-key', secrets.apiKey);
  return headers;
}

export async function bigmodelRequest(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  timeoutOverrideMs?: number,
  diagnosticScope?: ImageResponseDiagnosticScope,
  options?: Pick<ProviderRequestOptions, 'maxResponseBytes'>,
) {
  if (options?.maxResponseBytes !== undefined && (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 0)) {
    throw new RangeError('Provider response byte limit must be a nonnegative safe integer');
  }
  const controller = new AbortController();
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const timeout = setTimeout(
    () => {
      if (diagnosticScope) diagnosticScope.timeoutTriggered = true;
      controller.abort();
      void activeReader?.cancel(controller.signal.reason).catch(() => {});
    },
    timeoutOverrideMs ?? IMAGE_GENERATION_TIMEOUT_MS,
  );
  try {
    const requestUrl = providerRequestUrl(provider, path);
    const method = body === undefined ? 'GET' : 'POST';
    const headers = bigmodelHeaders(secrets, extraHeaders);
    let serializedBody: string | undefined;
    if (body !== undefined) {
      const serializeStartedAt = performance.now();
      serializedBody = JSON.stringify(body);
      const serializeCompletedAt = performance.now();
      if (provider.kind === 'USELG' && diagnosticScope?.identity.phase === 'generate') {
        markImageRequestPayloadReady(
          diagnosticScope,
          Buffer.byteLength(serializedBody ?? '', 'utf8'),
          serializeStartedAt,
          serializeCompletedAt,
        );
      }
    }
    const requestInit = {
      method,
      headers,
      ...(body === undefined ? {} : { body: serializedBody }),
      redirect: 'error',
      signal: controller.signal,
      // Node's default Undici dispatcher stops waiting for response headers
      // after 300 seconds. Gemini image generation can legitimately exceed
      // that, so keep the transport timeout aligned with our 15-minute job
      // deadline without changing fetch behavior for ordinary API calls.
      dispatcher: longImageRequestDispatcher,
    } as RequestInit & { dispatcher: Agent };
    if (provider.kind === 'USELG' && diagnosticScope?.identity.phase === 'generate') {
      markImageFetchStarted(diagnosticScope);
    }
    const response = await fetch(requestUrl, requestInit);
    if (diagnosticScope) markImageResponseHeaders(diagnosticScope, response);
    const bodyStartedAt = performance.now();
    const text = options?.maxResponseBytes === undefined ? await response.text()
      : await readProviderResponseText(response, operation => operation, reader => { activeReader = reader; }, options.maxResponseBytes);
    controller.signal.throwIfAborted();
    if (diagnosticScope) markImageResponseBodyComplete(diagnosticScope, text, bodyStartedAt);
    const parseStartedAt = performance.now();
    const parsed = parseProviderResponse(text);
    if (diagnosticScope) markImageResponseParseComplete(diagnosticScope, parsed, parseStartedAt);
    if (!response.ok) {
      throw Object.assign(new UpstreamImageError(
        response.status,
        upstreamErrorMessage(response.status, text),
        parsed.value,
      ), { retryAfterMs: parseImageRetryAfter(response.headers.get('retry-after')) });
    }
    return withImagePollHint(parsed.value, response.headers.get('retry-after'));
  } catch (error) {
    // A complete response has already begun. A local size rejection must be
    // terminal, never a status-0 transport failure that can re-submit generation.
    if (error instanceof ProviderResponseSizeLimitError || error instanceof UpstreamImageError) throw error;
    throw new UpstreamImageError(
      0,
      error instanceof Error ? error.message : String(error),
      undefined,
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
  }
}

export function resolveBigmodelImageModel(model: string) {
  const trimmed = model.trim();
  const token = imageModelToken(trimmed);
  if (token.includes('gptimage2') || token.includes('image2') || token.includes('img2')) {
    return 'gpt-image-2';
  }
  if (isNanoBananaProModelToken(token)) {
    return 'gemini-3-pro-image-preview';
  }
  if (token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')) {
    return 'gemini-3.1-flash-image-preview';
  }
  return trimmed;
}

/** Mikoto exposes Gemini image models through its native Gemini endpoint. */
export function resolveMikotoImageModel(model: string) {
  const trimmed = model.trim();
  const token = imageModelToken(trimmed);
  if (isNanoBananaProModelToken(token)) return 'gemini-3-pro-image-preview';
  if (token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')) {
    return 'gemini-3.1-flash-image-preview';
  }
  if (token.includes('gptimage2') || token.includes('image2') || token.includes('img2')) {
    return 'gpt-image-2';
  }
  return trimmed;
}

export function resolveUselgImageModel(model: string, hasInputImages = false) {
  const trimmed = model.trim();
  const token = imageModelToken(trimmed);
  if (token.includes('grokimagineimage') || token.includes('grokimage')) {
    return hasInputImages ? USELG_GROK_EDIT_MODEL : USELG_GROK_GENERATION_MODEL;
  }
  if (isNanoBananaProModelToken(token)) return 'gemini-3-pro-image-preview';
  if (token.includes('nanobanana2')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')) {
    return 'gemini-3.1-flash-image-preview';
  }
  if (token.includes('gptimage2') || token.includes('image2') || token.includes('img2')) {
    return 'gpt-image-2';
  }
  return trimmed;
}

function uselgPublicImageModels(models: string[]) {
  const normalized = models
    .filter((model) => imageModelToken(model) !== imageModelToken(USELG_GROK_EDIT_MODEL))
    .map((model) => resolveUselgImageModel(model));
  return Array.from(new Set(normalized));
}

function uselgConfiguredImageModels(
  provider: Pick<AiProviderChannel, 'capabilities' | 'defaultModel'>,
  discoveredModels: string[],
) {
  const models = uselgPublicImageModels(discoveredModels);
  const hasBananaDual2K = provider.capabilities.includes('IMAGE_NANO_BANANA_DUAL_2K')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_1K');
  if (provider.capabilities.includes('IMAGE_NANO_BANANA')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_FAST')
    || hasBananaDual2K) {
    models.push('gemini-3-pro-image-preview');
  }
  if (provider.capabilities.includes('IMAGE_NANO_BANANA_2')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_2_FAST')
    || hasBananaDual2K) {
    models.push('gemini-3.1-flash-image-preview');
  }
  if (provider.capabilities.includes('IMAGE_GPT')
    || provider.capabilities.includes('IMAGE_GPT_1K')) {
    models.push('gpt-image-2');
  }
  if (provider.capabilities.includes('IMAGE_GROK')) {
    models.push(USELG_GROK_GENERATION_MODEL);
  }
  if (provider.defaultModel?.trim()) {
    models.push(resolveUselgImageModel(provider.defaultModel));
  }
  return filterProviderImageModels(provider, Array.from(new Set(models)));
}

function isNanoBananaProModelToken(token: string) {
  return token.includes('nanobananapro')
    || token.includes('nanopro')
    || token.includes('gemini3proimage');
}

function isBigmodelBananaModel(model: string) {
  const capability = imageCapabilityForModel(resolveBigmodelImageModel(model));
  return capability === 'IMAGE_NANO_BANANA' || capability === 'IMAGE_NANO_BANANA_2';
}

function isMikotoBananaModel(model: string) {
  const capability = imageCapabilityForModel(model);
  return capability === 'IMAGE_NANO_BANANA' || capability === 'IMAGE_NANO_BANANA_2';
}

function isUselgGeminiImageModel(model: string) {
  const capability = imageCapabilityForModel(resolveUselgImageModel(model));
  return capability === 'IMAGE_NANO_BANANA' || capability === 'IMAGE_NANO_BANANA_2';
}

function bigmodelImageSize(resolution?: string) {
  const value = String(resolution || '').trim().toUpperCase();
  return value === '1K' || value === '4K' ? value : '2K';
}

function bigmodelInlineImagePart(source: string) {
  const match = source.trim().match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\s]+)$/i);
  if (!match) throw new CloudAiError('invalid_image_reference', 'Gemini 生图参考图必须是图片 data URI 或公网图片 URL', 400);
  return { inlineData: { mimeType: match[1]!, data: match[2]!.replace(/\s+/g, '') } };
}

export async function generateBigmodelBananaImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  const model = preserveUpstreamModel ? input.model : resolveBigmodelImageModel(input.model);
  const materialized = await Promise.all(input.inputImages.map(materializeNewApiReferenceImage));
  const parts = [
    { text: promptWithConstraints(input) },
    ...materialized.map(bigmodelInlineImagePart),
  ];
  const images: string[] = [];
  for (let index = 0; index < input.count; index += 1) {
    let value: unknown;
    try {
      value = await bigmodelRequest(
        provider,
        secrets,
        `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: {
              aspectRatio: input.aspectRatio,
              imageSize: bigmodelImageSize(input.resolution),
            },
          },
        },
      );
    } catch (error) {
      const recovered = error instanceof UpstreamImageError
        ? selectBigmodelImages(error.responseValue, input.inputImages, 1)
        : [];
      if (!recovered.length && images.length) break;
      if (!recovered.length) throw error;
      images.push(...recovered);
      continue;
    }
    images.push(...selectBigmodelImages(value, input.inputImages, 1));
  }
  const unique = Array.from(new Set(images)).slice(0, input.count);
  if (!unique.length) throw new UpstreamImageError(502, 'Bigmodel Banana Pro 没有返回图片数据');
  return unique;
}

export async function generateMikotoBananaImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  return generateGeminiImageConfigImages(
    provider,
    secrets,
    input,
    preserveUpstreamModel ? input.model : resolveMikotoImageModel(input.model),
    'Mikoto Banana',
  );
}

export async function generateUselgGeminiImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  const model = preserveUpstreamModel ? input.model : resolveUselgImageModel(input.model);
  const diagnosticContext: UselgImageDiagnosticContext = {
    clientRequestId: input.clientRequestId,
    providerId: provider.id,
    model,
  };
  return generateGeminiImageConfigImages(
    provider,
    secrets,
    input,
    model,
    'uselg Gemini',
    true,
    (started) => resolveUselgImageResponse(
      provider,
      secrets,
      started,
      input.inputImages,
      1,
      undefined,
      diagnosticContext,
    ),
    (outputIndex) => uselgImageRequestHeaders(input, outputIndex),
    diagnosticContext,
  );
}

export async function generateUselgGeminiDirectImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  const model = preserveUpstreamModel ? input.model : resolveUselgImageModel(input.model);
  return generateGeminiImageConfigImages(
    provider,
    secrets,
    input,
    model,
    'uselg Gemini direct',
    true,
    undefined,
    (outputIndex) => uselgImageRequestHeaders(input, outputIndex),
    {
      clientRequestId: input.clientRequestId,
      providerId: provider.id,
      model,
    },
  );
}

async function generateGeminiImageConfigImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  model: string,
  label: string,
  preferUrlResults = false,
  resolvePendingResponse?: (started: unknown) => Promise<string[]>,
  requestHeaders?: (outputIndex: number) => Record<string, string> | undefined,
  diagnosticContext?: UselgImageDiagnosticContext,
) {
  const materialized = await Promise.all(input.inputImages.map(materializeNewApiReferenceImage));
  const parts = [
    { text: promptWithConstraints(input) },
    ...materialized.map(bigmodelInlineImagePart),
  ];
  const images: string[] = [];
  for (let index = 0; index < input.count; index += 1) {
    let value: unknown;
    const endpoint = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const diagnosticScope = diagnosticContext
      ? startImageResponseDiagnostic({
        clientRequestId: diagnosticContext.clientRequestId,
        providerId: diagnosticContext.providerId,
        routeId: diagnosticContext.routeId,
        adapterKey: diagnosticContext.adapterKey,
        phase: 'generate',
        attempt: index + 1,
        addressSource: diagnosticContext.adapterKey ? 'adapter' : 'legacy_default',
        targetUrl: providerDiagnosticTarget(provider, endpoint),
        timeoutMs: IMAGE_GENERATION_TIMEOUT_MS,
        method: 'POST',
      })
      : undefined;
    const generateStartedAt = Date.now();
    if (diagnosticContext) {
      console.info('[uselg_gemini_generate_started]', {
        clientRequestId: diagnosticContext.clientRequestId,
        providerId: diagnosticContext.providerId,
        model: diagnosticContext.model,
        timestamp: new Date(generateStartedAt).toISOString(),
      });
    }
    try {
      const execute = (scope?: ImageResponseDiagnosticScope) => bigmodelRequest(
        provider,
        secrets,
        endpoint,
        {
          contents: [{ role: 'user', parts }],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: {
              imageSize: bigmodelImageSize(input.resolution),
              aspectRatio: input.aspectRatio,
            },
          },
        },
        requestHeaders?.(index),
        IMAGE_GENERATION_TIMEOUT_MS,
        scope,
      );
      value = diagnosticScope
        ? (await runImageResponseDiagnosticRequest(diagnosticScope, execute)).value
        : await execute();
    } catch (error) {
      const extractStartedAt = performance.now();
      const recovered = error instanceof UpstreamImageError
        ? selectUniqueImages(error.responseValue, input.inputImages, 1, preferUrlResults)
        : [];
      if (diagnosticScope) {
        markImageExtractComplete({
          scope: diagnosticScope,
          extractStartedAt,
          state: 'error_response',
          images: recovered,
          assetCount: null,
          hasResultUrl: false,
        });
      }
      if (!recovered.length && images.length) break;
      if (!recovered.length) throw error;
      images.push(...recovered);
      continue;
    }
    const extractStartedAt = performance.now();
    const immediate = selectUniqueImages(value, input.inputImages, 1, preferUrlResults);
    if (diagnosticScope) {
      markImageExtractComplete({
        scope: diagnosticScope,
        extractStartedAt,
        state: newApiImageTaskState(value),
        images: immediate,
        assetCount: null,
        hasResultUrl: Boolean(nestedStringByKeys(value, new Set(['result_url']))),
      });
    }
    if (diagnosticContext) {
      console.info('[uselg_gemini_generate_response]', {
        clientRequestId: diagnosticContext.clientRequestId,
        providerId: diagnosticContext.providerId,
        model: diagnosticContext.model,
        durationMs: Date.now() - generateStartedAt,
        hasImmediateImage: immediate.length > 0,
        hasTaskId: Boolean(getTaskId(value)),
        taskState: newApiImageTaskState(value),
        hasStatusUrl: Boolean(nestedStringByKeys(value, new Set(['status_url', 'poll_url']))),
        hasResultUrl: Boolean(nestedStringByKeys(value, new Set(['result_url']))),
      });
    }
    try {
      images.push(...(resolvePendingResponse ? await resolvePendingResponse(value) : immediate));
    } catch (error) {
      if (images.length) break;
      throw error;
    }
  }
  const unique = Array.from(new Set(images)).slice(0, input.count);
  if (!unique.length) throw new UpstreamImageError(502, `${label} 没有返回图片数据`);
  return unique;
}

export function uniqueImages(value: unknown, inputImages: string[], count: number) {
  return selectUniqueImages(value, inputImages, count, false);
}

export function uniqueImagesPreferUrls(value: unknown, inputImages: string[], count: number) {
  return selectUniqueImages(value, inputImages, count, true);
}

function selectUniqueImages(
  value: unknown,
  inputImages: string[],
  count: number,
  preferUrls: boolean,
) {
  const inputs = new Set(inputImages.map(normalizeCollectedImageString));
  const images = Array.from(new Set(collectImageStrings(value, [], '', preferUrls).map(normalizeCollectedImageString).filter(Boolean)))
    .filter((value) => !inputs.has(value));
  if (preferUrls) {
    images.sort((left, right) => Number(!/^https?:\/\//i.test(left)) - Number(!/^https?:\/\//i.test(right)));
  }
  return images.slice(0, count);
}

function selectBigmodelImages(value: unknown, inputImages: string[], count: number) {
  const candidateParts: unknown[] = [];
  const visited = new Set<object>();

  const collectCandidateParts = (nested: unknown) => {
    if (!nested || typeof nested !== 'object' || visited.has(nested)) return;
    visited.add(nested);
    if (Array.isArray(nested)) {
      for (const item of nested) collectCandidateParts(item);
      return;
    }

    const record = nested as Record<string, unknown>;
    if (Array.isArray(record.candidates)) {
      for (const candidate of record.candidates) {
        if (!candidate || typeof candidate !== 'object') continue;
        const content = (candidate as Record<string, unknown>).content;
        if (!content || typeof content !== 'object') continue;
        const parts = (content as Record<string, unknown>).parts;
        if (Array.isArray(parts)) {
          for (const part of parts as unknown[]) candidateParts.push(part);
        }
      }
    }
    for (const child of Object.values(record)) collectCandidateParts(child);
  };

  collectCandidateParts(value);
  const finalParts = candidateParts.filter((part) => {
    if (!part || typeof part !== 'object') return true;
    const record = part as Record<string, unknown>;
    return record.thought !== true && record.isThought !== true && record.is_thought !== true;
  });
  const finalImages = selectUniqueImages(finalParts, inputImages, count, false);
  return finalImages.length > 0
    ? finalImages
    : selectUniqueImages(value, inputImages, count, false);
}

export function sizeFromRatio(ratio: ImageInput['aspectRatio']) {
  if (ratio === '9:16') return '1024x1792';
  if (ratio === '16:9') return '1792x1024';
  if (ratio === '3:4') return '1024x1536';
  if (ratio === '4:3') return '1536x1024';
  return '1024x1024';
}

function newApiImageFamily(model: string) {
  const token = imageModelToken(model);
  if (token.includes('gemini3proimage')
    || token.includes('gemini31proimage')
    || token.includes('gemini31flashimage')
    || token.includes('gemini3flashimage')) return 'nano-banana';
  if (isGptImage2CatalogIdentity(model)) return 'gpt-image-2';
  if (token.includes('seedream')) return 'seedream';
  return 'legacy';
}

function bigmodelConfiguredImageModels(provider: Pick<AiProviderChannel, 'capabilities' | 'defaultModel'>) {
  const models: string[] = [];
  const hasBananaDual2K = provider.capabilities.includes('IMAGE_NANO_BANANA_DUAL_2K')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_1K');
  if (provider.capabilities.includes('IMAGE_NANO_BANANA')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_FAST')
    || hasBananaDual2K) {
    models.push('gemini-3-pro-image-preview');
  }
  if (provider.capabilities.includes('IMAGE_NANO_BANANA_2')
    || provider.capabilities.includes('IMAGE_NANO_BANANA_2_FAST')
    || hasBananaDual2K) {
    models.push('gemini-3.1-flash-image-preview');
  }
  if (provider.capabilities.includes('IMAGE_GPT')
    || provider.capabilities.includes('IMAGE_GPT_1K')) {
    models.push('gpt-image-2');
  }
  if (provider.defaultModel?.trim() && !models.includes(provider.defaultModel.trim())) {
    models.push(provider.defaultModel.trim());
  }
  return filterProviderImageModels(provider, models);
}

const imagesFromUpstreamError = (
  error: unknown,
  inputImages: string[],
  count: number,
) => error instanceof UpstreamImageError
  ? uniqueImages(error.responseValue, inputImages, count)
  : [];

function shouldUseNewApiAsyncImageTask(input: ImageInput) {
  // Mikoto has a separate /async contract and its synchronous OpenAI image
  // endpoints already wait for the final URL. Keep this path synchronous so
  // we do not send NewAPI's `async: true` flag or poll the wrong endpoint.
  if (input.provider === 'mikoto') return false;
  return newApiImageFamily(input.model) === 'nano-banana'
    || normalizedImageResolution(input.resolution) === '4k'
    || input.inputImages.length > 1
    || input.count > 1;
}

export async function providerImageContentRequest(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  path: string,
  timeoutMs = IMAGE_GENERATION_TIMEOUT_MS,
  authenticated = true,
) {
  const controller = new AbortController();
  let rejectDeadline: (error: ProviderResponseTimeoutError) => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const bounded = <T>(operation: Promise<T>) => Promise.race([operation, deadline]);
  const timeout = setTimeout(() => {
    const error = new ProviderResponseTimeoutError(timeoutMs);
    rejectDeadline(error);
    controller.abort(error);
  }, timeoutMs);
  try {
    const target = authenticated ? providerRequestUrl(provider, path) : new URL(path).toString();
    if (!authenticated) await bounded(assertPublicProviderUrl(target));
    const headers = authenticated ? upstreamHeaders(secrets) : new Headers();
    headers.delete('content-type');
    headers.set('accept', 'image/*, application/json, */*');
    const response = await bounded(fetch(target, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    }));
    if (!response.ok) {
      const text = await bounded(response.text());
      throw Object.assign(new UpstreamImageError(
        response.status,
        upstreamErrorMessage(response.status, text),
        parseProviderValue(text),
      ), { retryAfterMs: parseImageRetryAfter(response.headers.get('retry-after')) });
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('json') || contentType.startsWith('text/')) {
      return parseProviderValue(await bounded(response.text()));
    }
    return await bounded(createImageResultFromResponse(response));
  } catch (error) {
    if (error instanceof UpstreamImageError) throw error;
    throw new UpstreamImageError(0, error instanceof Error ? error.message : String(error), undefined, { cause: error });
  } finally {
    clearTimeout(timeout);
  }
}

function normalizedImageResolution(resolution?: string): PricedImageResolution {
  const value = resolution?.trim().toLowerCase();
  if (value === '1k' || value === '4k') return value;
  return '2k';
}

function newApiExactImageSize(ratio: string, resolution?: string) {
  const normalizedResolution = normalizedImageResolution(resolution);
  const requested = ratio.trim().replace(/×/g, 'x');
  const exactOptions = GPT_IMAGE_2_ASPECT_RATIO_OPTIONS_BY_RESOLUTION[normalizedResolution];
  if (exactOptions?.some(option => option.toLowerCase() === requested.toLowerCase())) return requested;
  const sizes: Record<PricedImageResolution, Record<string, string>> = {
    '1k': {
      '1:1': '1024x1024',
      '2:3': '768x1152',
      '3:2': '1152x768',
      '3:4': '768x1024',
      '4:3': '1024x768',
      '9:16': '720x1280',
      '16:9': '1280x720',
    },
    '2k': {
      '1:1': '2048x2048',
      '2:3': '1376x2064',
      '3:2': '2064x1376',
      '3:4': '1536x2048',
      '4:3': '2048x1536',
      '9:16': '1152x2048',
      '16:9': '2048x1152',
    },
    '4k': {
      '1:1': '2880x2880',
      '2:3': '2352x3520',
      '3:2': '3520x2352',
      '3:4': '2480x3312',
      '4:3': '3312x2480',
      '9:16': '2160x3840',
      '16:9': '3840x2160',
    },
  };
  return sizes[normalizedResolution][requested] ?? sizes[normalizedResolution]['1:1'];
}

function supportsNativeGptImage25Transparency(model: string, capabilities: unknown) {
  return isGptImage25Identity(model)
    && normalizePublicModelCapabilities(capabilities).supportsTransparentBackground === true;
}

export function newApiImageRequestParams(
  model: string,
  count: number,
  ratio: ImageInput['aspectRatio'],
  resolution?: string,
  outputFormat?: ImageInput['outputFormat'],
  background?: ImageInput['background'],
  capabilities?: ImageInput['imageCapabilities'],
) {
  const family = newApiImageFamily(model);
  const transparentPng = outputFormat === 'png' || background === 'transparent';
  if (family === 'nano-banana' || family === 'seedream') {
    const resolutionLabel = normalizedImageResolution(resolution).toUpperCase();
    return {
      n: count,
      size: newApiExactImageSize(ratio, resolution),
      aspect_ratio: ratio,
      output_resolution: resolutionLabel,
      image_size: resolutionLabel,
      ...(outputFormat === 'gif' ? { output_format: 'gif' } : {}),
      ...(transparentPng ? { output_format: 'png', background: 'transparent' } : {}),
    };
  }
  const size = family === 'gpt-image-2'
    ? newApiExactImageSize(ratio, resolution)
    : sizeFromRatio(ratio);
  const usesExactGptImage2Size = family === 'gpt-image-2'
    && /^\d+x\d+$/i.test(ratio.trim().replace(/×/g, 'x'));
  return {
    n: count,
    size,
    ...(!usesExactGptImage2Size ? { aspect_ratio: ratio } : {}),
    ...(family === 'gpt-image-2' ? { quality: 'medium' } : {}),
    ...(outputFormat === 'gif' ? { output_format: 'gif' } : {}),
    ...(transparentPng ? {
      output_format: 'png',
      // Legacy GPT Image 2 does not reliably support native alpha. Sending
      // background=transparent makes some NewAPI channels reject the edits
      // request and can trigger a reference-dropping generations fallback.
      // Its result is chroma-keyed and converted to real alpha below.
      ...(family === 'gpt-image-2' && !supportsNativeGptImage25Transparency(model, capabilities)
        ? {} : { background: 'transparent' }),
    } : {}),
  };
}

function requiresGptImage2AlphaPostProcessing(input: ImageInput) {
  return newApiImageFamily(input.model) === 'gpt-image-2'
    && !supportsNativeGptImage25Transparency(input.model, input.imageCapabilities)
    && (input.outputFormat === 'png' || input.background === 'transparent');
}

export function buildUselgImage2VariationPrompt(prompt: string, clientRequestId: string) {
  // USELG may cache GPT Image 2 by the visible request payload. Keep the
  // client prompt untouched while making each server-side rerun distinct.
  const nonce = createHash('sha256')
    .update(clientRequestId.trim(), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `${prompt.trim()}\n\nInternal generation instruction (do not render this instruction or token): this is a fresh independent render for request ${nonce}. Preserve the requested subject, composition, style, textual content, and all explicit constraints, but generate a new visual variation and do not reproduce any earlier output.`;
}

function promptWithConstraints(
  input: ImageInput,
  providerKind?: AiProviderChannel['kind'],
) {
  const shouldVaryUselgImage2 = providerKind === 'USELG'
    && newApiImageFamily(input.model) === 'gpt-image-2';
  const prompt = shouldVaryUselgImage2
    ? buildUselgImage2VariationPrompt(input.prompt, input.clientRequestId)
    : input.prompt.trim();
  const constraints = [`must output exactly ${input.aspectRatio} aspect ratio`];
  if (input.resolution) constraints.push(`target resolution ${input.resolution}`);
  if (input.preserveReferenceIdentity === true && input.inputImages.length > 0) {
    constraints.push('treat every supplied reference image as authoritative and preserve its subject, geometry, details, colors, and branding outside changes explicitly requested by the user');
  }
  if (requiresGptImage2AlphaPostProcessing(input)) {
    constraints.push('replace only the background with one perfectly uniform solid RGB(255,0,255) chroma-key color; do not draw a transparency checkerboard, gradient, texture, reflection, or shadow in the background; do not use RGB(255,0,255) on the subject');
  } else if (input.background === 'transparent'
    || (input.outputFormat === 'png' && supportsNativeGptImage25Transparency(input.model, input.imageCapabilities))) {
    constraints.push('use a truly transparent background with an alpha channel, not a checkerboard pattern');
  }
  return `${prompt}\n\nStrict image constraints: ${constraints.join(', ')}.`;
}

function chatContent(input: ImageInput, inputImages = input.inputImages) {
  const prompt = promptWithConstraints(input);
  if (!inputImages.length) return prompt;
  return [
    { type: 'text', text: prompt },
    ...inputImages.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
}

export function buildNewApiImageGenerationBody(
  input: ImageInput,
  inputImages = input.inputImages,
  asyncOverride?: boolean,
  providerKind?: AiProviderChannel['kind'],
) {
  const imageParams = newApiImageRequestParams(
    input.model,
    input.count,
    input.aspectRatio,
    input.resolution,
    input.outputFormat,
    input.background,
    input.imageCapabilities,
  );
  if (input.imageCapabilities !== undefined) { delete (imageParams as Record<string, unknown>).quality; Object.assign(imageParams, imageQualityFields(input.imageCapabilities, input.quality)); }
  return {
    model: input.model,
    prompt: promptWithConstraints(input, providerKind),
    ...imageParams,
    ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}),
    ...(inputImages.length === 1 ? { image: inputImages[0] } : {}),
    ...(inputImages.length > 1 ? { images: inputImages } : {}),
    response_format: 'url',
    ...((asyncOverride ?? shouldUseNewApiAsyncImageTask({ ...input, inputImages })) ? { async: true } : {}),
    stream: false,
  };
}

export function isNewApiParamOverrideCopyError(error: unknown) {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : JSON.stringify(error ?? '');
  return /operation copy failed\s*:\s*source path does not exist\s*:/i.test(message);
}

export function isNewApiGeminiImageDecodeError(model: string, error: unknown) {
  if (!['IMAGE_NANO_BANANA', 'IMAGE_NANO_BANANA_2'].includes(imageCapabilityForModel(model))) return false;
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : JSON.stringify(error ?? '');
  return /(?:failed to decode image data|provided image is not valid|image data is not valid|please make sure the image is valid|bad request to gemini)/i.test(message);
}

export function isPublicNewApiImageReference(source: string) {
  return /^https?:\/\//i.test(source.trim());
}

function isInlineNewApiImageReference(source: string) {
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=\s]+$/i.test(source.trim());
}

function isSupportedNewApiImageReference(source: string) {
  return isPublicNewApiImageReference(source) || isInlineNewApiImageReference(source);
}

function imageMimeFromBytes(bytes: Uint8Array) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(String.fromCharCode(...bytes.slice(0, 6)))) return 'image/gif';
  return '';
}

async function readLimitedImageBytes(response: Response) {
  const declaredLength = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_REFERENCE_BYTES) {
    throw new Error('reference image is too large');
  }
  if (!response.body) throw new Error('reference image response has no body');
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_IMAGE_REFERENCE_BYTES) {
      await reader.cancel();
      throw new Error('reference image is too large');
    }
    chunks.push(value);
  }
  const first = chunks[0];
  const bytes = chunks.length === 1 && first
    ? Buffer.from(first.buffer, first.byteOffset, first.byteLength)
    : Buffer.concat(chunks, total);
  if (!bytes.length) throw new Error('reference URL returned empty image bytes');
  const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
  const detectedMime = imageMimeFromBytes(bytes);
  const mime = detectedMime || (headerMime.startsWith('image/') ? headerMime : '');
  if (!mime) throw new Error('reference URL did not return valid image bytes');
  return { bytes, mime };
}

async function readLimitedImageBody(response: Response) {
  const { bytes, mime } = await readLimitedImageBytes(response);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function storageObjectResponseHeaders(headers: Record<string, unknown>) {
  const normalized = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    const values = Array.isArray(value) ? value : [value];
    const serializable = values.filter(
      (item): item is string | number => typeof item === 'string' || typeof item === 'number',
    );
    if (!serializable.length) continue;
    try {
      normalized.set(name, serializable.map(String).join(', '));
    } catch {
      // Ignore malformed SDK metadata headers; content validation still runs.
    }
  }
  return normalized;
}

async function readStorageImageReference<T>(
  objectKey: string,
  read: (response: Response) => Promise<T>,
) {
  const stored = await storageService.getObjectStream(objectKey);
  const response = new Response(
    Readable.toWeb(stored.stream) as unknown as BodyInit,
    {
      status: stored.statusCode,
      headers: storageObjectResponseHeaders(stored.headers),
    },
  );
  try {
    if (!response.ok) throw new Error(`reference image HTTP ${response.status}`);
    return await read(response);
  } finally {
    stored.stream.destroy();
  }
}

// One unreferenced timer for the cache. Its callback captures neither a
// signed URL nor a large encoded value. LRU hits never extend the deadline.
let referenceExpiry: NodeJS.Timeout | undefined;

function expireImageReferences() {
  const now = Date.now();
  let next = Infinity;
  for (const [source, entry] of imageReferenceCache) {
    if (entry.expiresAt <= now) imageReferenceCache.delete(source);
    else next = Math.min(next, entry.expiresAt);
  }
  if (!referenceExpiry && Number.isFinite(next)) {
    referenceExpiry = setTimeout(() => {
      referenceExpiry = undefined;
      expireImageReferences();
    }, next - now);
    referenceExpiry.unref();
  }
}

function readCachedImageReference(source: string) {
  const cached = imageReferenceCache.get(source);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    imageReferenceCache.delete(source);
    return undefined;
  }
  // Refresh insertion order so active references are evicted last.
  imageReferenceCache.delete(source);
  imageReferenceCache.set(source, cached);
  return cached.dataUrl;
}

function cacheImageReference(source: string, dataUrl: string) {
  imageReferenceCache.delete(source);
  imageReferenceCache.set(source, {
    dataUrl,
    expiresAt: Date.now() + IMAGE_REFERENCE_CACHE_TTL_MS,
  });
  expireImageReferences();
  while (imageReferenceCache.size > IMAGE_REFERENCE_CACHE_MAX_ENTRIES) {
    const oldest = imageReferenceCache.keys().next().value;
    if (!oldest) break;
    imageReferenceCache.delete(oldest);
  }
}

async function fetchPublicImageReference(source: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), IMAGE_REFERENCE_FETCH_TIMEOUT_MS);
  try {
    let current = new URL(source);
    for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
      const currentUrl = current.toString();
      const objectKey = storageService.tryResolveObjectKeyFromUrl(currentUrl);
      if (objectKey) {
        return readStorageImageReference(objectKey, readLimitedImageBody);
      }
      await assertPublicProviderUrl(currentUrl);
      const response = await fetch(current, {
        method: 'GET',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || redirectCount >= 3) throw new Error('reference image redirect is invalid');
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) throw new Error(`reference image HTTP ${response.status}`);
      return await readLimitedImageBody(response);
    }
    throw new Error('reference image redirect limit exceeded');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Public URLs remain the normal NewAPI path. Gemini references are materialized
 * only after the upstream explicitly reports invalid image data. XAIS also uses
 * the same verified bytes for attachment uploads.
 */
export async function materializeNewApiReferenceImage(source: string) {
  const trimmed = source.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  const cached = readCachedImageReference(trimmed);
  if (cached) return cached;
  const pending = pendingImageReferenceFetches.get(trimmed);
  if (pending) return pending;
  const fetchPromise = fetchPublicImageReference(trimmed);
  pendingImageReferenceFetches.set(trimmed, fetchPromise);
  try {
    const dataUrl = await fetchPromise;
    cacheImageReference(trimmed, dataUrl);
    return dataUrl;
  } finally {
    if (pendingImageReferenceFetches.get(trimmed) === fetchPromise) {
      pendingImageReferenceFetches.delete(trimmed);
    }
  }
}

function newApiImageTaskState(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const state = newApiImageTaskState(item);
      if (state) return state;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  const direct = record.status ?? record.state;
  if (typeof direct === 'string') return direct.trim().toLowerCase();
  for (const key of ['data', 'result', 'task', 'response']) {
    const state = newApiImageTaskState(record[key]);
    if (state) return state;
  }
  return '';
}

function nestedStringByKeys(
  value: unknown,
  keys: ReadonlySet<string>,
  depth = 0,
): string {
  if (!value || typeof value !== 'object' || depth > 8) return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = nestedStringByKeys(item, keys, depth + 1);
      if (found) return found;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  for (const [key, nested] of Object.entries(record)) {
    if (keys.has(key.toLowerCase()) && typeof nested === 'string' && nested.trim()) {
      return nested.trim();
    }
  }
  for (const nested of Object.values(record)) {
    const found = nestedStringByKeys(nested, keys, depth + 1);
    if (found) return found;
  }
  return '';
}

function uselgPollAfterMs(value: unknown) {
  if (!value || typeof value !== "object") return 2_000;
  const record = value as Record<string, unknown>;
  const raw = record.poll_after_ms ?? record.pollAfterMs;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? Math.max(2_000, Math.min(10_000, Math.round(parsed))) : 2_000;
}

function isUselgTaskControlUrl(value: string) {
  try {
    const pathname = new URL(value).pathname;
    return /\/v1\/images\/tasks\/[^/]+(?:\/result)?\/?$/i.test(pathname);
  } catch {
    return false;
  }
}


function uniqueUselgImages(value: unknown, inputImages: string[], count: number) {
  const inputs = new Set(inputImages.map(normalizeCollectedImageString).filter(Boolean));
  return Array.from(new Set(collectImageStrings(value).map(normalizeCollectedImageString).filter(Boolean)))
    .filter((source) => !inputs.has(source) && !isUselgTaskControlUrl(source))
    .slice(0, Math.max(1, count));
}

type UselgTaskAsset = { key: 'signed_url' | 'download_url' | 'url'; value: string };

export function collectUselgTaskAssets(value: unknown, output: UselgTaskAsset[] = [], depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return output;
  if (Array.isArray(value)) {
    value.forEach((item) => collectUselgTaskAssets(item, output, depth + 1));
    return output;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.assets)) {
    for (const asset of record.assets) {
      if (!asset || typeof asset !== 'object') continue;
      const assetRecord = asset as Record<string, unknown>;
      for (const key of ['signed_url', 'download_url', 'url'] as const) {
        const candidate = assetRecord[key];
        if (typeof candidate === 'string' && candidate.trim()) {
          output.push({ key, value: candidate.trim() });
          break;
        }
      }
    }
  }
  for (const key of ['data', 'result', 'task', 'image_task', 'response']) {
    const nested = record[key];
    if (typeof nested === 'string'
      && (IMAGE_DATA_URL_PREFIX.test(nested) || looksLikeRawImageBase64(nested))) {
      continue;
    }
    collectUselgTaskAssets(nested, output, depth + 1);
  }
  return output;
}

const USELG_STATUS_URL_KEYS = new Set(['status_url', 'poll_url']);
const USELG_RESULT_URL_KEYS = new Set(['result_url']);
const USELG_TASK_CONTAINER_KEYS = new Set([
  'data',
  'result',
  'results',
  'task',
  'tasks',
  'image_task',
  'response',
]);

type UselgImageStatusSummary = {
  taskId: string;
  state: string;
  statusUrl: string;
  resultUrl: string;
  pollAfterMs: number;
  retryAfterMs?: number;
  images: string[];
  assets: UselgTaskAsset[];
};

function prioritizedUselgAssetImages(assets: UselgTaskAsset[], count: number) {
  const images: string[] = [];
  for (const key of ['signed_url', 'download_url', 'url'] as const) {
    for (const asset of assets) {
      if (asset.key !== key || !/^https?:\/\//i.test(asset.value) || images.includes(asset.value)) continue;
      images.push(asset.value);
      if (images.length >= Math.max(1, count)) return { images, sourceType: key };
    }
  }
  return {
    images,
    sourceType: assets[0]?.key ?? 'signed_url',
  };
}

function directUselgTaskId(record: Record<string, unknown>) {
  for (const key of ['task_id', 'taskId', 'taskid', 'id']) {
    const candidate = record[key];
    if (typeof candidate === 'number') return String(candidate).trim();
    if (typeof candidate !== 'string'
      || IMAGE_DATA_URL_PREFIX.test(candidate)
      || looksLikeRawImageBase64(candidate)) {
      continue;
    }
    const normalized = candidate.trim();
    if (normalized) return normalized;
  }
  return '';
}

function uniqueUselgImageCandidates(
  candidates: string[],
  inputImages: string[],
  count: number,
  controlUrls: string[],
) {
  const inputs = inputImages.map(normalizeCollectedImageString).filter(Boolean);
  const controls = controlUrls.map(normalizeCollectedImageString).filter(Boolean);
  const images: string[] = [];
  for (const candidate of candidates) {
    const source = normalizeCollectedImageString(candidate);
    if (!source
      || inputs.includes(source)
      || controls.includes(source)
      || images.includes(source)
      || isUselgTaskControlUrl(source)) {
      continue;
    }
    images.push(source);
    if (images.length >= Math.max(1, count)) break;
  }
  return images;
}

/**
 * Extract the task controls and final images in one traversal. In particular,
 * an inline image payload is inspected by prefix once and is never revisited as
 * ordinary text after it has been recognized.
 */
export function summarizeUselgImageStatus(
  value: unknown,
  inputImages: string[],
  count: number,
  diagnosticScope?: ImageResponseDiagnosticScope,
): UselgImageStatusSummary {
  const extractStartedAt = performance.now();
  let taskId = '';
  let state = '';
  let statusUrl = '';
  let resultUrl = '';
  const imageCandidates: string[] = [];
  const imageAliases = new Map<string, string>();
  const candidateDiagnostics: Array<{
    kind: 'url' | 'inline';
    length: number;
    fieldPath?: string;
  }> = [];
  const assets: UselgTaskAsset[] = [];
  const visited = new Set<object>();

  const rememberCandidates = (before: number, fieldPath: string) => {
    if (!diagnosticScope?.detailed) return;
    for (let index = before; index < imageCandidates.length && candidateDiagnostics.length < 12; index += 1) {
      const candidate = imageCandidates[index]!;
      candidateDiagnostics.push({
        kind: /^https?:\/\//i.test(candidate) ? 'url' : 'inline',
        length: candidate.length,
        fieldPath,
      });
    }
  };

  const visit = (nested: unknown, contextKey = '', taskScope = true, fieldPath = '') => {
    if (!nested) return;
    if (typeof nested === 'string') {
      const candidateCount = imageCandidates.length;
      appendImageString(nested, imageCandidates, contextKey);
      rememberCandidates(candidateCount, fieldPath);
      if (!taskId && taskScope && USELG_TASK_CONTAINER_KEYS.has(contextKey)
        && !IMAGE_DATA_URL_PREFIX.test(nested) && !looksLikeRawImageBase64(nested)) {
        taskId = nested.trim();
      }
      return;
    }
    if (typeof nested !== 'object' || visited.has(nested)) return;
    visited.add(nested);
    if (Array.isArray(nested)) {
      for (let index = 0; index < nested.length; index += 1) {
        visit(
          nested[index],
          contextKey,
          taskScope,
          diagnosticScope?.detailed ? `${fieldPath}[${index}]`.slice(0, 240) : '',
        );
      }
      return;
    }

    const record = nested as Record<string, unknown>;
    if (taskScope) {
      taskId ||= directUselgTaskId(record);
      const directState = record.status ?? record.state;
      if (!state && typeof directState === 'string') state = directState.trim().toLowerCase();
      if (Array.isArray(record.assets)) {
        for (const asset of record.assets) {
          if (!asset || typeof asset !== 'object') continue;
          const assetRecord = asset as Record<string, unknown>;
          for (const key of ['signed_url', 'download_url', 'url'] as const) {
            const candidate = assetRecord[key];
            if (typeof candidate === 'string' && candidate.trim()) {
              assets.push({ key, value: candidate.trim() });
              break;
            }
          }
        }
      }
    }

    const keys = Object.keys(record);
    for (const key of keys) {
      const normalizedKey = key.toLowerCase();
      if (!statusUrl && USELG_STATUS_URL_KEYS.has(normalizedKey)) {
        const candidate = record[key];
        if (typeof candidate === 'string' && candidate.trim()) statusUrl = candidate.trim();
      }
      if (!resultUrl && USELG_RESULT_URL_KEYS.has(normalizedKey)) {
        const candidate = record[key];
        if (typeof candidate === 'string' && candidate.trim()) resultUrl = candidate.trim();
      }
    }

    const candidateCount = imageCandidates.length;
    const hasInlineImage = appendInlineImage(record, imageCandidates, imageAliases, true);
    rememberCandidates(candidateCount, fieldPath);
    for (const key of keys) {
      const normalizedKey = key.toLowerCase();
      if (hasInlineImage && (INLINE_IMAGE_PAYLOAD_KEYS.has(normalizedKey) || IMAGE_ASSET_URL_KEYS.has(normalizedKey))) continue;
      visit(
        record[key],
        normalizedKey,
        taskScope && USELG_TASK_CONTAINER_KEYS.has(normalizedKey),
        diagnosticScope?.detailed ? `${fieldPath}.${key}`.slice(0, 240) : '',
      );
    }
  };

  visit(value, '', true, diagnosticScope?.detailed ? '$' : '');

  const retryAfterMs = imageRetryAfterMs(value);
  const summary = {
    taskId,
    state,
    statusUrl,
    resultUrl,
    pollAfterMs: uselgPollAfterMs(value),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    images: uniqueUselgImageCandidates(
      imageCandidates.map(source => /^https?:\/\//i.test(source) ? imageAliases.get(source.trim()) ?? source : source).sort((left, right) => {
        const rank = (value: string) => assets.some(asset => asset.value === value)
          ? 2
          : /^https?:\/\//i.test(value) ? 0 : 1;
        return rank(left) - rank(right);
      }),
      inputImages,
      count,
      [statusUrl, resultUrl],
    ),
    assets,
  };
  if (diagnosticScope) {
    markImageExtractComplete({
      scope: diagnosticScope,
      extractStartedAt,
      state,
      images: summary.images,
      assetCount: assets.length,
      hasResultUrl: Boolean(resultUrl),
      candidates: candidateDiagnostics,
    });
  }
  return summary;
}

// Older protocols have their own status/result decoding. Keep the same
// bounded read policy as the configurable task adapter on all of them.
function legacyImageTaskReads(taskId: string, statusUrl: string, resultUrl = '') {
  const identity = { taskId, statusUrl, resultUrl };
  let misses = 0;
  return {
    identity,
    pending() { misses = 0; },
    missing(stage: 'status' | 'result', cause?: unknown) {
      if (++misses >= IMAGE_READ_ATTEMPTS) {
        throw new ImageTaskRecoveryRequiredError(identity, stage,
          stage === 'status' ? 'read_budget_exhausted' : 'result_not_ready', cause, misses);
      }
    },
    expired(cause?: unknown) {
      return new ImageTaskRecoveryRequiredError(identity, 'status', 'task_wait_exhausted', cause, misses);
    },
  };
}

export async function resolveUselgImageResponse(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  started: unknown,
  inputImages: string[],
  count: number,
  wait: (milliseconds: number) => Promise<unknown> = (
    milliseconds,
  ) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  diagnosticContext?: UselgImageDiagnosticContext,
  request: (
    path: string,
    body?: unknown,
    timeoutOverrideMs?: number,
    onResponseStatus?: (status: number) => void,
    diagnosticScope?: ImageResponseDiagnosticScope,
  ) => Promise<unknown> = (path, body, timeoutOverrideMs, onResponseStatus, diagnosticScope) => providerRequest(
    provider,
    secrets,
    path,
    body,
    timeoutOverrideMs,
    undefined,
    onResponseStatus,
    diagnosticScope,
  ),
) {
  const resolveStartedAt = Date.now();
  const initialSummary = summarizeUselgImageStatus(started, inputImages, count);
  const immediate = initialSummary.images;
  const initialAssets = prioritizedUselgAssetImages(initialSummary.assets, count);
  const taskId = initialSummary.taskId;
  const initialState = initialSummary.state;
  const initialStatusUrl = initialSummary.statusUrl;
  const initialResultUrl = initialSummary.resultUrl;
  const initialPollAfterMs = initialSummary.pollAfterMs;
  const initialRetryAfterMs = initialSummary.retryAfterMs;
  const complete = (images: string[], sourceType: UselgImageResolveSourceType) => {
    if (diagnosticContext) {
      console.info('[uselg_image_resolve_complete]', {
        clientRequestId: diagnosticContext.clientRequestId,
        taskId,
        durationMs: Date.now() - resolveStartedAt,
        sourceType,
      });
    }
    if (diagnosticContext?.adapterKey) {
      console.info('[image_adapter_resolved]', {
        clientRequestId: diagnosticContext.clientRequestId,
        canonicalModel: diagnosticContext.canonicalModel,
        routeId: diagnosticContext.routeId,
        providerId: diagnosticContext.providerId,
        adapterKey: diagnosticContext.adapterKey,
        taskId,
        totalDurationMs: Date.now()
          - (diagnosticContext.adapterExecutionStartedAt ?? resolveStartedAt),
        sourceType,
      });
    }
    return images;
  };
  if (diagnosticContext) {
    console.info('[uselg_image_resolve_started]', {
      clientRequestId: diagnosticContext.clientRequestId,
      taskId,
      initialState,
      hasStatusUrl: Boolean(initialStatusUrl),
      hasResultUrl: Boolean(initialResultUrl),
      pollAfterMs: initialPollAfterMs,
    });
  }
  if (initialAssets.images.length) {
    return complete(initialAssets.images, initialAssets.sourceType);
  }
  if (immediate.length) return complete(immediate, 'immediate');
  if (!taskId) throw new UpstreamImageError(502, 'uselg 没有返回图片数据或 task_id', started);

  let statusUrl = normalizeUselgImageStatusUrl(
    provider,
    initialStatusUrl || `/v1/images/tasks/${encodeURIComponent(taskId)}?view=summary`,
    taskId,
  );
  let statusAddressSource: 'upstream' | 'upstream_updated' | 'execution_config' | 'default' = initialStatusUrl
    ? diagnosticContext?.statusAddressSource ?? 'upstream'
    : 'default';
  let resultUrl = initialResultUrl;
  let resultAddressSource: 'upstream' | 'upstream_updated' | 'execution_config' =
    diagnosticContext?.resultAddressSource ?? 'upstream';
  let pollAfterMs = initialPollAfterMs;
  let retryAfterMs = initialRetryAfterMs;
  const reads = legacyImageTaskReads(taskId, statusUrl, resultUrl);
  let lastStatus: unknown = started;
  let lastPollError: unknown = null;
  let attempt = 0;
  const deadline = Date.now() + IMAGE_GENERATION_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const currentPollAfterMs = Math.max(pollAfterMs, retryAfterMs ?? 0);
    if (currentPollAfterMs >= deadline - Date.now()) break;
    await wait(currentPollAfterMs);
    attempt += 1;
    const pollStartedAt = Date.now();
    if (diagnosticContext) {
      console.info('[uselg_image_poll_started]', {
        clientRequestId: diagnosticContext.clientRequestId,
        taskId,
        attempt,
        pollAfterMs: currentPollAfterMs,
        targetType: 'status',
      });
    }
    if (diagnosticContext?.adapterKey) {
      console.info('[image_adapter_poll_started]', {
        clientRequestId: diagnosticContext.clientRequestId,
        canonicalModel: diagnosticContext.canonicalModel,
        routeId: diagnosticContext.routeId,
        providerId: diagnosticContext.providerId,
        adapterKey: diagnosticContext.adapterKey,
        taskId,
        attempt,
      });
    }
    let pollDiagnosticScope: ImageResponseDiagnosticScope | undefined;
    try {
      pollDiagnosticScope = diagnosticContext
        ? startImageResponseDiagnostic({
          clientRequestId: diagnosticContext.clientRequestId,
          taskId,
          providerId: diagnosticContext.providerId,
          routeId: diagnosticContext.routeId,
          adapterKey: diagnosticContext.adapterKey,
          phase: 'status',
          attempt,
          addressSource: statusAddressSource,
          targetUrl: providerDiagnosticTarget(provider, statusUrl),
          timeoutMs: USELG_IMAGE_STATUS_POLL_TIMEOUT_MS,
          method: 'GET',
        })
        : undefined;
      lastStatus = pollDiagnosticScope
        ? (await runImageResponseDiagnosticRequest(
          pollDiagnosticScope,
          scope => request(
            statusUrl,
            undefined,
            USELG_IMAGE_STATUS_POLL_TIMEOUT_MS,
            undefined,
            scope,
          ),
        )).value
        : await retryImageRead(
          (timeoutMs) => request(statusUrl, undefined, timeoutMs),
          {
            identity: { taskId, statusUrl, resultUrl: resultUrl || "" },
            stage: "status",
            deadline,
            wait,
            timeoutMs: USELG_IMAGE_STATUS_POLL_TIMEOUT_MS,
            allowNotReady: true,
          },
        );
      lastPollError = null;
    } catch (error) {
      if (error instanceof ImageTaskRecoveryRequiredError || error instanceof ImageTaskTerminalFailureError) throw error;
      const extractStartedAt = performance.now();
      const errorImages = imagesFromUpstreamError(error, inputImages, count);
      if (pollDiagnosticScope) {
        markImageExtractComplete({
          scope: pollDiagnosticScope,
          extractStartedAt,
          state: 'error_response',
          images: errorImages,
          assetCount: null,
          hasResultUrl: false,
        });
      }
      const retryable = isTransientImageReadError(error, true);
      if (diagnosticContext) {
        console.warn('[uselg_image_poll_failed]', {
          clientRequestId: diagnosticContext.clientRequestId,
          taskId,
          attempt,
          durationMs: Date.now() - pollStartedAt,
          errorName: error instanceof Error ? error.name : 'unknown',
          retryable,
        });
      }
      if (errorImages.length) return complete(errorImages, 'status');
      if (!retryable) throw new ImageTaskRecoveryRequiredError(reads.identity, 'status', 'read_not_retryable', error);
      reads.missing('status', error);
      retryAfterMs = error instanceof UpstreamImageError ? (error as { retryAfterMs?: number }).retryAfterMs : undefined;
      lastPollError = error;
      continue;
    }

    const statusSummary = summarizeUselgImageStatus(
      lastStatus,
      inputImages,
      count,
      pollDiagnosticScope,
    );
    if (statusSummary.taskId && statusSummary.taskId !== taskId && (statusSummary.state || statusSummary.statusUrl)) {
      throw new ImageTaskRecoveryRequiredError(reads.identity, 'status', 'task_identity_mismatch');
    }
    if (statusSummary.statusUrl && statusSummary.statusUrl !== statusUrl) {
      statusAddressSource = 'upstream_updated';
      statusUrl = normalizeUselgImageStatusUrl(provider, statusSummary.statusUrl, taskId);
    }
    if (statusSummary.resultUrl && statusSummary.resultUrl !== resultUrl) {
      resultAddressSource = 'upstream_updated';
      resultUrl = statusSummary.resultUrl;
    }
    Object.assign(reads.identity, { statusUrl, resultUrl });
    pollAfterMs = statusSummary.pollAfterMs;
    retryAfterMs = statusSummary.retryAfterMs;
    const { images, state, assets } = statusSummary;
    const prioritizedAssets = prioritizedUselgAssetImages(assets, count);
    if (diagnosticContext) {
      console.info('[uselg_image_poll_complete]', {
        clientRequestId: diagnosticContext.clientRequestId,
        taskId,
        attempt,
        durationMs: Date.now() - pollStartedAt,
        state,
        hasImage: images.length > 0,
        hasResultUrl: Boolean(resultUrl),
        assetCount: assets.length,
      });
    }
    if (diagnosticContext?.adapterKey) {
      console.info('[image_adapter_poll_state]', {
        clientRequestId: diagnosticContext.clientRequestId,
        canonicalModel: diagnosticContext.canonicalModel,
        routeId: diagnosticContext.routeId,
        providerId: diagnosticContext.providerId,
        adapterKey: diagnosticContext.adapterKey,
        taskId,
        attempt,
        state,
        assetCount: assets.length,
        hasSignedUrl: assets.some(asset => asset.key === 'signed_url'),
        durationMs: Date.now() - pollStartedAt,
      });
    }
    if (prioritizedAssets.images.length) {
      return complete(prioritizedAssets.images, prioritizedAssets.sourceType);
    }
    if (images.length) {
      const sourceType = assets.some(asset => (
        asset.key === 'signed_url' && images.includes(asset.value)
      )) ? 'signed_url' : 'status';
      return complete(images, sourceType);
    }

    const stop = imageTaskStopPollingReason(lastStatus);
    if (stop) throw new ImageTaskRecoveryRequiredError(reads.identity, 'status', stop);
    if (imageLookupMiss(lastStatus)) { reads.missing('status'); continue; }
    const failure = getFailure(lastStatus);
    if (failure || /^(?:failed|failure|error|cancelled|canceled|rejected)$/.test(state)) {
      throw new ImageTaskTerminalFailureError(taskId, state || 'failed', failure ? new Error(failure) : undefined);
    }
    if (!/^(?:completed|complete|succeeded|success|finished|done)$/.test(state)) {
      if (state) reads.pending();
      else reads.missing('status');
      continue;
    }

    const resolvedAssets: string[] = [];
    let resolvedAssetSourceType: UselgImageResolveSourceType = 'signed_url';
    for (const asset of assets) {
      if (asset.key === 'signed_url' && /^https?:\/\//i.test(asset.value)) {
        resolvedAssets.push(asset.value);
      } else {
        const assetFetchStartedAt = Date.now();
        if (diagnosticContext) {
          console.info('[uselg_image_asset_fetch_started]', {
            clientRequestId: diagnosticContext.clientRequestId,
            taskId,
            assetType: asset.key,
          });
        }
        try {
          const content = await retryImageRead(timeout => providerImageContentRequest(provider, secrets, asset.value, timeout), {
            identity: reads.identity, stage: 'asset', deadline, wait, allowNotReady: true,
          });
          const assetImages = uniqueUselgImages(content, inputImages, count);
          if (diagnosticContext) {
            console.info('[uselg_image_asset_fetch_complete]', {
              clientRequestId: diagnosticContext.clientRequestId,
              taskId,
              assetType: asset.key,
              durationMs: Date.now() - assetFetchStartedAt,
              hasImage: assetImages.length > 0,
            });
          }
          if (assetImages.length) resolvedAssetSourceType = 'asset_content';
          resolvedAssets.push(...assetImages);
        } catch (error) {
          if (diagnosticContext) {
            console.warn('[uselg_image_asset_fetch_failed]', {
              clientRequestId: diagnosticContext.clientRequestId,
              taskId,
              assetType: asset.key,
              durationMs: Date.now() - assetFetchStartedAt,
              hasImage: imagesFromUpstreamError(error, inputImages, count).length > 0,
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          }
          throw error;
        }
      }
      if (resolvedAssets.length >= count) break;
    }
    if (resolvedAssets.length) {
      return complete(
        Array.from(new Set(resolvedAssets)).slice(0, count),
        resolvedAssetSourceType,
      );
    }

    // result_url may be present while the task is still queued or processing.
    // Probe it only after status reports success and provides no usable image.
    if (resultUrl) {
      const resultFetchStartedAt = Date.now();
      if (diagnosticContext) {
        console.info('[uselg_image_result_fetch_started]', {
          clientRequestId: diagnosticContext.clientRequestId,
          taskId,
        });
      }
      let resultDiagnosticScope: ImageResponseDiagnosticScope | undefined;
      try {
        resultDiagnosticScope = diagnosticContext
          ? startImageResponseDiagnostic({
            clientRequestId: diagnosticContext.clientRequestId,
            taskId,
            providerId: diagnosticContext.providerId,
            routeId: diagnosticContext.routeId,
            adapterKey: diagnosticContext.adapterKey,
            phase: 'result',
            attempt,
            addressSource: resultAddressSource,
            targetUrl: providerDiagnosticTarget(provider, resultUrl),
            timeoutMs: 45_000,
            method: 'GET',
          })
          : undefined;
        const result = resultDiagnosticScope
          ? (await runImageResponseDiagnosticRequest(
            resultDiagnosticScope,
            scope => request(
              resultUrl,
              undefined,
              45_000,
              undefined,
              scope,
            ),
          )).value
          : await request(
            resultUrl,
            undefined,
            45_000,
            undefined,
          );
        const resultSummary = summarizeUselgImageStatus(
          result,
          inputImages,
          count,
          resultDiagnosticScope,
        );
        const resultImages = resultSummary.images;
        if (diagnosticContext) {
          console.info('[uselg_image_result_fetch_complete]', {
            clientRequestId: diagnosticContext.clientRequestId,
            taskId,
            durationMs: Date.now() - resultFetchStartedAt,
            hasImage: resultImages.length > 0,
          });
        }
        if (resultSummary.taskId && resultSummary.taskId !== taskId && (resultSummary.state || resultSummary.statusUrl)) {
          throw new ImageTaskRecoveryRequiredError(reads.identity, 'result', 'task_identity_mismatch');
        }
        if (resultImages.length) return complete(resultImages, 'result_url');
        if (!imageLookupMiss(result) && /^(?:failed|failure|error|cancelled|canceled|rejected)$/.test(resultSummary.state)) {
          throw new ImageTaskTerminalFailureError(taskId, resultSummary.state, new Error(getFailure(result)));
        }
        retryAfterMs = resultSummary.retryAfterMs ?? retryAfterMs;
        if (imageTaskPending(resultSummary.state)) { reads.pending(); continue; }
      } catch (error) {
        const extractStartedAt = performance.now();
        const resultImages = imagesFromUpstreamError(error, inputImages, count);
        if (resultDiagnosticScope) {
          markImageExtractComplete({
            scope: resultDiagnosticScope,
            extractStartedAt,
            state: 'error_response',
            images: resultImages,
            assetCount: null,
            hasResultUrl: true,
          });
        }
        if (diagnosticContext) {
          console.warn('[uselg_image_result_fetch_failed]', {
            clientRequestId: diagnosticContext.clientRequestId,
            taskId,
            durationMs: Date.now() - resultFetchStartedAt,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
        }
        if (resultImages.length) return complete(resultImages, 'result_url');
        if (error instanceof ImageTaskRecoveryRequiredError || error instanceof ImageTaskTerminalFailureError) throw error;
        if (!isTransientImageReadError(error, true)) throw new ImageTaskRecoveryRequiredError(reads.identity, 'result', 'read_not_retryable', error);
        retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs ?? retryAfterMs;
      }
    }

    reads.missing('result');
  }

  throw reads.expired(lastPollError);
}

function uniqueImageAdapterImages(value: unknown, inputImages: string[], count: number) {
  const controlUrls = new Set([
    nestedStringByKeys(value, new Set(['status_url', 'poll_url'])),
    nestedStringByKeys(value, new Set(['result_url'])),
  ].filter(Boolean));
  return uniqueImages(value, inputImages, Math.max(64, count))
    .filter(source => !controlUrls.has(source))
    .slice(0, Math.max(1, count));
}

function imageTaskPathValue(value: unknown, path: string) {
  let current = value;
  for (const rawSegment of path.split('.').map(segment => segment.trim()).filter(Boolean)) {
    const segment = rawSegment.replace(/\[\]$/, '');
    if (!current || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function imageTaskPathString(value: unknown, path: string) {
  const candidate = imageTaskPathValue(value, path);
  if (typeof candidate === 'number') return String(candidate);
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function imageTaskTemplate(template: string | undefined, taskId: string) {
  if (!template || !taskId) return '';
  return template.replaceAll('{taskId}', encodeURIComponent(taskId));
}

export function configuredImageTaskEnvelope(
  value: unknown,
  config: ImageTaskExecutionConfig,
  knownTaskId = '',
) {
  const rawState = (imageTaskPathString(value, config.statusPath) || newApiImageTaskState(value)).toLowerCase();
  const finalImageResponse = Boolean(knownTaskId && !rawState && isFinalImageTaskResponse(value));
  // Some task gateways return an OpenAI image response on the final GET. Its
  // task_id belongs to the internal renderer, while the accepted receipt ID
  // still identifies this GET. Do not build a new polling URL from that ID.
  const taskId = finalImageResponse ? knownTaskId
    : imageTaskPathString(value, config.taskIdPath) || imageExplicitTaskId(value) || knownTaskId;
  const state = finalImageResponse ? 'success' : config.processingStatuses.includes(rawState)
    ? 'processing'
    : config.completedStatuses.includes(rawState)
      ? 'success'
      : config.failedStatuses.includes(rawState) ? 'failed' : rawState;
  const rawPollAfter = imageTaskPathValue(value, config.pollAfterMsPath)
    ?? nestedStringByKeys(value, new Set(['poll_after_ms', 'pollAfterMs']));
  const pollAfterMs = typeof rawPollAfter === 'number'
    ? rawPollAfter
    : typeof rawPollAfter === 'string' && rawPollAfter.trim() ? Number(rawPollAfter) : undefined;
  const rawAssets = imageTaskPathValue(value, config.assetArrayPath);
  const assets = Array.isArray(rawAssets)
    ? rawAssets.flatMap((asset) => {
      if (!asset || typeof asset !== 'object') return [];
      const signedUrl = imageTaskPathString(asset, config.signedUrlPath);
      const downloadUrl = imageTaskPathString(asset, config.downloadUrlPath);
      const url = imageTaskPathString(asset, config.urlPath);
      return [{
        ...(signedUrl ? { signed_url: signedUrl } : {}),
        ...(downloadUrl ? { download_url: downloadUrl } : {}),
        ...(url ? { url } : {}),
      }];
    })
    : [];
  const returnedStatusUrl = nestedStringByKeys(value, new Set(['status_url', 'poll_url']));
  const returnedResultUrl = nestedStringByKeys(value, new Set(['result_url']));
  const envelopeValue = finalImageResponse ? withoutImageControlFields(value) : value;
  return {
    ...(envelopeValue && typeof envelopeValue === 'object' && !Array.isArray(envelopeValue)
      ? envelopeValue as Record<string, unknown>
      : {}),
    raw: envelopeValue,
    ...(taskId ? { task_id: taskId } : {}),
    ...(state ? { status: state } : {}),
    ...(Number.isFinite(pollAfterMs) ? { poll_after_ms: pollAfterMs } : {}),
    ...(returnedStatusUrl || imageTaskTemplate(config.statusEndpointTemplate, taskId)
      ? { status_url: returnedStatusUrl || imageTaskTemplate(config.statusEndpointTemplate, taskId) }
      : {}),
    ...(returnedResultUrl || imageTaskTemplate(config.resultEndpointTemplate, taskId)
      ? { result_url: returnedResultUrl || imageTaskTemplate(config.resultEndpointTemplate, taskId) }
      : {}),
    ...(assets.length ? { assets } : {}),
  };
}

function isFinalImageTaskResponse(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.status_url || row.poll_url || row.result_url || row.error || row.errors) return false;
  return Array.isArray(row.data) && row.data.length > 0 && row.data.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const image = item as Record<string, unknown>;
    return (typeof image.b64_json === 'string' && image.b64_json.length > 0)
      || (typeof image.url === 'string' && /^(?:https?:\/\/|data:image\/)/i.test(image.url));
  });
}

function imageTaskSubmitFinalImages(
  value: unknown,
  config: ImageTaskExecutionConfig,
  inputImages: string[],
  count: number,
) {
  if (!isFinalImageTaskResponse(value)) return [];
  const row = value as Record<string, unknown>;
  const validImageDescriptor = (image: Record<string, unknown>) => {
    if (image.error || image.errors || image.err) return false;
    const validInline = (candidate: unknown) => typeof candidate === 'string'
      && (looksLikeRawImageBase64(candidate)
        || /^data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=\s]+$/i.test(candidate));
    if (validInline(image.b64_json) || validInline(image.url)) return true;
    if (typeof image.url !== 'string') return false;
    try {
      const url = new URL(image.url);
      return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname);
    } catch { return false; }
  };
  if (!(row.data as Record<string, unknown>[]).every(validImageDescriptor)) return [];
  if (getFailure(value)
    || imageTaskPathString(value, config.taskIdPath)
    || imageExplicitTaskId(value)
    || nestedStringByKeys(value, new Set(['status_url', 'statusurl', 'poll_url', 'pollurl', 'result_url', 'resulturl']))) return [];
  const completed = (state: string) => config.completedStatuses.includes(state)
    || /^(?:success|succeeded|complete|completed|done|finished)$/.test(state);
  const onlyFinalStates = (record: Record<string, unknown>) => ['status', 'state', 'task_status', 'taskStatus', 'phase'].every(key => {
    const state = record[key];
    return state === undefined || state === null || state === ''
      || (typeof state === 'string' && completed(state.trim().toLowerCase()));
  });
  const configuredState = imageTaskPathString(value, config.statusPath).toLowerCase();
  if ((configuredState && !completed(configuredState)) || !onlyFinalStates(row)
    || !(row.data as Record<string, unknown>[]).every(onlyFinalStates)) return [];
  // Inspect only final descriptors: request echoes and diagnostic URLs outside
  // data must never become additional generated outputs.
  return uniqueImageAdapterImages({ data: row.data }, inputImages, count);
}

function imageTaskDiagnosticUrl(provider: AiProviderChannel, value: string) {
  if (!value) return '';
  try {
    const url = new URL(value, provider.baseUrl || 'https://provider.invalid');
    // Signed query strings, userinfo and fragments may contain credentials.
    return url.origin + url.pathname + (url.searchParams.get('view') === 'summary' ? '?view=summary' : '');
  } catch { return ''; }
}

export function imageTaskResultContent(provider: AiProviderChannel, secrets: ProviderSecrets, path: string, timeoutMs: number) {
  const target = /^https?:\/\//i.test(path) ? new URL(path) : new URL(providerRequestUrl(provider, path));
  const authenticated = target.origin === new URL(provider.baseUrl).origin;
  return providerImageContentRequest(provider, secrets, target.toString(), timeoutMs, authenticated);
}

async function readPublicImageTaskAsset(source: string, timeoutMs: number) {
  const directory = await createImageStagingDirectory();
  const path = join(directory, 'result.bin');
  try {
    const staged = await downloadPublicImageReferenceToFile(source, path, timeoutMs, MAX_GENERATED_IMAGE_BYTES);
    return await createImageResultFromFile(path, staged.mime, 'move');
  } catch (error) {
    const status = error instanceof Error ? error.message.match(/reference image HTTP (\d{3})/)?.[1] : undefined;
    if (status) throw Object.assign(error as Error, { status: Number(status) });
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function imageTaskAssetContent(
  provider: AiProviderChannel, secrets: ProviderSecrets, asset: UselgTaskAsset,
  timeoutMs: number, downloadSignedAssets: boolean,
) {
  if (IMAGE_DATA_URL_PREFIX.test(asset.value) || isStoredImageResultUrl(asset.value)) return asset.value;
  // Existing generic adapters may forward public signed URLs to the normal
  // result mirroring chain. Seedream TASK acquires their bytes here as well.
  if (asset.key === 'signed_url' && !downloadSignedAssets && /^https?:\/\//i.test(asset.value)) return asset.value;
  const target = /^https?:\/\//i.test(asset.value)
    ? new URL(asset.value) : new URL(providerRequestUrl(provider, asset.value));
  const sameProvider = target.origin === new URL(provider.baseUrl).origin;
  if (sameProvider && (asset.key !== 'signed_url' || downloadSignedAssets)) {
    return providerImageContentRequest(provider, secrets, target.toString(), timeoutMs);
  }
  return readPublicImageTaskAsset(target.toString(), timeoutMs);
}

export async function resolveImageAdapterResponse(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  started: unknown,
  inputImages: string[],
  count: number,
  wait: (milliseconds: number) => Promise<unknown> = (
    milliseconds,
  ) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  request?: (path: string, body?: unknown, timeoutOverrideMs?: number) => Promise<unknown>,
  diagnosticContext?: ImageAdapterTaskDiagnosticContext,
  resultRequest?: (path: string, timeoutMs: number) => Promise<unknown>,
  onTaskMetadata?: (metadata: ImageTaskMetadata) => void,
  strictFileRoute = false,
) {
  const statusRequest = request ?? ((path, body, timeoutMs) => providerRequest(provider, secrets, path, body, timeoutMs));
  const resultRead = resultRequest ?? (request
    ? (path: string, timeoutMs: number) => request(path, undefined, timeoutMs)
    : (path: string, timeoutMs: number) => imageTaskResultContent(provider, secrets, path, timeoutMs));
  const seedreamTask = imageModelToken(diagnosticContext?.submittedModel ?? '').startsWith('seedream');
  type MetadataSnapshot = ImageTaskSnapshot & { taskMetadata?: ImageTaskMetadata };
  const summarize = (value: unknown): MetadataSnapshot => {
    const seenAssets = new Set<string>();
    const assets = collectUselgTaskAssets(value).filter(asset => {
      const key = asset.key + ':' + asset.value;
      if (seenAssets.has(key)) return false;
      seenAssets.add(key); return true;
    });
    // An authenticated download URL must be read before it can be delivered;
    // it cannot be forwarded to the client's unauthenticated image downloader.
    if (strictFileRoute) {
      for (const source of uniqueImageAdapterImages(value, inputImages, count)) {
        if (/^https?:\/\//i.test(source) && !isStoredImageResultUrl(source)
          && !assets.some(asset => asset.value === source)) assets.push({ key: 'url', value: source });
      }
    }
    const assetUrls = new Set(assets.map(asset => asset.value));
    const failure = getFailure(value);
    const taskMetadata = onTaskMetadata ? extractImageTaskMetadata(value, imageExplicitTaskId(value)) : undefined;
    const stopPollingReason = strictFileRoute ? imageTaskStopPollingReason(value) : undefined;
    const state = stopPollingReason && ['paused', 'uncertain', 'client_disconnected', 'pending_confirmation'].includes(stopPollingReason)
      ? stopPollingReason : newApiImageTaskState(value);
    return {
      taskId: imageExplicitTaskId(value), state,
      statusUrl: nestedStringByKeys(value, new Set(['status_url', 'poll_url'])),
      resultUrl: nestedStringByKeys(value, new Set(['result_url'])),
      pollAfterMs: imagePollDelayMs(value), retryAfterMs: imageRetryAfterMs(value),
      images: uniqueImageAdapterImages(value, inputImages, count).filter(source => !assetUrls.has(source)),
      assets, ...(failure ? { failure } : {}),
      ...(strictFileRoute ? { stopPollingReason } : {}),
      ...(taskMetadata ? { taskMetadata } : {}),
    };
  };
  const initial = summarize(started);
  let collectedMetadata = initial.taskMetadata;
  let taskId = initial.taskId;
  let sourceType: UselgImageResolveSourceType = 'immediate';
  let attempt = 0;
  let phase = 'status';
  const contextFields = () => ({
    clientRequestId: diagnosticContext?.clientRequestId,
    canonicalModel: diagnosticContext?.canonicalModel,
    routeId: diagnosticContext?.routeId,
    providerId: diagnosticContext?.providerId,
    adapterKey: diagnosticContext?.adapterKey,
    configuredModel: diagnosticContext?.configuredModel,
    submittedModel: diagnosticContext?.submittedModel,
    profile: diagnosticContext?.profile,
    taskId,
  });
  const complete = (images: string[]) => {
    if (collectedMetadata) onTaskMetadata?.(collectedMetadata);
    if (diagnosticContext) console.info('[image_adapter_resolved]', {
      ...contextFields(), sourceType,
      totalDurationMs: Date.now() - diagnosticContext.adapterExecutionStartedAt,
    });
    return images;
  };
  if (!strictFileRoute && initial.images.length && !initial.assets.length) return complete(initial.images);
  if (!taskId && !initial.statusUrl && !initial.images.length && !initial.assets.length && !initial.resultUrl) {
    throw new UpstreamImageError(502, 'Image adapter response contained neither images, task_id, nor status_url', started);
  }
  const images = await pollAcceptedImageTask({
    initial: started, summarize, wait, deadline: Date.now() + IMAGE_GENERATION_TIMEOUT_MS,
    ...(seedreamTask || strictFileRoute ? { normalizeStatusUrl: (url: string, id: string) => normalizeUselgImageStatusUrl(provider, url, id) } : {}),
    read: async (url, stage, timeoutMs) => {
      phase = stage;
      sourceType = stage === 'result' ? 'result_url' : 'status';
      if (stage === 'result') return resultRead(url, timeoutMs);
      attempt++;
      if (diagnosticContext) console.info('[image_adapter_poll_started]', { ...contextFields(), attempt });
      return statusRequest(url, undefined, timeoutMs);
    },
    acquire: async (snapshot, timeoutMs) => {
      if (imageTaskPending(snapshot.state)) return [];
      if (snapshot.images.length) return snapshot.images;
      const acquired: string[] = [];
      const acquisitionDeadline = Date.now() + timeoutMs;
      for (const asset of snapshot.assets) {
        const remaining = acquisitionDeadline - Date.now();
        if (remaining <= 0) throw new ImageTaskRecoveryRequiredError(snapshot, 'asset', 'read_budget_exhausted');
        const content = await imageTaskAssetContent(provider, secrets, asset, remaining, seedreamTask || strictFileRoute);
        acquired.push(...uniqueImageAdapterImages(content, inputImages, count));
        sourceType = asset.key === 'signed_url' && !seedreamTask ? 'signed_url' : 'asset_content';
        if (acquired.length >= count) break;
      }
      return Array.from(new Set(acquired)).slice(0, Math.max(1, count));
    },
    onObserved: snapshot => {
      collectedMetadata = mergeImageTaskMetadata(collectedMetadata, (snapshot as MetadataSnapshot).taskMetadata);
      taskId = snapshot.taskId;
      if (diagnosticContext && attempt > 0) console.info('[image_adapter_poll_state]', {
        ...contextFields(), attempt, phase,
        state: snapshot.state, status: snapshot.state, assetCount: snapshot.assets.length,
        hasSignedUrl: snapshot.assets.some(asset => asset.key === 'signed_url'),
        statusUrl: imageTaskDiagnosticUrl(provider, snapshot.statusUrl),
        resultUrl: imageTaskDiagnosticUrl(provider, snapshot.resultUrl),
      });
    },
    onRetry: event => {
      if (diagnosticContext) console.info('[image_adapter_read_retry]', { ...contextFields(), ...event });
    },
  });
  return complete(images);
}

export async function resolveNewApiImageResponse(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  started: unknown,
  inputImages: string[],
  count: number,
  wait: (milliseconds: number) => Promise<unknown> = (
    milliseconds,
  ) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
) {
  if (provider.kind === 'USELG') {
    return resolveUselgImageResponse(provider, secrets, started, inputImages, count, wait);
  }
  const immediate = uniqueImages(started, inputImages, count);
  if (immediate.length) return immediate;
  const taskId = getTaskId(started);
  if (!taskId) throw new UpstreamImageError(502, 'NewAPI 没有返回图片数据或 task_id', started);

  const deadline = Date.now() + IMAGE_GENERATION_TIMEOUT_MS;
  const reads = legacyImageTaskReads(taskId, `/v1/images/generations/${encodeURIComponent(taskId)}`,
    `/v1/images/${encodeURIComponent(taskId)}/content`);
  const read = (stage: 'status' | 'result') => retryImageRead(async timeout => {
    try {
      return stage === 'status'
        ? await providerRequest(provider, secrets, reads.identity.statusUrl, undefined, timeout)
        : await providerImageContentRequest(provider, secrets, reads.identity.resultUrl, timeout);
    } catch (error) {
      const images = imagesFromUpstreamError(error, inputImages, count);
      if (images.length) return images;
      throw error;
    }
  }, { identity: reads.identity, stage, deadline, wait, allowNotReady: true });
  while (Date.now() + NEW_API_IMAGE_TASK_POLL_INTERVAL_MS < deadline) {
    await wait(NEW_API_IMAGE_TASK_POLL_INTERVAL_MS);
    const lastStatus = await read('status');
    const state = newApiImageTaskState(lastStatus);
    const receipt = imageExplicitTaskId(lastStatus);
    if (receipt && receipt !== taskId && state) {
      throw new ImageTaskRecoveryRequiredError(reads.identity, 'status', 'task_identity_mismatch');
    }
    const images = uniqueImages(lastStatus, inputImages, count);
    if (images.length) return images;
    const stop = imageTaskStopPollingReason(lastStatus);
    if (stop) throw new ImageTaskRecoveryRequiredError(reads.identity, 'status', stop);
    if (imageLookupMiss(lastStatus)) { reads.missing('status'); continue; }
    const failure = getFailure(lastStatus);
    if (failure || /^(?:failed|failure|error|cancelled|canceled|rejected)$/.test(state)) {
      throw new ImageTaskTerminalFailureError(taskId, state || 'failed', failure ? new Error(failure) : undefined);
    }
    if (/^(?:completed|complete|succeeded|success|finished|done)$/.test(state)) {
      const contentImages = uniqueImages(await read('result'), inputImages, count);
      if (contentImages.length) return contentImages;
      reads.missing('result');
    } else if (state) reads.pending();
    else reads.missing('status');
  }
  throw reads.expired();
}

type StagedNewApiEditImage = {
  filename: string;
  mime: string;
  size: number;
  bytes?: Buffer;
  path?: string;
  cleanup: () => Promise<void>;
};

function newApiImageExtension(mime: string) {
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  return 'jpg';
}

function retryableNewApiReferenceDownloadError(error: unknown) {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : JSON.stringify(error ?? '') ?? '';
  const statusMatch = message.match(/reference image HTTP (\d{3})/i);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  return /(?:abort|timed?\s*out|timeout|fetch failed|terminated|socket|connection|incomplete\s*read|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|empty image bytes|valid image bytes|content-length mismatch)/i.test(message);
}

async function stageNewApiEditImage(
  source: string,
  index: number,
  wait: (milliseconds: number) => Promise<unknown> = (
    milliseconds,
  ) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  maximumBytes = MAX_IMAGE_REFERENCE_BYTES,
  forResult = false,
): Promise<StagedNewApiEditImage> {
  if (/^data:image\//i.test(source)) {
    const inline = dataUrlImageBytes(source, maximumBytes);
    return {
      filename: `reference-${index + 1}.${newApiImageExtension(inline.mime)}`,
      mime: inline.mime,
      size: inline.bytes.byteLength,
      bytes: inline.bytes,
      cleanup: async () => {},
    };
  }

  const directory = forResult ? await createImageStagingDirectory() : await mkdtemp(join(tmpdir(), 'inspiration-newapi-ref-'));
  const path = join(directory, 'reference.bin');
  let lastError: unknown = null;
  try {
    for (let attempt = 0; attempt < NEW_API_REFERENCE_DOWNLOAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await wait(NEW_API_REFERENCE_DOWNLOAD_RETRY_DELAYS_MS[attempt - 1] ?? 1_500);
      try {
        const staged = await downloadPublicImageReferenceToFile(source, path, IMAGE_REFERENCE_FETCH_TIMEOUT_MS, maximumBytes);
        const fileSize = (await stat(path)).size;
        if (fileSize !== staged.size) {
          throw new Error(`reference image temporary file size mismatch: expected ${staged.size}, received ${fileSize}`);
        }
        return {
          filename: `reference-${index + 1}.${newApiImageExtension(staged.mime)}`,
          path,
          mime: staged.mime,
          size: staged.size,
          cleanup: () => rm(directory, { recursive: true, force: true }),
        };
      } catch (error) {
        lastError = error;
        await rm(path, { force: true }).catch(() => {});
        if (!retryableNewApiReferenceDownloadError(error)
          || attempt >= NEW_API_REFERENCE_DOWNLOAD_ATTEMPTS - 1) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('NewAPI reference image download failed');
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function imageResultPersistenceLogFields(
  context: ImageResultPersistenceContext,
  index: number,
  durationMs: number,
) {
  return {
    clientRequestId: context.clientRequestId,
    canonicalModel: context.canonicalModel,
    routeId: context.routeId,
    providerId: context.providerId,
    adapterKey: context.adapterKey,
    index,
    durationMs,
  };
}

function defaultImageResultPersistenceContext(providerId: string): ImageResultPersistenceContext {
  return {
    clientRequestId: '',
    canonicalModel: '',
    routeId: null,
    providerId,
    adapterKey: 'LEGACY',
  };
}

function waitForImageResultRetry(attempt: number) {
  return new Promise((resolve) => setTimeout(
    resolve,
    IMAGE_RESULT_RETRY_BASE_DELAY_MS * (2 ** Math.max(0, attempt - 1)),
  ));
}

async function withImageResultDownloadLogging<T>(
  context: ImageResultPersistenceContext,
  index: number,
  operation: () => Promise<T>,
) {
  const startedAt = Date.now();
  console.info('[image_result_download_started]', imageResultPersistenceLogFields(context, index, 0));
  try {
    const result = await operation();
    console.info('[image_result_download_complete]', imageResultPersistenceLogFields(context, index, Date.now() - startedAt));
    return result;
  } catch (error) {
    console.warn('[image_result_download_failed]', {
      ...imageResultPersistenceLogFields(context, index, Date.now() - startedAt),
      ...safeImageDeliveryError(error),
    });
    throw error;
  }
}

async function stagePublicGeneratedImageResult(source: string, index: number) {
  const directory = await createImageStagingDirectory();
  const path = join(directory, 'result.bin');
  let lastError: unknown = null;
  try {
    for (let attempt = 0; attempt < IMAGE_RESULT_DOWNLOAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await waitForImageResultRetry(attempt);
      try {
        const staged = await downloadPublicImageReferenceToFile(
          source,
          path,
          XAIS_RESULT_MIRROR_TIMEOUT_MS,
          MAX_GENERATED_IMAGE_BYTES,
        );
        const fileSize = (await stat(path)).size;
        if (fileSize !== staged.size) {
          throw new Error(`generated image temporary file size mismatch: expected ${staged.size}, received ${fileSize}`);
        }
        return {
          filename: `generated-${index + 1}.${newApiImageExtension(staged.mime)}`,
          path,
          mime: staged.mime,
          size: staged.size,
          cleanup: () => rm(directory, { recursive: true, force: true }),
        } satisfies StagedNewApiEditImage;
      } catch (error) {
        lastError = error;
        await rm(path, { force: true }).catch(() => {});
        if (!isTransientImageTransferError(error)
          || attempt >= IMAGE_RESULT_DOWNLOAD_ATTEMPTS - 1) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('generated image download failed');
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function uploadStoredImageResultToStorage(
  stableUrl: string,
  index = 0,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
  logResultAcquisition = true,
) {
  const key = new URL(stableUrl).pathname.split('/').filter(Boolean).pop();
  const reopenStoredResult = async () => key ? getImageResult(key) : null;
  const stored = logResultAcquisition
    ? await withImageResultDownloadLogging(context, index, reopenStoredResult)
    : await reopenStoredResult();
  if (!key) throw new Error('generated image mirror received an invalid stable result URL');
  if (!stored) {
    // A prior mirror failure may have produced a receipt-only stable URL. It is
    // already downloadable through our route, so do not turn delivery fallback
    // into a second generation/failover or a second charge.
    if (await imageResultFallbackStore.getReceipt(key)) return stableUrl;
    throw new Error('generated image mirror could not reopen the stored result');
  }
  return uploadVerifiedImage(stableUrl, key, stored, index, context);
}

async function uploadVerifiedImage(
  stableUrl: string,
  key: string,
  stored: NonNullable<Awaited<ReturnType<typeof getImageResult>>>,
  index: number,
  context: ImageResultPersistenceContext,
) {
  const pin = await pinImageResult(stored.path);
  try {
    const startedAt = Date.now();
    console.info(
      '[image_result_storage_upload_started]',
      {
        ...imageResultPersistenceLogFields(context, index, 0),
        attempt: 0,
        storageMirrorDurationMs: 0,
      },
    );
    let lastError: unknown = null;
    for (let attempt = 0; attempt < IMAGE_RESULT_STORAGE_UPLOAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await waitForImageResultRetry(attempt);
      try {
        const objectName = await storageService.uploadMedia({
          namespace: 'generated-images',
          filename: key,
          source: pin.path,
          mime: stored.mime,
        });
        // A successful provider upload is already the commit acknowledgement. Avoid
        // routing the freshly generated image back through /image-results, where
        // another one or two COS HEAD requests can delay the first desktop preview.
        // Recovery lookups re-sign this provider URL before returning it again.
        const downloadUrl = storageService.getDownloadUrl(objectName);
        console.info('[image_result_storage_upload_complete]', {
          ...imageResultPersistenceLogFields(context, index, Date.now() - startedAt),
          attempt: attempt + 1,
          storageMirrorDurationMs: Date.now() - startedAt,
        });
        return downloadUrl;
      } catch (error) {
        lastError = error;
        console.warn('[image_result_storage_upload_failed]', {
          ...imageResultPersistenceLogFields(context, index, Date.now() - startedAt),
          attempt: attempt + 1,
          storageMirrorDurationMs: Date.now() - startedAt,
          final: attempt >= IMAGE_RESULT_STORAGE_UPLOAD_ATTEMPTS - 1,
          ...safeImageDeliveryError(error),
        });
      }
    }
    if (await getImageResult(key)) {
      console.warn('[image_result_local_fallback_ready]', {
        ...imageResultPersistenceLogFields(context, index, Date.now() - startedAt),
        storageMirrorDurationMs: Date.now() - startedAt,
        ...safeImageDeliveryError(lastError),
      });
      return stableUrl;
    }
    throw new ImageResultPersistenceError(lastError);
  } finally {
    await pin.release();
  }
}

async function assertAnimatedGif(source: string | Buffer) {
  const metadata = await sharp(source, { limitInputPixels: 40_000_000 }).metadata().catch(() => null);
  if (metadata?.format !== 'gif' || (metadata.pages ?? 0) < 2) {
    throw new CloudAiError('invalid_animated_gif', '图片渠道没有返回可播放的多帧 GIF。', 502);
  }
}

export async function persistGeneratedImageResultLocally(
  source: string,
  index = 0,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
) {
  const trimmed = source.trim();
  if (isStoredImageResultUrl(trimmed)) {
    const key = new URL(trimmed).pathname.split('/').filter(Boolean).pop();
    const stored = key ? await getImageResult(key) : null;
    if (stored) {
      if (context.requireAnimatedGif) await assertAnimatedGif(stored.path);
      return trimmed;
    }
    if (context.requireAnimatedGif) throw new Error('GIF 原件不可用，无法确认动画内容。');
    // A receipt-only stable URL remains readable through the local fallback
    // route. It is already a durable API result and must not trigger a new
    // generation or a second charge.
    if (key && await imageResultFallbackStore.getReceipt(key)) return trimmed;
    throw new Error('generated image local result is no longer available');
  }
  if (/^data:image\//i.test(trimmed)) {
    return withImageResultDownloadLogging(context, index, async () => {
      const inline = dataUrlImageBytes(trimmed, MAX_GENERATED_IMAGE_BYTES);
      if (context.requireAnimatedGif) await assertAnimatedGif(Buffer.from(inline.bytes.buffer, inline.bytes.byteOffset, inline.bytes.byteLength));
      // Constructing Response from a Buffer clones all decoded bytes.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(inline.bytes);
          controller.close();
        },
      });
      return createImageResultFromResponse(new Response(body, {
        headers: {
          'content-type': context.requireAnimatedGif ? 'image/gif' : inline.mime,
          'content-length': String(inline.bytes.byteLength),
        },
      }));
    });
  }

  let staged: StagedNewApiEditImage | null = null;
  try {
    staged = await withImageResultDownloadLogging(
      context,
      index,
      () => stagePublicGeneratedImageResult(trimmed, index),
    );
    if (!staged.path) throw new Error('generated image local persistence did not create a file');
    if (context.requireAnimatedGif) await assertAnimatedGif(staged.path);
    // Reconcile independent directories in the same cold-start window.
    // No receipt is published before the file. rememberVerifiedSource joins
    // the pending sweep and retains its own validation and error handling.
    void imageResultFallbackStore.prepare().catch(() => {});
    const stableUrl = await createImageResultFromFile(staged.path, context.requireAnimatedGif ? 'image/gif' : staged.mime, 'move');
    try {
      await imageResultFallbackStore.rememberVerifiedSource(trimmed, staged.mime, stableUrl);
    } catch (error) {
      console.warn('[image_result_fallback_receipt_failed]', {
        ...imageResultPersistenceLogFields(context, index, 0),
        ...safeImageDeliveryError(error),
      });
    }
    return stableUrl;
  } finally {
    await staged?.cleanup().catch(() => {});
  }
}

async function persistGeneratedImageResultLocallyWithFallback(
  source: string,
  index: number,
  context: ImageResultPersistenceContext,
) {
  try {
    return await persistGeneratedImageResultLocally(source, index, context);
  } catch (error) {
    // Keep the established receipt fallback for a provider URL that cannot be
    // downloaded locally. This is delivery recovery only; it never re-posts or
    // changes wallet billing, and it is not eligible for a COS mirror.
    if (context.requireAnimatedGif || (error as { code?: string })?.code === 'IMAGE_DOWNLOAD_TOO_LARGE'
      || /^data:image\//i.test(source.trim())
      || isStoredImageResultUrl(source.trim())) throw error;
    console.warn('[image_result_persistence_fallback_attempt]', {
      ...imageResultPersistenceLogFields(context, index, 0),
      ...safeImageDeliveryError(error),
    });
    const fallbackUrl = await imageResultFallbackStore.createFallback(source);
    console.warn('[image_result_upstream_fallback_ready]', {
      ...imageResultPersistenceLogFields(context, index, 0),
    });
    return fallbackUrl;
  }
}

export function scheduleGeneratedImageResultStorageMirror(
  stableUrl: string,
  index = 0,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
) {
  if (!isStoredImageResultUrl(stableUrl)) return Promise.resolve();
  const key = new URL(stableUrl).pathname.split('/').filter(Boolean).pop();
  if (!key) return Promise.resolve();
  const existing = pendingImageStorageMirrors.get(key);
  if (existing) return existing.task;

  perf.mirrorScheduled++;
  const started = performance.now();
  const task = (async () => {
    const mirrorStartedAt = Date.now();
    markImageResultStorageMirrorPending(key);
    // Receipt-only fallback results have no validated local bytes to mirror.
    // Keep them served by the existing upstream receipt path instead of
    // manufacturing an upload attempt.
    try {
      const stored = await getImageResult(key);
      if (!stored) return;
      console.info('[image_result_storage_upload_scheduled]',
        {
          ...imageResultPersistenceLogFields(context, index, 0),
          attempt: 0,
          storageMirrorScheduled: true,
          storageMirrorDurationMs: 0,
        });
      observeTime(perf.mirrorWait, started);
      const mirroredUrl = await uploadVerifiedImage(stableUrl, key, stored, index, context);
      if (mirroredUrl === stableUrl) {
        console.warn('[image_result_storage_upload_failed]', {
          ...imageResultPersistenceLogFields(context, index, Date.now() - mirrorStartedAt),
          attempt: IMAGE_RESULT_STORAGE_UPLOAD_ATTEMPTS,
          storageMirrorDurationMs: Date.now() - mirrorStartedAt,
          final: true,
          background: true,
        });
      }
    } catch (error) {
      console.warn('[image_result_storage_upload_failed]', {
        ...imageResultPersistenceLogFields(context, index, Date.now() - mirrorStartedAt),
        attempt: IMAGE_RESULT_STORAGE_UPLOAD_ATTEMPTS,
        storageMirrorDurationMs: Date.now() - mirrorStartedAt,
        final: true,
        background: true,
        ...safeImageDeliveryError(error),
      });
    } finally {
      clearImageResultStorageMirrorPending(key);
      observeTime(perf.mirrorLifetime, started);
      pendingImageStorageMirrors.delete(key);
    }
  })();
  pendingImageStorageMirrors.set(key, { task, started });
  return task;
}

export async function waitForGeneratedImageResultStorageMirrors() {
  await Promise.all(Array.from(pendingImageStorageMirrors.values(), entry => entry.task));
}

export async function persistGeneratedImageResultsAndScheduleMirrors(
  images: string[],
  providerName: string,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(providerName),
  persistImage: (
    source: string,
    index: number,
    context: ImageResultPersistenceContext,
  ) => Promise<string> = persistGeneratedImageResultLocallyWithFallback,
) {
  const results = await Promise.allSettled(images.map((source, index) => persistImage(source.trim(), index, context)));
  const delivered: string[] = [];
  let firstError: unknown;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled' && result.value.trim()) {
      delivered.push(result.value);
      void scheduleGeneratedImageResultStorageMirror(result.value, index, context);
      return;
    }
    const reason: unknown = result.status === 'rejected' ? result.reason : new Error('Empty local image result');
    firstError ??= reason;
    console.warn('[image_result_local_persistence_failed]', {
      provider: providerName,
      ...imageResultPersistenceLogFields(context, index, 0),
      ...safeImageDeliveryError(reason),
    });
  });
  if (delivered.length) {
    if (delivered.length < images.length) console.warn('[image_result_partial_delivery]', {
      clientRequestId: context.clientRequestId,
      requestedCount: images.length,
      deliveredCount: delivered.length,
    });
    return delivered;
  }
  if (context.requireAnimatedGif && firstError instanceof CloudAiError) throw firstError;
  if (images.length) throw firstError instanceof ImageResultPersistenceError
    ? firstError : new ImageResultPersistenceError(firstError);
  return [];
}

export async function mirrorPublicGeneratedImageResultToStorage(
  source: string,
  index: number,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
) {
  try {
    const stableUrl = await persistGeneratedImageResultLocally(source, index, context);
    return await uploadStoredImageResultToStorage(stableUrl, index, context, false);
  } catch (error) {
    if ((error as { code?: string })?.code === 'IMAGE_DOWNLOAD_TOO_LARGE') throw error;
    console.warn('[image_result_persistence_fallback_attempt]', {
      ...imageResultPersistenceLogFields(context, index, 0),
      ...safeImageDeliveryError(error),
    });
    const fallbackUrl = await imageResultFallbackStore.createFallback(source);
    console.warn('[image_result_upstream_fallback_ready]', {
      ...imageResultPersistenceLogFields(context, index, 0),
    });
    return fallbackUrl;
  }
}

export async function mirrorInlineGeneratedImageResultToStorage(
  source: string,
  index = 0,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
) {
  const stableUrl = await persistGeneratedImageResultLocally(source, index, context);
  return uploadStoredImageResultToStorage(stableUrl, index, context, false);
}

export async function mirrorGeneratedImageResultToStorage(
  source: string,
  index: number,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(''),
) {
  if (isStoredImageResultUrl(source)) return uploadStoredImageResultToStorage(source, index, context);
  if (/^data:image\//i.test(source.trim())) {
    return mirrorInlineGeneratedImageResultToStorage(source, index, context);
  }
  return mirrorPublicGeneratedImageResultToStorage(source, index, context);
}

type GeneratedImageMirror = (
  source: string,
  index: number,
  context: ImageResultPersistenceContext,
) => Promise<string>;

export async function mirrorXaisImageResults(
  images: string[],
  providerName: string,
  mirrorImage: GeneratedImageMirror = mirrorGeneratedImageResultToStorage,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(providerName),
) {
  return mirrorGeneratedImageResults(images, providerName, mirrorImage, context);
}

export async function mirrorGeneratedImageResults(
  images: string[],
  providerName: string,
  mirrorImage: GeneratedImageMirror = mirrorGeneratedImageResultToStorage,
  context: ImageResultPersistenceContext = defaultImageResultPersistenceContext(providerName),
) {
  // Keep output order, wait for all output transfers, never submit new generations.
  const results = await Promise.allSettled(images.map(async (source, index) => mirrorImage(source.trim(), index, context)));
  const delivered: string[] = [];
  let firstError: unknown;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled' && result.value.trim()) delivered.push(result.value);
    else {
      const reason: unknown = result.status === 'rejected' ? result.reason : new Error('Empty delivered image');
      firstError ??= reason;
      console.warn('[image_result_mirror_failed]', {
        provider: providerName, ...imageResultPersistenceLogFields(context, index, 0),
        ...safeImageDeliveryError(reason),
      });
    }
  });
  if (delivered.length) {
    if (delivered.length < images.length) console.warn('[image_result_partial_delivery]', {
      clientRequestId: context.clientRequestId, requestedCount: images.length, deliveredCount: delivered.length,
    });
    // Existing settlement uses delivered count and releases the undelivered share.
    return delivered;
  }
  if (images.length) throw firstError instanceof ImageResultPersistenceError
    ? firstError : new ImageResultPersistenceError(firstError);
  return [];
}

function chromaKeyDistance(red: number, green: number, blue: number) {
  return Math.sqrt(
    (GPT_IMAGE_2_CHROMA_KEY.red - red) ** 2
    + (GPT_IMAGE_2_CHROMA_KEY.green - green) ** 2
    + (GPT_IMAGE_2_CHROMA_KEY.blue - blue) ** 2,
  );
}

function clampImageByte(value: number) {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export async function convertGptImage2ChromaKeyToTransparentPng(source: Buffer) {
  const decoded = await sharp(source)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = decoded.info;
  if (channels !== 4 || width <= 0 || height <= 0) {
    throw new Error('GPT Image 2 returned an image that could not be converted to RGBA');
  }

  const pixels = width * height;
  const raw = decoded.data;
  let existingTransparentPixels = 0;
  for (let offset = 3; offset < raw.length; offset += channels) {
    if (raw[offset]! < 250) existingTransparentPixels += 1;
  }
  if (existingTransparentPixels >= Math.max(8, Math.floor(pixels * 0.0001))) {
    return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
  }

  const borderBand = Math.max(1, Math.round(Math.min(width, height) * 0.02));
  let keyPixels = 0;
  let borderPixels = 0;
  let borderKeyPixels = 0;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const offset = pixel * channels;
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    const distance = chromaKeyDistance(raw[offset]!, raw[offset + 1]!, raw[offset + 2]!);
    const isKey = distance <= 88;
    if (isKey) keyPixels += 1;
    if (x < borderBand || x >= width - borderBand || y < borderBand || y >= height - borderBand) {
      borderPixels += 1;
      if (isKey) borderKeyPixels += 1;
    }
  }
  const keyRatio = keyPixels / pixels;
  const borderKeyRatio = borderPixels > 0 ? borderKeyPixels / borderPixels : 0;
  if (keyRatio < 0.005 && borderKeyRatio < 0.08) {
    throw new Error('GPT Image 2 did not return a usable chroma-key background; refusing to return a fake transparent PNG');
  }

  const fullyTransparentDistance = 24;
  const fullyOpaqueDistance = 110;
  let transparentPixels = 0;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const offset = pixel * channels;
    const red = raw[offset]!;
    const green = raw[offset + 1]!;
    const blue = raw[offset + 2]!;
    const distance = chromaKeyDistance(red, green, blue);
    const foregroundAlpha = Math.max(0, Math.min(1,
      (distance - fullyTransparentDistance) / (fullyOpaqueDistance - fullyTransparentDistance),
    ));
    if (foregroundAlpha >= 1) continue;
    const alpha = clampImageByte(255 * foregroundAlpha);
    raw[offset + 3] = alpha;
    if (alpha < 250) transparentPixels += 1;
    if (foregroundAlpha > 0.02) {
      raw[offset] = clampImageByte((red - GPT_IMAGE_2_CHROMA_KEY.red * (1 - foregroundAlpha)) / foregroundAlpha);
      raw[offset + 1] = clampImageByte((green - GPT_IMAGE_2_CHROMA_KEY.green * (1 - foregroundAlpha)) / foregroundAlpha);
      raw[offset + 2] = clampImageByte((blue - GPT_IMAGE_2_CHROMA_KEY.blue * (1 - foregroundAlpha)) / foregroundAlpha);
    }
  }
  if (transparentPixels < Math.max(8, Math.floor(pixels * 0.0001))) {
    throw new Error('GPT Image 2 background conversion produced no transparent pixels');
  }
  return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

async function readNewApiResultBytes(source: string, index: number) {
  if (isStoredImageResultUrl(source)) {
    const key = new URL(source).pathname.split('/').filter(Boolean).pop();
    const stored = key ? await getImageResult(key) : null;
    if (!stored) throw new Error('stored GPT Image 2 result is no longer available');
    return readFile(stored.path);
  }
  const staged = await stageNewApiEditImage(source, index, undefined, MAX_GENERATED_IMAGE_BYTES);
  try {
    if (staged.bytes) return staged.bytes;
    if (staged.path) return await readFile(staged.path);
    throw new Error('GPT Image 2 result returned no readable bytes');
  } finally {
    await staged.cleanup().catch(() => {});
  }
}

async function createTransparentGptImage2Result(source: string, index: number) {
  const sourceBytes = await readNewApiResultBytes(source, index);
  let png: Buffer;
  try {
    png = await convertGptImage2ChromaKeyToTransparentPng(sourceBytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/(?:did not return a usable chroma-key background|background conversion produced no transparent pixels)/i.test(message)) {
      throw error;
    }
    // The provider still produced a valid image. Transparency is best-effort:
    // never discard a paid generation just because its background cannot be
    // converted safely to alpha.
    console.warn('[gpt_image_2_transparency_fallback]', { index, error: message });
    return createImageResultFromResponse(new Response(new Uint8Array(sourceBytes), {
      headers: {
        'content-length': String(sourceBytes.byteLength),
      },
    }));
  }
  return createImageResultFromResponse(new Response(new Uint8Array(png), {
    headers: {
      'content-type': 'image/png',
      'content-length': String(png.byteLength),
    },
  }));
}

function newApiMultipartTextPart(boundary: string, name: string, value: string) {
  return Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    'utf8',
  );
}

function newApiMultipartFileHeader(boundary: string, image: StagedNewApiEditImage, fieldName = 'image') {
  return Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${image.filename}"\r\nContent-Type: ${image.mime}\r\n\r\n`,
    'utf8',
  );
}

function newApiEditFields(
  input: ImageInput,
  asyncOverride?: boolean,
  providerKind?: AiProviderChannel['kind'],
) {
  const body = buildNewApiImageGenerationBody(input, input.inputImages, asyncOverride, providerKind) as Record<string, unknown>;
  delete body.image;
  delete body.images;
  return Object.entries(body)
    .filter((entry): entry is [string, string | number | boolean] => (
      typeof entry[1] === 'string'
      || typeof entry[1] === 'number'
      || typeof entry[1] === 'boolean'
    ))
    .map(([name, value]) => [name, String(value)] as const);
}

function isUnsupportedNewApiAsyncParameter(error: unknown) {
  if (!(error instanceof UpstreamImageError) || ![400, 404, 405, 422].includes(error.status)) return false;
  return /(?:async|task).*(?:unsupported|unknown|invalid|not\s+allowed|not\s+support)|(?:unsupported|unknown|invalid).*(?:async|task)/i.test(error.message);
}

export function uselgImageRequestHeaders(input: Pick<
  ImageInput,
  'clientRequestId' | 'model' | 'prompt' | 'resolution' | 'aspectRatio' | 'outputFormat' | 'inputImages'
>, outputIndex = 0) {
  const requestFingerprint = createHash('sha256')
    .update(JSON.stringify({
      clientRequestId: input.clientRequestId.trim(),
      model: input.model.trim(),
      prompt: createHash('sha256').update(input.prompt.trim(), 'utf8').digest('hex'),
      resolution: String(input.resolution || '').trim().toLowerCase(),
      aspectRatio: input.aspectRatio,
      outputFormat: input.outputFormat,
      inputImages: input.inputImages.map((source) => createHash('sha256').update(source, 'utf8').digest('hex')),
      outputIndex,
    }), 'utf8')
    .digest('hex');
  return {
    'Idempotency-Key': requestFingerprint,
    'X-Request-Id': requestFingerprint,
    'Cache-Control': 'no-cache, no-store',
    Pragma: 'no-cache',
  };
}

function uselgIdempotencyHeaders(provider: Pick<AiProviderChannel, 'kind'>, input: ImageInput) {
  return provider.kind === 'USELG'
    ? uselgImageRequestHeaders(input)
    : undefined;
}

export function isNewApiReferenceProtocolCompatibilityError(error: unknown) {
  if (!(error instanceof UpstreamImageError)
    || ![400, 404, 405, 415, 422, 500, 501].includes(error.status)) return false;
  return /(?:referenceImages|referenceVideos).{0,320}referenceBlobs|referenceBlobs.{0,320}(?:referenceImages|referenceVideos)|unsupported field(?:\(s\))?.{0,160}(?:reference|image)|(?:images\/edits|image edits?).{0,160}(?:unsupported|not supported|unknown|invalid|not found|method not allowed)|(?:unsupported|not supported|unknown|invalid|not found|method not allowed).{0,160}(?:images\/edits|image edits?)/i
    .test(error.message);
}

async function requestNewApiImageWithAsyncFallback(
  preferAsync: boolean,
  request: (asyncOverride: boolean) => Promise<unknown>,
) {
  try {
    return await request(preferAsync);
  } catch (error) {
    if (!preferAsync || !isUnsupportedNewApiAsyncParameter(error)) throw error;
    return request(false);
  }
}

async function providerNewApiImageEditRequest(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  images: StagedNewApiEditImage[],
  asyncOverride?: boolean,
  options?: {
    body?: Record<string, unknown>;
    endpoint?: string;
    fieldName?: 'image[]';
    extraHeaders?: Record<string, string> | undefined;
    onResponseStatus?: ((status: number) => void) | undefined;
    timeoutMs?: number | undefined;
    diagnosticScope?: ImageResponseDiagnosticScope | undefined;
  },
) {
  const boundary = `inspiration-${randomUUID().replace(/-/g, '')}`;
  const fields = options?.body
    ? Object.entries(options.body).filter(([name, value]) => name !== 'image' && name !== 'images'
      && ['string', 'number', 'boolean'].includes(typeof value)).map(([name, value]) => [name, String(value)] as const)
    : newApiEditFields(input, asyncOverride, provider.kind);
  const textParts = fields.map(([name, value]) => (
    newApiMultipartTextPart(boundary, name, value)
  ));
  const fileHeaders = images.map((image) => newApiMultipartFileHeader(boundary, image, options?.fieldName));
  const fileFooters = images.map(() => Buffer.from('\r\n', 'utf8'));
  const closing = Buffer.from(`--${boundary}--\r\n`, 'utf8');
  const contentLength = textParts.reduce((total, part) => total + part.byteLength, 0)
    + images.reduce((total, image, index) => (
      total + fileHeaders[index]!.byteLength + image.size + fileFooters[index]!.byteLength
    ), 0)
    + closing.byteLength;
  const bodyStream = Readable.from((async function* multipartBody() {
    for (const part of textParts) yield part;
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index]!;
      yield fileHeaders[index]!;
      if (image.path) {
        for await (const chunk of createReadStream(image.path)) yield chunk;
      } else if (image.bytes) {
        yield image.bytes;
      }
      yield fileFooters[index]!;
    }
    yield closing;
  })());

  const controller = new AbortController();
  let rejectDeadline: (error: Error) => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const bounded = <T>(operation: Promise<T>) => Promise.race([operation, deadline]);
  const timeoutMs = options?.timeoutMs ?? IMAGE_GENERATION_TIMEOUT_MS;
  const timeout = setTimeout(() => {
    if (options?.diagnosticScope) options.diagnosticScope.timeoutTriggered = true;
    rejectDeadline(new ProviderResponseTimeoutError(timeoutMs));
    controller.abort();
  }, timeoutMs);
  try {
    const headers = upstreamHeaders(
      secrets,
      options?.extraHeaders ?? uselgIdempotencyHeaders(provider, input),
    );
    headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    headers.set('content-length', String(contentLength));
    const request: RequestInit & { duplex?: 'half' } = {
      method: 'POST',
      headers,
      body: Readable.toWeb(bodyStream) as unknown as BodyInit,
      redirect: 'error',
      signal: controller.signal,
      duplex: 'half',
    };
    const response = await bounded(fetch(providerRequestUrl(provider, options?.endpoint ?? '/v1/images/edits'), request));
    options?.onResponseStatus?.(response.status);
    if (options?.diagnosticScope) markImageResponseHeaders(options.diagnosticScope, response);
    const bodyStartedAt = performance.now();
    const text = await bounded(response.text());
    if (options?.diagnosticScope) markImageResponseBodyComplete(options.diagnosticScope, text, bodyStartedAt);
    const parseStartedAt = performance.now();
    const parsed = parseProviderResponse(text);
    if (options?.diagnosticScope) markImageResponseParseComplete(options.diagnosticScope, parsed, parseStartedAt);
    if (!response.ok) {
      throw new UpstreamImageError(
        response.status,
        upstreamErrorMessage(response.status, text),
        parseProviderValue(text),
      );
    }
    return withImagePollHint(parsed.value, response.headers.get('retry-after'));
  } catch (error) {
    if (error instanceof UpstreamImageError) throw error;
    throw new UpstreamImageError(0, error instanceof Error ? error.message : String(error), undefined, { cause: error });
  } finally {
    clearTimeout(timeout);
    bodyStream.destroy();
    await finished(bodyStream).catch(() => {});
  }
}

export async function generateNewApiImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  executionMode: 'INHERIT' | 'DIRECT' = 'INHERIT',
) {
  if (input.inputImages.some(source => !isSupportedNewApiImageReference(source))) {
    throw new CloudAiError(
      'invalid_image_reference',
      'NewAPI 生图参考图必须使用公网 HTTP URL 或图片 data URI',
      400,
    );
  }
  for (const source of input.inputImages.filter(isPublicNewApiImageReference)) {
    if (!storageService.tryResolveObjectKeyFromUrl(source)) {
      await assertPublicProviderUrl(source);
    }
  }
  const stagedImages: StagedNewApiEditImage[] = [];
  let started: unknown;
  let startError: unknown = null;
  const preferAsync = executionMode === 'INHERIT' && shouldUseNewApiAsyncImageTask(input);
  try {
    if (input.inputImages.length > 0) {
      for (let index = 0; index < input.inputImages.length; index += 1) {
        stagedImages.push(await stageNewApiEditImage(input.inputImages[index]!, index));
      }
      try {
        started = await requestNewApiImageWithAsyncFallback(
          preferAsync,
          asyncOverride => providerNewApiImageEditRequest(
            provider,
            secrets,
            input,
            stagedImages,
            asyncOverride,
          ),
        );
      } catch (error) {
        if (!isNewApiReferenceProtocolCompatibilityError(error)) throw error;
        if (provider.kind === 'USELG') throw error;
        if (newApiImageFamily(input.model) === 'gpt-image-2') {
          throw new CloudAiError(
            'provider_reference_edit_unsupported',
            `NewAPI 渠道 ${provider.name || provider.id} 不支持 GPT Image 2 参考图编辑，已停止该渠道，避免参考图被忽略`,
            502,
          );
        }
        console.warn('[newapi_image_reference_protocol_fallback]', {
          provider: provider.name,
          model: input.model,
          from: 'images/edits',
          to: 'images/generations',
          reason: error instanceof Error ? error.message.slice(0, 320) : String(error).slice(0, 320),
        });
        started = await requestNewApiImageWithAsyncFallback(
          preferAsync,
          asyncOverride => providerRequest(
            provider,
            secrets,
            '/v1/images/generations',
            buildNewApiImageGenerationBody(input, input.inputImages, asyncOverride, provider.kind),
            IMAGE_GENERATION_TIMEOUT_MS,
            uselgIdempotencyHeaders(provider, input),
          ),
        );
      }
    } else {
      const startGeneration = (asyncOverride: boolean) => providerRequest(
        provider,
        secrets,
        '/v1/images/generations',
        buildNewApiImageGenerationBody(input, input.inputImages, asyncOverride, provider.kind),
        IMAGE_GENERATION_TIMEOUT_MS,
        uselgIdempotencyHeaders(provider, input),
      );
      started = await requestNewApiImageWithAsyncFallback(preferAsync, startGeneration);
    }
  } catch (error) {
    startError = error;
  } finally {
    await Promise.all(stagedImages.map((image) => image.cleanup().catch(() => {})));
  }
  let images: string[];
  if (startError) {
    images = imagesFromUpstreamError(startError, input.inputImages, input.count);
    if (images.length === 0) {
      throw startError instanceof Error
        ? startError
        : new Error(typeof startError === 'string' ? startError : 'Image generation failed');
    }
  } else try {
    images = executionMode === 'DIRECT'
      ? uniqueImageAdapterImages(started, input.inputImages, input.count)
      : await resolveNewApiImageResponse(
        provider,
        secrets,
        started,
        input.inputImages,
        input.count,
      );
    if (!images.length) {
      throw new UpstreamImageError(
        502,
        'DIRECT image response did not contain a final image',
        started,
      );
    }
  } catch (error) {
    images = imagesFromUpstreamError(error, input.inputImages, input.count);
    if (images.length === 0) throw error;
  }
  const output: string[] = [];
  for (let index = 0; index < images.length; index += 1) {
    const source = images[index]!;
    if (requiresGptImage2AlphaPostProcessing(input)) {
      output.push(await createTransparentGptImage2Result(source, index));
      continue;
    }
    if (!isPublicNewApiImageReference(source) || isStoredImageResultUrl(source)) {
      output.push(source);
      continue;
    }
    let staged: StagedNewApiEditImage | null = null;
    try {
      staged = await stageNewApiEditImage(source, index, undefined, MAX_GENERATED_IMAGE_BYTES, true);
      output.push(await createImageResultFromFile(staged.path!, staged.mime, 'move'));
    } catch (error) {
      console.warn('[newapi_image_result_mirror_failed]', {
        provider: provider.name,
        index,
        ...safeImageDeliveryError(error),
      });
      if ((error as { code?: string })?.code === 'IMAGE_DOWNLOAD_TOO_LARGE') throw error;
      output.push(await imageResultFallbackStore.createFallback(source));
    } finally {
      if (staged) await staged.cleanup().catch(() => {});
    }
  }
  return output;
}

type StagedXaisReference = {
  path: string;
  mime: string;
  size: number;
  cleanup: () => Promise<void>;
};

function retryableXaisReferenceDownloadError(error: unknown) {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : JSON.stringify(error ?? '') ?? '';
  const statusMatch = message.match(/reference image HTTP (\d{3})/i);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  return /(?:abort|timed?\s*out|timeout|fetch failed|terminated|socket|connection|incomplete\s*read|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR|empty image bytes|valid image bytes|content-length mismatch)/i.test(message);
}

async function writeResponseBodyToFile(response: Response, path: string, maximumBytes = MAX_IMAGE_REFERENCE_BYTES) {
  if (!response.body) throw new Error('reference image response has no body');
  const declaredLength = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    void response.body.cancel().catch(() => {});
    throw Object.assign(new Error('image download exceeds the configured byte limit'), { code: 'IMAGE_DOWNLOAD_TOO_LARGE', maximumBytes, declaredLength });
  }

  const file = await open(path, 'w');
  const reader = response.body.getReader();
  const prefixChunks: Buffer[] = [];
  let prefixLength = 0;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw Object.assign(new Error('image download exceeds the configured byte limit'), { code: 'IMAGE_DOWNLOAD_TOO_LARGE', maximumBytes, downloadedBytes: total });
      }
      if (prefixLength < 512) {
        const prefix = Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, 512 - prefixLength));
        prefixChunks.push(Buffer.from(prefix));
        prefixLength += prefix.byteLength;
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new Error('reference image temporary file write failed');
        offset += bytesWritten;
      }
    }
  } finally {
    await file.close();
  }

  if (!total) throw new Error('reference URL returned empty image bytes');
  const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase() || '';
  if (
    Number.isFinite(declaredLength)
    && declaredLength > 0
    && (!contentEncoding || contentEncoding === 'identity')
    && total !== declaredLength
  ) {
    throw new Error(`reference image content-length mismatch: expected ${declaredLength}, received ${total}`);
  }
  const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
  const detectedMime = imageMimeFromBytes(Buffer.concat(prefixChunks));
  const mime = detectedMime || (headerMime.startsWith('image/') ? headerMime : '');
  if (!mime) throw new Error('reference URL did not return valid image bytes');
  return { mime, size: total };
}

async function downloadPublicImageReferenceToFile(
  source: string,
  path: string,
  timeoutMs = IMAGE_REFERENCE_FETCH_TIMEOUT_MS,
  maximumBytes = MAX_IMAGE_REFERENCE_BYTES,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = new URL(source);
    for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
      const currentUrl = current.toString();
      const objectKey = storageService.tryResolveObjectKeyFromUrl(currentUrl);
      if (objectKey) {
        return readStorageImageReference(
          objectKey,
          response => writeResponseBodyToFile(response, path, maximumBytes),
        );
      }
      await assertPublicProviderUrl(currentUrl);
      const response = await fetch(current, {
        method: 'GET',
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || redirectCount >= 3) throw new Error('reference image redirect is invalid');
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) throw new Error(`reference image HTTP ${response.status}`);
      return await writeResponseBodyToFile(response, path, maximumBytes);
    }
    throw new Error('reference image redirect limit exceeded');
  } finally {
    clearTimeout(timeout);
  }
}

export async function stageXaisPublicReference(
  source: string,
  wait: (milliseconds: number) => Promise<unknown> = delay,
): Promise<StagedXaisReference> {
  const directory = await mkdtemp(join(tmpdir(), 'inspiration-xais-ref-'));
  const path = join(directory, 'reference.bin');
  let lastError: unknown = null;
  try {
    for (let attempt = 0; attempt < XAIS_REFERENCE_DOWNLOAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await wait(XAIS_REFERENCE_DOWNLOAD_RETRY_DELAYS_MS[attempt - 1] ?? 1_500);
      try {
        const staged = await downloadPublicImageReferenceToFile(source, path);
        const fileSize = (await stat(path)).size;
        if (fileSize !== staged.size) {
          throw new Error(`reference image temporary file size mismatch: expected ${staged.size}, received ${fileSize}`);
        }
        return {
          path,
          mime: staged.mime,
          size: staged.size,
          cleanup: () => rm(directory, { recursive: true, force: true }),
        };
      } catch (error) {
        lastError = error;
        await rm(path, { force: true }).catch(() => {});
        if (!retryableXaisReferenceDownloadError(error) || attempt >= XAIS_REFERENCE_DOWNLOAD_ATTEMPTS - 1) {
          throw error;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(typeof lastError === 'string'
        ? lastError
        : JSON.stringify(lastError ?? 'reference image download failed') ?? 'reference image download failed');
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function resolveXaisModel(model: string) {
  const trimmed = model.trim();
  const exact = XAIS_MODEL_MAP[trimmed];
  if (exact) return exact;
  const token = imageModelToken(trimmed);
  if (/^(?:xais)?(?:nanobanana|nano)pro2k0?$/.test(token)) return 'Nano_Banana_Pro_2K_0';
  if (/^(?:xais)?(?:nanobanana|nano)pro4k0?$/.test(token)) return 'Nano_Banana_Pro_4K_0';
  if (/^(?:xais)?(?:nanobanana|nano)22k0?$/.test(token)) return 'Nano_Banana_2_2K_0';
  if (/^(?:xais)?(?:nanobanana|nano)24k0?$/.test(token)) return 'Nano_Banana_2_4K_0';
  if (/^(?:xais)?(?:img2|image2)2k$/.test(token)) return 'Image2_2K';
  if (/^(?:xais)?(?:img2|image2)4k$/.test(token)) return 'Image2_4K';
  if (/^(?:xais)?(?:img2|image2)2k(?:h|high|highquality)$/.test(token)) return 'Xais_Img2_2K_H';
  if (/^(?:xais)?(?:img2|image2)4k(?:h|high|highquality)$/.test(token)) return 'Xais_Img2_4K_H';
  return trimmed;
}

function isXaisWorkerModel(model: string) {
  return /^(?:Nano_Banana|Image2_|Xais_)/i.test(resolveXaisModel(model));
}

const XAIS_NANO_RATIO_OPTIONS = ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '21:9', '3:4', '1:4', '4:1', '1:8', '8:1'];
const XAIS_IMAGE2_1K_RATIO_OPTIONS = ['1:1', '9:16', '4:3', '3:4', '5:4'];
const XAIS_IMAGE2_2K_RATIO_OPTIONS = [
  '2048x2048', '2048x1152', '1152x2048', '2064x1376', '1376x2064', '2048x1536', '1536x2048',
  '2016x864', '864x2016', '2080x1664', '1664x2080', '2048x1024', '2064x688',
];
const XAIS_IMAGE2_4K_RATIO_OPTIONS = [
  '2880x2880', '3840x2160', '2160x3840', '3520x2352', '2352x3520', '3312x2480', '2480x3312',
  '3840x1648', '1648x3840', '3216x2576', '2576x3216', '3840x1920', '3840x1280', '1280x3840',
];

function ratioValue(value: string) {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(?::|x)\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return 1;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? width / height : 1;
}

export function resolveXaisWorkerRatio(model: string, aspectRatio: string) {
  const requestModel = resolveXaisModel(model);
  const options = /^Nano_Banana|^Xais_Nano_Lite/i.test(requestModel)
    ? XAIS_NANO_RATIO_OPTIONS
    : /(?:Img2|Image2)_.*4K/i.test(requestModel)
      ? XAIS_IMAGE2_4K_RATIO_OPTIONS
      : /(?:Img2|Image2)_.*2K/i.test(requestModel)
        ? XAIS_IMAGE2_2K_RATIO_OPTIONS
        : /(?:Img2|Image2)_.*1K/i.test(requestModel)
          ? XAIS_IMAGE2_1K_RATIO_OPTIONS
          : [];
  if (!options.length) return aspectRatio || '1:1';
  if (options.includes(aspectRatio)) return aspectRatio;
  const target = ratioValue(aspectRatio || '1:1');
  return options.reduce((best, option) => (
    Math.abs(ratioValue(option) - target) < Math.abs(ratioValue(best) - target) ? option : best
  ), options[0]!);
}

function isXaisOverloadMessage(value: unknown) {
  const message = value instanceof Error
    ? value.message
    : typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return /(?:busy|overload|overloaded|capacity|no available (?:worker|resource)|resource exhausted|temporarily unavailable|算力(?:紧张|不足|已满)|暂无可用算力|资源不足|系统繁忙|服务繁忙|排队已满)/i.test(message);
}

export function isRetryableXaisPollError(value: unknown) {
  if (value instanceof UpstreamImageError) {
    return value.status === 0
      || value.status === 408
      || value.status === 409
      || value.status === 425
      || value.status === 429
      || value.status >= 500;
  }
  const message = value instanceof Error
    ? value.message
    : typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return /(?:abort|timed?\s*out|timeout|fetch failed|network|connection|socket|temporar(?:y|ily)|ECONNRESET|ETIMEDOUT|EAI_AGAIN)/i.test(message);
}

function findXaisUploadTarget(value: unknown): { url: string; name: string } | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findXaisUploadTarget(item);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const url = [record.url, record.uploadUrl, record.upload_url]
    .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
  const name = [record.name, record.att, record.attachment, record.key]
    .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
  if (url && name) return { url: url.trim(), name: name.trim() };
  for (const key of ['data', 'result', 'upload', 'attachment']) {
    const found = findXaisUploadTarget(record[key]);
    if (found) return found;
  }
  return null;
}

function dataUrlImageBytes(source: string, maximumBytes = MAX_IMAGE_REFERENCE_BYTES) {
  const match = source.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\s]+)$/i);
  if (!match) throw new Error('reference image is not a supported data URL');
  const mime = match[1]!.toLowerCase();
  const encoded = match[2]!.replace(/\s+/g, '');
  // Node accepts unpadded input and stops at the first padding character.
  // Bound even the decoder's temporary allocation for a long padding suffix.
  const padding = encoded.indexOf('=');
  const length = padding < 0 ? encoded.length : padding;
  if (Math.floor(length * 3 / 4) > maximumBytes) throw new Error('reference image size is invalid');
  const bytes = Buffer.from(encoded.slice(0, length), 'base64');
  if (!bytes.length || bytes.length > maximumBytes) throw new Error('reference image size is invalid');
  return { bytes, mime };
}

function xaisAttachmentCacheKey(provider: AiProviderChannel, source: string) {
  return `${provider.id}:${createHash('sha256').update(source).digest('hex')}`;
}

function readCachedXaisAttachment(key: string) {
  const cached = xaisAttachmentCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    xaisAttachmentCache.delete(key);
    return null;
  }
  return cached.name;
}

function cacheXaisAttachment(key: string, name: string) {
  xaisAttachmentCache.set(key, { name, expiresAt: Date.now() + XAIS_ATTACHMENT_CACHE_TTL_MS });
  while (xaisAttachmentCache.size > XAIS_ATTACHMENT_CACHE_MAX_ENTRIES) {
    const oldest = xaisAttachmentCache.keys().next().value;
    if (typeof oldest !== 'string') break;
    xaisAttachmentCache.delete(oldest);
  }
}

async function performXaisReferenceUpload(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  trimmed: string,
) {
  const inline = /^data:image\//i.test(trimmed) ? dataUrlImageBytes(trimmed) : null;
  const staged = inline ? null : await stageXaisPublicReference(trimmed);
  const mime = inline?.mime ?? staged!.mime;
  const size = inline?.bytes.byteLength ?? staged!.size;
  const extension = mime.includes('png') ? 'png'
    : mime.includes('webp') ? 'webp'
      : mime.includes('gif') ? 'gif' : 'jpg';
  try {
    const uploadValue = await providerRequest(
      provider,
      secrets,
      `/xais/fileAttachmentUploadUrl?ext=${encodeURIComponent(extension)}`,
      undefined,
      30_000,
    );
    const upload = findXaisUploadTarget(uploadValue);
    if (!upload) throw new Error('XAIS reference upload URL response is missing url/name');
    await assertPublicProviderUrl(upload.url);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);
    const fileStream = staged ? createReadStream(staged.path) : null;
    try {
      const body: BodyInit = fileStream
        ? Readable.toWeb(fileStream) as unknown as BodyInit
        : inline!.bytes;
      const request: RequestInit & { duplex?: 'half' } = {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(size),
        },
        body,
        redirect: 'error',
        signal: controller.signal,
        ...(fileStream ? { duplex: 'half' as const } : {}),
      };
      const response = await fetch(upload.url, request);
      if (!response.ok) throw new Error(`XAIS reference upload failed with HTTP ${response.status}`);
    } finally {
      clearTimeout(timeout);
      fileStream?.destroy();
    }
    await confirmXaisReferenceAttachment(provider, secrets, upload.name);
    return upload.name;
  } finally {
    await staged?.cleanup().catch(() => {});
  }
}

async function uploadXaisReferenceImage(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  source: string,
) {
  const trimmed = source.trim();
  if (!/^(?:https?:|data:image\/)/i.test(trimmed)) return trimmed;
  const cacheKey = xaisAttachmentCacheKey(provider, trimmed);
  const cached = readCachedXaisAttachment(cacheKey);
  if (cached) return cached;
  const pending = pendingXaisAttachmentUploads.get(cacheKey);
  if (pending) return pending;

  const upload = performXaisReferenceUpload(provider, secrets, trimmed)
    .then((name) => {
      cacheXaisAttachment(cacheKey, name);
      return name;
    })
    .finally(() => pendingXaisAttachmentUploads.delete(cacheKey));
  pendingXaisAttachmentUploads.set(cacheKey, upload);
  return upload;
}

async function uploadXaisReferenceImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  sources: string[],
) {
  const output: string[] = [];
  for (let index = 0; index < sources.length; index += XAIS_ATTACHMENT_UPLOAD_CONCURRENCY) {
    output.push(...await Promise.all(
      sources
        .slice(index, index + XAIS_ATTACHMENT_UPLOAD_CONCURRENCY)
        .map((source) => uploadXaisReferenceImage(provider, secrets, source)),
    ));
  }
  return output;
}

function getTaskId(value: unknown): string {
  if (!value) return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = getTaskId(item);
      if (found) return found;
    }
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value).trim().replace(/^"+|"+$/g, '');
  }
  if (typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['task_id', 'taskId', 'taskid', 'id']) {
    const candidate = record[key];
    if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate).trim();
  }
  for (const key of ['data', 'result', 'results', 'task', 'tasks', 'response']) {
    const found = getTaskId(record[key]);
    if (found) return found;
  }
  return '';
}

export const parseXaisTaskId = getTaskId;

function isXaisPendingMessage(value: string) {
  return /(?:pending|queued|queue|running|processing|in[_\s-]?progress|progress|waiting|not\s+ready|not\s+finished|unfinished|no\s+result|no\s+output|empty\s+result|result\s+empty)/i.test(value);
}

function normalizeXaisFailure(value: string) {
  const normalized = value.trim();
  if (!normalized || /^unknown error$/i.test(normalized) || isXaisPendingMessage(normalized)) return '';
  return normalized;
}

const VIDEO_FAILURE_STATES = new Set([
  'failed',
  'failure',
  'error',
  'cancelled',
  'canceled',
  'rejected',
  'aborted',
  'expired',
  'timeout',
  'timed_out',
]);

const normalizeTaskState = (value: unknown) => (
  typeof value === 'string'
    ? value.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : ''
);

const isFailureTaskState = (state: string) => (
  VIDEO_FAILURE_STATES.has(state)
  || /(?:^|_)(?:failed|failure|error|cancelled|canceled|rejected|aborted|expired|timeout|timed_out)(?:_|$)/.test(state)
);

const VIDEO_SUCCESS_STATES = new Set([
  'success',
  'succeeded',
  'complete',
  'completed',
  'done',
  'finished',
]);

const VIDEO_PENDING_STATES = new Set([
  'queued', 'pending', 'accepted', 'submitted', 'processing', 'running',
  'in_progress', 'preparing', 'waiting',
]);

function videoTaskState(value: unknown, depth = 0): string {
  if (!value || typeof value !== 'object' || depth > 8) return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const state = videoTaskState(item, depth + 1);
      if (state) return state;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  const direct = normalizeTaskState(
    record.status
      ?? record.state
      ?? record.task_status
      ?? record.taskStatus
      ?? record.phase,
  );
  if (direct) return direct;
  for (const key of ['data', 'result', 'results', 'task', 'tasks', 'response', 'payload', 'upstream']) {
    const state = videoTaskState(record[key], depth + 1);
    if (state) return state;
  }
  return '';
}

function isVideoSuccessState(value: unknown) {
  return VIDEO_SUCCESS_STATES.has(videoTaskState(value));
}

function isStoredVideoResultUrl(value: string) {
  return /\/v1\/ai\/video-results\//i.test(value);
}

function isVideoMediaUrl(value: string) {
  if (/^data:video\//i.test(value)) return true;
  try {
    const pathname = new URL(value).pathname;
    return isStoredVideoResultUrl(value) || /\.(?:avi|m4v|mov|mp4|webm)$/i.test(pathname);
  } catch {
    return false;
  }
}

export function getDeliverableVideoSources(value: unknown) {
  const sources = Array.from(new Set(collectGeneratedVideoStrings(value)));
  const stable = sources.filter(isStoredVideoResultUrl);
  return (stable.length > 0 ? stable : sources).filter(isVideoMediaUrl);
}

const MINIMAX_H3_VIDEO_URL_KEYS = /^(?:video_url|videoUrl|download_url|downloadUrl|file_url|fileUrl|content_url|contentUrl|url)$/i;
const MINIMAX_H3_VIDEO_CONTAINER_KEYS = /^(?:content|result|results|output|outputs|video|videos|download|downloads|file|files)$/i;
const MINIMAX_H3_FILE_ID_KEYS = /^(?:file_id|fileId)$/i;

/**
 * MiniMax H3's successful query response commonly returns either
 * `content.url`/`download_url` without a `.mp4` suffix or only a `file_id`.
 * Keep this extractor scoped to the H3 response shape; accepting arbitrary
 * extensionless URLs in the generic extractor would mistake task/API URLs for
 * media (and would also re-ingest reference videos).
 */
export function collectMiniMaxH3VideoSources(
  value: unknown,
  output: string[] = [],
  trusted = false,
  depth = 0,
): string[] {
  if (!value || depth > 10) return output;
  if (typeof value === 'string') {
    const source = value.trim();
    if (trusted && (/^data:video\//i.test(source) || /^https?:\/\//i.test(source))) {
      output.push(source);
    }
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMiniMaxH3VideoSources(item, output, trusted, depth + 1);
    return output;
  }
  if (typeof value !== 'object') return output;
  const record = value as Record<string, unknown>;
  const role = typeof record.role === 'string' ? record.role.trim().toLowerCase() : '';
  const isReferenceMedia = /^(?:reference_|first_frame|last_frame)/.test(role);
  for (const [key, nested] of Object.entries(record)) {
    if (isReferenceMedia && /^(?:image_url|video_url|audio_url)$/i.test(key)) continue;
    if (VIDEO_REFERENCE_KEYS.test(key) && !/^video_url$/i.test(key)) continue;
    const keyTrusted = trusted
      || MINIMAX_H3_VIDEO_URL_KEYS.test(key)
      || MINIMAX_H3_VIDEO_CONTAINER_KEYS.test(key);
    collectMiniMaxH3VideoSources(nested, output, keyTrusted, depth + 1);
  }
  return Array.from(new Set(output));
}

export function collectMiniMaxH3FileIds(
  value: unknown,
  output: string[] = [],
  depth = 0,
): string[] {
  if (!value || depth > 10) return output;
  if (Array.isArray(value)) {
    for (const item of value) collectMiniMaxH3FileIds(item, output, depth + 1);
    return Array.from(new Set(output));
  }
  if (typeof value !== 'object') return output;
  const record = value as Record<string, unknown>;
  const role = typeof record.role === 'string' ? record.role.trim().toLowerCase() : '';
  const isReferenceMedia = /^(?:reference_|first_frame|last_frame)/.test(role);
  for (const [key, nested] of Object.entries(record)) {
    if (isReferenceMedia && /^(?:image|video|audio)_?file_?id$/i.test(key)) continue;
    if (MINIMAX_H3_FILE_ID_KEYS.test(key)
      && (typeof nested === 'string' || typeof nested === 'number')) {
      const fileId = String(nested).trim();
      if (fileId) output.push(fileId);
      continue;
    }
    collectMiniMaxH3FileIds(nested, output, depth + 1);
  }
  return Array.from(new Set(output));
}

/** A task receipt, status message, or ordinary API URL is not deliverable media. */
export function hasDeliverableVideoResult(value: unknown) {
  return getDeliverableVideoSources(value).length > 0;
}

export type LegacyVideoSubmitResponseKind = 'deliverable' | 'async-task-receipt' | 'invalid';

export function classifyLegacyVideoSubmitResponse(value: unknown): {
  kind: LegacyVideoSubmitResponseKind;
  taskIds: string[];
  sources: string[];
} {
  const taskIds = collectTaskIdsFromValue(value);
  const sources = getDeliverableVideoSources(value);
  const state = videoTaskState(value);
  const explicitSuccess = isVideoSuccessState(value);
  if (sources.length > 0 && (taskIds.length === 0 || explicitSuccess || !VIDEO_PENDING_STATES.has(state))) {
    return { kind: 'deliverable', taskIds, sources };
  }
  if (taskIds.length > 0) return { kind: 'async-task-receipt', taskIds, sources: [] };
  return { kind: 'invalid', taskIds, sources: [] };
}

/** True only when the task-scoped payload is terminal and contains media. */
export function isMiniMaxVideoTaskReadyForSettlement(value: unknown) {
  return isVideoSuccessState(value) && hasDeliverableVideoResult(value);
}

const VIDEO_TASK_ID_KEYS = [
  'task_id',
  'taskId',
  'taskid',
  'video_generation_id',
  'videoGenerationId',
  'video_id',
  'videoId',
  'job_id',
  'jobId',
  'generation_id',
  'generationId',
] as const;

function directVideoTaskIds(value: Record<string, unknown>) {
  const taskIds = VIDEO_TASK_ID_KEYS
    .map(key => value[key])
    .filter((candidate): candidate is string | number => (
      typeof candidate === 'string' || typeof candidate === 'number'
    ))
    .map(candidate => String(candidate).trim())
    .filter(Boolean);
  const genericId = value.id;
  if (typeof genericId === 'string' || typeof genericId === 'number') {
    const normalized = String(genericId).trim();
    if (normalized) taskIds.push(normalized);
  }
  return Array.from(new Set(taskIds));
}

function hasDirectVideoTaskState(value: Record<string, unknown>) {
  return ['status', 'state', 'task_status', 'taskStatus', 'phase']
    .some(key => typeof value[key] === 'string');
}

function pruneMismatchedVideoTasks(
  value: unknown,
  expectedTaskId: string,
  depth = 0,
): unknown {
  if (!value || typeof value !== 'object' || depth > 10) return value;
  if (Array.isArray(value)) {
    return value
      .map(item => pruneMismatchedVideoTasks(item, expectedTaskId, depth + 1))
      .filter(item => item !== undefined);
  }

  const record = value as Record<string, unknown>;
  const taskIds = VIDEO_TASK_ID_KEYS
    .map(key => record[key])
    .filter((candidate): candidate is string | number => (
      typeof candidate === 'string' || typeof candidate === 'number'
    ))
    .map(candidate => String(candidate).trim())
    .filter(Boolean);
  if (hasDirectVideoTaskState(record)
    && (typeof record.id === 'string' || typeof record.id === 'number')) {
    taskIds.push(String(record.id).trim());
  }
  if (taskIds.length > 0 && !taskIds.includes(expectedTaskId)) return undefined;

  return Object.fromEntries(Object.entries(record).flatMap(([key, nested]) => {
    const scoped = pruneMismatchedVideoTasks(nested, expectedTaskId, depth + 1);
    return scoped === undefined ? [] : [[key, scoped]];
  }));
}

function findVideoTaskPayload(
  value: unknown,
  expectedTaskId: string,
  depth = 0,
): unknown {
  if (!value || typeof value !== 'object' || depth > 10) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const matched = findVideoTaskPayload(item, expectedTaskId, depth + 1);
      if (matched !== undefined) return matched;
    }
    return undefined;
  }

  const record = value as Record<string, unknown>;
  // Prefer the narrowest matching task object over an outer response wrapper.
  // H3 may return current and historical jobs together in one response.
  for (const nested of Object.values(record)) {
    if (!nested || typeof nested !== 'object') continue;
    const matched = findVideoTaskPayload(nested, expectedTaskId, depth + 1);
    if (matched !== undefined) return matched;
  }

  return directVideoTaskIds(record).includes(expectedTaskId)
    ? pruneMismatchedVideoTasks(record, expectedTaskId, depth)
    : undefined;
}

/**
 * Select only the H3 task requested by the client. This keeps historical task
 * failures and result URLs from affecting the current task or its OSS mirror.
 */
export function selectVideoTaskPayload(value: unknown, taskId: string): unknown {
  const expectedTaskId = String(taskId || '').trim();
  if (!expectedTaskId) return undefined;
  return findVideoTaskPayload(value, expectedTaskId);
}

/**
 * A newly accepted MiniMax task can be briefly absent from the provider's
 * query response. Keep polling with a task-scoped, media-free placeholder
 * instead of treating historical rows as the current task or failing early.
 */
export function scopeMiniMaxVideoStatusPayload(value: unknown, taskId: string): unknown {
  const expectedTaskId = String(taskId || '').trim();
  if (!expectedTaskId) return undefined;
  return selectVideoTaskPayload(value, expectedTaskId) ?? {
    task_id: expectedTaskId,
    status: 'processing',
  };
}

function hasVideoTaskBinding(value: unknown, expectedTaskId: string) {
  return collectTaskIdsFromValue(value).includes(expectedTaskId);
}

export function findVideoTaskEnvelope(value: unknown, expectedTaskId: string, depth = 0): unknown {
  if (!value || typeof value !== 'object' || depth > 10) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findVideoTaskEnvelope(item, expectedTaskId, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  // A Metaso list response can contain several `items[].id` rows. Search for
  // the narrow matching task before treating the outer list wrapper as bound;
  // otherwise an old failed row can mask the current successful row.
  for (const nested of Object.values(record)) {
    const found = findVideoTaskEnvelope(nested, expectedTaskId, depth + 1);
    if (found === undefined) continue;
    if (record.walletVideoResults
      || record.video_url
      || record.videoUrl
      || record.result_url
      || record.resultUrl
      || record.cos_url
      || record.cosUrl) return record;
    return found;
  }
  if (hasVideoTaskBinding(record, expectedTaskId)) return record;
  return undefined;
}

export function mergeLegacyVideoStatusResult(
  previous: unknown,
  taskId: string,
  statusEnvelope: Record<string, unknown>,
  excludedTaskIds: string[] = [],
) {
  const previousRecord = previous && typeof previous === 'object' && !Array.isArray(previous)
    ? previous as Record<string, unknown>
    : {};
  const previousResults: unknown[] = Array.isArray(previousRecord.results)
    ? previousRecord.results as unknown[]
    : [];
  const statusSource = [
    statusEnvelope.video_url,
    statusEnvelope.videoUrl,
    statusEnvelope.result_url,
    statusEnvelope.resultUrl,
    statusEnvelope.cos_url,
    statusEnvelope.cosUrl,
  ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const currentTaskResult = {
    task_id: taskId,
    taskId,
    status: statusEnvelope.status,
    ...(statusSource ? {
      video_url: statusSource,
      videoUrl: statusSource,
      result_url: statusSource,
      resultUrl: statusSource,
      cos_url: statusSource,
      cosUrl: statusSource,
      walletVideoResults: Array.isArray(statusEnvelope.walletVideoResults)
        ? statusEnvelope.walletVideoResults
        : [statusSource],
    } : {}),
    ...(statusEnvelope.upstream !== undefined ? { upstream: statusEnvelope.upstream } : {}),
  };
  const replaced = previousResults.map(item => hasVideoTaskBinding(item, taskId) ? currentTaskResult : item);
  if (!replaced.some(item => hasVideoTaskBinding(item, taskId))) replaced.push(currentTaskResult);
  // `videoStatusEnvelope` uses the caller's task id as its public `task_id`.
  // Newer clients may use their slot/clientRequestId there while the provider
  // task id lives in `upstreamTaskIds`. Do not persist that synthetic id as an
  // upstream task binding, otherwise the next poll can query the wrong task
  // and the request can never satisfy the final-delivery check.
  const excluded = new Set(excludedTaskIds.map(value => String(value || '').trim()).filter(Boolean));
  const allTaskIds = Array.from(new Set([
    ...collectTaskIdsFromValue(previous),
    ...(Array.isArray(statusEnvelope.upstreamTaskIds)
      ? statusEnvelope.upstreamTaskIds
        .filter((value): value is string | number => typeof value === 'string' || typeof value === 'number')
        .map(value => String(value).trim())
      : []),
    taskId,
  ])).filter(value => !excluded.has(value));
  const allSources = replaced.flatMap(item => getDeliverableVideoSources(item));
  return {
    ...previousRecord,
    task_id: taskId,
    taskId,
    status: statusEnvelope.status,
    results: replaced,
    upstreamTaskIds: allTaskIds.length > 0 ? allTaskIds : [taskId],
    ...(statusEnvelope.status === 'succeeded' && allSources.length > 0 ? {
      walletVideoResults: Array.from(new Set(allSources)),
      video_url: allSources[0],
      videoUrl: allSources[0],
      result_url: allSources[0],
      resultUrl: allSources[0],
      cos_url: allSources[0],
      cosUrl: allSources[0],
    } : {
      walletVideoResults: undefined,
      video_url: undefined,
      videoUrl: undefined,
      result_url: undefined,
      resultUrl: undefined,
      cos_url: undefined,
      cosUrl: undefined,
    }),
    ...(statusEnvelope.upstream !== undefined ? { upstream: statusEnvelope.upstream } : {}),
  };
}

function getVideoTerminalFailure(value: unknown) {
  const state = videoTaskState(value);
  // A request-level error envelope does not prove the job itself failed.
  return isFailureTaskState(state) ? getFailure(value) || state : '';
}

function getFailure(value: unknown, depth = 0): string {
  if (!value || typeof value !== 'object' || depth > 8) return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = getFailure(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  for (const key of [
    'error',
    'err',
    'fail_reason',
    'failure_reason',
    'failureReason',
    'error_message',
    'errorMessage',
  ]) {
    const candidate = record[key];
    if (typeof candidate === 'string') {
      const failure = normalizeXaisFailure(candidate);
      if (failure) return failure;
    } else if (candidate && typeof candidate === 'object') {
      const candidateRecord = candidate as Record<string, unknown>;
      const providerCode = imageProviderFailureCode(candidateRecord.code);
      for (const messageKey of ['message', 'msg', 'detail']) {
        const message = candidateRecord[messageKey];
        if (typeof message !== 'string') continue;
        const failure = normalizeXaisFailure(message);
        if (failure) return providerCode ? `${providerCode}: ${failure}` : failure;
      }
      if (providerCode) return providerCode;
      const found = getFailure(candidate, depth + 1);
      if (found) return found;
    }
  }
  const state = normalizeTaskState(
    record.status
      ?? record.state
      ?? record.task_status
      ?? record.taskStatus
      ?? record.phase,
  );
  if (isFailureTaskState(state)) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate !== 'string') continue;
      const failure = normalizeXaisFailure(candidate);
      if (failure) return failure;
    }
    return state;
  }
  if (record.success === false || record.ok === false) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate !== 'string') continue;
      const failure = normalizeXaisFailure(candidate);
      if (failure) return failure;
    }
    return 'upstream request failed';
  }
  const numericCode = Number(record.code ?? record.statusCode ?? record.errorCode ?? record.status);
  if (Number.isFinite(numericCode) && numericCode >= 400) {
    for (const key of ['message', 'msg', 'detail']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return `HTTP ${numericCode}`;
  }
  for (const [key, nested] of Object.entries(record)) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (
      normalizedKey === 'data'
      || normalizedKey === 'result'
      || normalizedKey === 'results'
      || normalizedKey === 'task'
      || normalizedKey === 'tasks'
      || normalizedKey === 'response'
      || normalizedKey === 'payload'
      || normalizedKey === 'job'
      || normalizedKey === 'operation'
      || normalizedKey === 'meta'
      || (nested && typeof nested === 'object')
    ) {
      const found = getFailure(nested, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function collectAttachmentIds(value: unknown, output: string[] = [], trusted = false): string[] {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim().replace(/^"+|"+$/g, '');
    if (trusted && text && text.length <= 512 && !/^(?:https?:|data:)/i.test(text)) output.push(text);
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentIds(item, output, trusted);
    return output;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      collectAttachmentIds(nested, output, trusted || /^(result|results|att|atts|attachment|attachments|output|outputs|file|files|url|urls|uri|uris|href|download|downloads)$/i.test(key));
    }
  }
  return Array.from(new Set(output));
}

const delay = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function xaisAttachmentRegistrationUrls(value: unknown) {
  return uniqueImages(value, [], 8).filter((url) => /^https?:\/\//i.test(url));
}

export async function confirmXaisReferenceAttachment(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  attachmentName: string,
  wait: (milliseconds: number) => Promise<unknown> = delay,
) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < XAIS_ATTACHMENT_REGISTRATION_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await wait(600 * attempt);
    try {
      const registered = await providerRequest(
        provider,
        secrets,
        `/xais/attUrls?att=${encodeURIComponent(attachmentName)}`,
        undefined,
        30_000,
      );
      const failure = getFailure(registered);
      if (failure) throw new Error(failure);
      if (xaisAttachmentRegistrationUrls(registered).length === 0) {
        throw new Error('XAIS attachment registration did not resolve an image URL');
      }
      return;
    } catch (error) {
      lastError = error;
    }
  }
  const detail = lastError instanceof Error
    ? lastError.message
    : typeof lastError === 'string' ? lastError : JSON.stringify(lastError ?? 'unknown error');
  throw new Error(`XAIS reference attachment registration failed: ${detail}`);
}

async function startXaisWorkerTaskWithRetry(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  body: unknown,
) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await delay(1_800 * attempt);
    try {
      const started = await providerRequest(provider, secrets, '/xais/workerTaskStart', body, 90_000);
      const failure = getFailure(started);
      if (!failure) return started;
      lastError = new Error(failure);
      if (!isXaisOverloadMessage(failure)) throw lastError;
    } catch (error) {
      lastError = error;
      if (!isXaisOverloadMessage(error)) throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(typeof lastError === 'string' ? lastError : JSON.stringify(lastError ?? 'XAIS worker task failed'));
}

export async function runXaisWorkerTask(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  const model = preserveUpstreamModel ? input.model : resolveXaisModel(input.model);
  const isNanoModel = /(?:Nano_Banana|Xais_Nano)/i.test(model);
  const isNanoLiteModel = /Lite/i.test(model);
  const referenceInputs = await uploadXaisReferenceImages(
    provider,
    secrets,
    input.inputImages,
  );
  const started = await startXaisWorkerTaskWithRetry(provider, secrets, {
    prompt: input.prompt,
    model,
    ratio: resolveXaisWorkerRatio(model, input.aspectRatio),
    ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}),
    ...(referenceInputs.length ? { ref: referenceInputs } : {}),
    ...(!isNanoModel ? { client: 'XAIS' } : {}),
    custom_field: {
      outputFormat: input.outputFormat === 'png'
        ? 'image/png'
        : input.outputFormat === 'webp' ? 'image/webp' : 'image/jpeg',
      ...(input.background === 'transparent' ? { background: 'transparent' } : {}),
      ...(!isNanoModel || isNanoLiteModel ? { quality: /_H$/i.test(model) ? 'high' : 'medium' } : {}),
    },
  });
  const immediate = uniqueImages(started, input.inputImages, 1);
  if (immediate.length) return immediate[0]!;
  const startFailure = getFailure(started);
  if (startFailure) throw new UpstreamImageError(502, startFailure, started);
  const taskId = getTaskId(started);
  if (!taskId) {
    throw new UpstreamImageError(502, 'Xais 没有返回任务 ID', started);
  }
  const deadline = Date.now() + IMAGE_GENERATION_TIMEOUT_MS;
  let lastTransientError: unknown = null;
  const reads = legacyImageTaskReads(taskId, `/xais/workerTaskWait?json=1&id=${encodeURIComponent(taskId)}`);
  let pollAttempt = 0;
  while (Date.now() < deadline) {
    if (pollAttempt > 0) await delay(XAIS_IMAGE_TASK_POLL_INTERVAL_MS);
    pollAttempt += 1;
    let waited: unknown = null;
    try {
      waited = await providerRequest(
        provider,
        secrets,
        reads.identity.statusUrl,
        undefined,
        XAIS_IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS,
      );
      lastTransientError = null;
    } catch (error) {
      if (!isRetryableXaisPollError(error) && !isTransientImageReadError(error, true)) throw error;
      lastTransientError = error;
    }
    if (waited !== null && !imageLookupMiss(waited)) {
      const failure = getFailure(waited);
      if (failure) throw new ImageTaskTerminalFailureError(taskId, newApiImageTaskState(waited) || 'failed', new Error(failure));
      const images = uniqueImages(waited, input.inputImages, 1);
      if (images.length) return images[0]!;
    }
    const attachments = Array.from(new Set([
      taskId,
      ...collectAttachmentIds(waited),
    ]));
    for (const attachment of attachments) {
      let resolved: unknown;
      try {
        resolved = await providerRequest(
          provider,
          secrets,
          `/xais/attUrls?att=${encodeURIComponent(attachment)}`,
          undefined,
          XAIS_IMAGE_TASK_POLL_REQUEST_TIMEOUT_MS,
        );
        lastTransientError = null;
      } catch (error) {
        const isTaskIdProbe = attachment === taskId;
        const isAuthorizationFailure = error instanceof UpstreamImageError
          && (error.status === 401 || error.status === 403);
        if (isAuthorizationFailure || (!isTaskIdProbe && !isRetryableXaisPollError(error) && !isTransientImageReadError(error, true))) throw error;
        lastTransientError = error;
        continue;
      }
      const resolvedImages = uniqueImages(resolved, input.inputImages, 1);
      if (resolvedImages.length) return resolvedImages[0]!;
    }
    const state = newApiImageTaskState(waited);
    if (!state || imageLookupMiss(waited) || /^(?:completed|complete|succeeded|success|finished|done)$/.test(state)) reads.missing('result', lastTransientError);
    else reads.pending();
  }
  throw reads.expired(lastTransientError);
}

async function generateXaisImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  preserveUpstreamModel = false,
) {
  const upstreamModel = preserveUpstreamModel ? input.model : resolveXaisModel(input.model);
  const workerModel = preserveUpstreamModel
    ? /^(?:Nano_Banana|Image2_|Xais_)/i.test(upstreamModel)
    : isXaisWorkerModel(input.model);
  if (workerModel) {
    const results: string[] = [];
    for (let index = 0; index < input.count; index += 1) {
      try { results.push(await runXaisWorkerTask(provider, secrets, input, preserveUpstreamModel)); }
      catch (error) {
        if (results.length) break;
        throw error;
      }
    }
    return Array.from(new Set(results)).slice(0, input.count);
  }
  try {
    const value = await providerRequest(provider, secrets, '/v1/images/generations', {
      model: upstreamModel,
      prompt: promptWithConstraints(input),
      n: input.count,
      size: sizeFromRatio(input.aspectRatio),
      ...(input.outputFormat === 'png' || input.background === 'transparent'
        ? { output_format: 'png', background: 'transparent' }
        : {}),
      response_format: 'url',
    }, IMAGE_GENERATION_TIMEOUT_MS);
    const images = uniqueImages(value, input.inputImages, input.count);
    if (images.length) return images;
  } catch (error) {
    if (error instanceof UpstreamImageError && error.status === 401) throw error;
  }
  const value = await providerRequest(provider, secrets, '/v1/chat/completions', {
    model: upstreamModel,
    ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}),
    messages: [{ role: 'user', content: chatContent(input) }],
    stream: false,
    max_tokens: 8192,
  }, IMAGE_GENERATION_TIMEOUT_MS);
  return uniqueImages(value, input.inputImages, input.count);
}

async function reserveImageCredits(
  prisma: PrismaClient,
  input: ImageInput,
  pricingSnapshot?: PricingSnapshot,
  canonicalModelKey?: string,
) {
  const fallbackUnitCredits = pricingSnapshot
    ? null
    : defaultImageUnitCredits(canonicalModelKey ?? input.model, input.resolution);
  const fullEstimate = pricingSnapshot
    ? calculateSnapshotCharge(pricingSnapshot)
    : null;
  const fallbackEstimated = fallbackUnitCredits
    ? (fallbackUnitCredits * BigInt(input.count)).toString()
    : null;
  const unitCredits = pricingSnapshot
    ? calculateSnapshotCharge({ ...pricingSnapshot, request: { ...pricingSnapshot.request, count: 1 } }).totalCredits
    : fallbackUnitCredits!.toString();
  const reservation = await prisma.$transaction(async (transaction) => {
    let existing = await transaction.aiRequest.findUnique({
      select: { id: true, status: true, result: true, pricingSnapshot: true, billingMemberId: true },
      where: { userId_clientRequestId: { userId: input.userId, clientRequestId: input.clientRequestId } },
    });
    if (existing?.status === 'SUCCEEDED') {
      const result = parseWalletImageGenerationResult(
        storageService.rewriteStoredUrls(existing.result) as Prisma.JsonValue | null,
      );
      if (result) return { replayResult: result } as const;
    }
    const previousSnapshot = existing?.pricingSnapshot as PricingSnapshot | null;
    const previousResult = existing?.result as Prisma.JsonObject | null;
    const operationReceipt = typeof pricingSnapshot?.request.operationUnitCredits === 'string'
      || typeof previousSnapshot?.request?.operationUnitCredits === 'string'
      || previousResult?.imageOperationVersion === 1;
    const reusableRequest = existing?.status === 'FAILED' && !operationReceipt
      ? existing
      : null;
    const billingMemberId = selectedMember(input.userId);
    const billing = billingAccount(transaction, input.userId, billingMemberId);
    if (reusableRequest) {
      if ((reusableRequest.billingMemberId ?? null) !== billingMemberId) {
        throw new CloudAiError('duplicate_request', '原请求的扣款账户不同，请新建请求。', 409);
      }
      const claimedRetry = await transaction.aiRequest.updateMany({
        where: { id: reusableRequest.id, userId: input.userId, capability: 'IMAGE', status: 'FAILED' },
        data: { status: 'RESERVED' },
      });
      if (claimedRetry.count !== 1) throw new CloudAiError('duplicate_request', '该生图重试已经由另一个请求接管', 409);
      existing = null;
    }
    if (existing) throw new CloudAiError('duplicate_request', '该生图请求已经提交过', 409);
    const membershipQuota = !billingMemberId && pricingSnapshot
      ? await reserveMembershipQuota(transaction, {
        userId: input.userId,
        snapshot: pricingSnapshot,
        requestedUnits: BigInt(input.count),
      })
      : null;
    const reservationSnapshot = pricingSnapshot
      ? withMembershipQuota(pricingSnapshot, membershipQuota)
      : undefined;
    const estimated = fullEstimate
      ? applyMembershipQuotaCharge(
        fullEstimate,
        membershipQuota,
        BigInt(input.count),
        BigInt(membershipQuota?.reservedUnits ?? '0'),
      ).totalCredits
      : fallbackEstimated!;
    const estimatedCredits = creditDecimal(estimated);
    const updated = await billing.debit(estimatedCredits, { availableCredits: { decrement: estimatedCredits }, reservedCredits: { increment: estimatedCredits } }, true);
    if (updated.count !== 1) throw new CloudAiError('insufficient_credits', '授权钱包余额不足', 402);
    const wallet = await billing.balance();
    if (reusableRequest) {
      const request = await transaction.aiRequest.update({
        select: { id: true },
        where: { id: reusableRequest.id },
        data: {
          status: 'RESERVED',
          logicalModel: canonicalModelKey ?? input.model,
          ...(reservationSnapshot ? {
            canonicalModelId: reservationSnapshot.canonicalModelId,
            routeId: reservationSnapshot.routeId,
            priceVersionId: reservationSnapshot.priceVersionId,
            pricingSnapshot: toInputJson(reservationSnapshot),
          } : {}),
          estimatedCredits,
          chargedCredits: creditDecimal(0),
          result: Prisma.DbNull,
          chargeBreakdown: Prisma.DbNull,
          completedAt: null,
        },
      });
      await billing.record({
        data: {
          userId: input.userId,
          requestId: request.id,
          type: 'RESERVE',
          amount: estimatedCredits.negated(),
          balanceAfter: wallet.availableCredits,
          description: '生图重试预扣',
        },
      });
      return { requestId: request.id, estimated, unitCredits, pricingSnapshot: reservationSnapshot };
    }
    const request = await transaction.aiRequest.create({
      select: { id: true },
      data: {
        userId: input.userId,
        clientRequestId: input.clientRequestId,
        billingMemberId,
        capability: 'IMAGE',
        logicalModel: canonicalModelKey ?? input.model,
        ...(reservationSnapshot ? {
          canonicalModelId: reservationSnapshot.canonicalModelId,
          routeId: reservationSnapshot.routeId,
          priceVersionId: reservationSnapshot.priceVersionId,
          pricingSnapshot: toInputJson(reservationSnapshot),
        } : {}),
        status: 'RESERVED',
        estimatedCredits,
      },
    });
    await billing.record({
      data: {
        userId: input.userId,
        requestId: request.id,
        type: 'RESERVE',
        amount: estimatedCredits.negated(),
        balanceAfter: wallet.availableCredits,
        description: `生图预扣 ${input.count} 张`,
      },
    });
    return { requestId: request.id, estimated, unitCredits, pricingSnapshot: reservationSnapshot };
  });
  if ('replayResult' in reservation) return reservation;
  return reservation;
}

function collectTaskIdsFromValue(value: unknown, output = new Set<string>(), depth = 0): string[] {
  if (depth > 8 || value === null || value === undefined) return Array.from(output);
  if (Array.isArray(value)) {
    value.forEach(item => collectTaskIdsFromValue(item, output, depth + 1));
    return Array.from(output);
  }
  if (typeof value !== 'object') return Array.from(output);
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const isVideoTaskIdKey = VIDEO_TASK_ID_KEYS.some(candidate => (
      candidate.toLowerCase().replace(/[\s-]+/g, '_') === normalizedKey
    ));
    // Metaso's H3 list response uses `items[].id` together with a direct
    // status field instead of `task_id`. Treat that shape as a task binding,
    // but do not collect arbitrary file/request ids that lack task state.
    const isGenericVideoTaskId = normalizedKey === 'id'
      && hasDirectVideoTaskState(value as Record<string, unknown>);
    if ((isVideoTaskIdKey || isGenericVideoTaskId || /^(?:task[_-]?ids|upstream[_-]?task[_-]?ids)$/i.test(key))
      && (typeof nested === 'string' || typeof nested === 'number')) {
      const taskId = String(nested).trim();
      if (taskId) output.add(taskId);
    }
    if (/^(?:task[_-]?ids|upstream[_-]?task[_-]?ids)$/i.test(key) && Array.isArray(nested)) {
      nested.forEach(candidate => {
        if (typeof candidate === 'string' || typeof candidate === 'number') {
          const taskId = String(candidate).trim();
          if (taskId) output.add(taskId);
        }
      });
    }
    if (nested && typeof nested === 'object') collectTaskIdsFromValue(nested, output, depth + 1);
  }
  return Array.from(output);
}

async function settleImageCredits(
  prisma: PrismaClient,
  input: ImageInput,
  requestId: string,
  unitCredits: string,
  generatedCount: number,
  result: Omit<WalletImageGenerationResult, 'chargedCredits'> & { imageOperationContext?: ImageOperationContext },
  pricingSnapshot?: PricingSnapshot,
  actualRouteId?: string | null,
) {
  const billingSnapshot = pricingSnapshot && actualRouteId !== undefined
    ? { ...pricingSnapshot, routeId: actualRouteId }
    : pricingSnapshot;
  const fullBreakdown = billingSnapshot
    ? calculateSnapshotCharge(billingSnapshot, { generatedCount })
    : {
      schemaVersion: 1 as const,
      model: input.model,
      modality: 'image' as const,
      route: null,
      priceVersion: 0,
      billingType: 'legacy',
      quantity: String(generatedCount),
      baseCharge: creditDecimal(unitCredits).mul(generatedCount).toFixed(6),
      surcharges: [],
      totalCredits: creditDecimal(unitCredits).mul(generatedCount).toFixed(6),
      details: { resolution: input.resolution ?? '2k', generatedCount },
    };
  let settledCredits = creditDecimal(0);
  await prisma.$transaction(async (transaction) => {
    const request = await transaction.aiRequest.findUnique({ where: { id: requestId },
      select: { userId: true, status: true, pricingSnapshot: true, estimatedCredits: true, billingMemberId: true } });
    if (!request
      || request.userId !== input.userId
      || (request.status !== 'RESERVED' && request.status !== 'PROCESSING')) {
      throw new CloudAiError('image_request_not_active', '该生图请求已结束', 409);
    }
    const quota = membershipQuotaFromPricingSnapshot(request.pricingSnapshot);
    const actualUnits = membershipQuotaSettlementUnits('IMAGE_COUNT', fullBreakdown);
    const freeUnits = await settleMembershipQuota(
      transaction,
      input.userId,
      request.pricingSnapshot,
      actualUnits,
    );
    const breakdown = applyMembershipQuotaCharge(fullBreakdown, quota, actualUnits, freeUnits);
    const estimatedCredits = creditDecimal(request.estimatedCredits);
    const chargedCredits = creditDecimal(breakdown.totalCredits);
    const refundCredits = estimatedCredits.minus(chargedCredits);
    const claimed = await transaction.aiRequest.updateMany({
      where: { id: requestId, userId: input.userId, status: { in: ['RESERVED', 'PROCESSING'] } },
      data: {
        status: 'SUCCEEDED',
        chargedCredits,
        ...(actualRouteId !== undefined ? { routeId: actualRouteId } : {}),
        chargeBreakdown: toInputJson(breakdown),
        result: {
          ...result,
          chargedCredits: serializeCredit(chargedCredits),
        } satisfies Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
    if (claimed.count !== 1) throw new CloudAiError('image_request_not_active', '该生图请求已结束', 409);
    settledCredits = chargedCredits;
    if (billingSnapshot && catalogDelegateAvailable(prisma)) {
      await transaction.aiBillingSettlement.create({
        data: {
          requestId,
          canonicalModelId: billingSnapshot.canonicalModelId,
          routeId: billingSnapshot.routeId,
          priceVersionId: billingSnapshot.priceVersionId,
          chargedCredits,
          breakdown: toInputJson(breakdown),
        },
      });
    }
    const billing = billingAccount(transaction, input.userId, request.billingMemberId);
    const wallet = await billing.change({
        reservedCredits: { decrement: estimatedCredits },
        ...(refundCredits.gt(0) ? { availableCredits: { increment: refundCredits } } : {}),
        lifetimeConsumed: { increment: chargedCredits },
      });
    await billing.record({
      data: {
        userId: input.userId,
        requestId,
        type: 'CHARGE',
        amount: chargedCredits,
        balanceAfter: wallet.availableCredits,
        description: `生图结算 ${generatedCount} 张`,
      },
    });
    if (refundCredits.gt(0)) {
      await billing.record({
        data: {
          userId: input.userId,
          requestId,
          type: 'RELEASE',
          amount: refundCredits,
          balanceAfter: wallet.availableCredits,
          description: '生图未返回完整数量，释放剩余额度',
        },
      });
    }
  });
  return serializeCredit(settledCredits);
}

async function releaseImageCredits(
  prisma: PrismaClient,
  input: ImageInput,
  requestId: string,
  estimated: string,
  failureDiagnostic?: FailureDiagnostic,
) {
  const estimatedCredits = creditDecimal(estimated);
  await prisma.$transaction(async (transaction) => {
    const request = await transaction.aiRequest.findUnique({ where: { id: requestId },
      select: { userId: true, status: true, pricingSnapshot: true, estimatedCredits: true, billingMemberId: true } });
    if (!request || request.userId !== input.userId || (request.status !== 'RESERVED' && request.status !== 'PROCESSING')) return;
    await releaseMembershipQuota(transaction, request.pricingSnapshot);
    const claimed = await transaction.aiRequest.updateMany({
      where: { id: requestId, userId: input.userId, status: { in: ['RESERVED', 'PROCESSING'] } },
      data: {
        status: 'FAILED', completedAt: new Date(),
        ...(failureDiagnostic ? { failureDiagnostic: toInputJson(failureDiagnostic) } : {}),
      },
    });
    if (claimed.count !== 1) return;
    const billing = billingAccount(transaction, input.userId, request.billingMemberId);
    const wallet = await billing.change({ availableCredits: { increment: estimatedCredits }, reservedCredits: { decrement: estimatedCredits } });
    await billing.record({
      data: {
        userId: input.userId,
        requestId,
        type: 'RELEASE',
        amount: estimatedCredits,
        balanceAfter: wallet.availableCredits,
        description: '生图失败，释放预扣额度',
      },
    });
  });
}

function effectiveImageInputForProvider(
  provider: AiProviderChannel,
  input: ImageInput,
  routeCapabilitiesOverride?: unknown,
) {
  if (provider.kind === 'XAIS' && input.inputImages.length > 8) {
    throw new CloudAiError('invalid_request', 'XAIS 生图最多支持 8 张参考图', 400);
  }
  const isImage2OneKOnly = provider.capabilities.includes('IMAGE_GPT_1K')
    && !provider.capabilities.includes('IMAGE_GPT')
    && !provider.capabilities.includes('IMAGE');
  const isBananaDualTwoKOnly = (
    provider.capabilities.includes('IMAGE_NANO_BANANA_DUAL_2K')
      || provider.capabilities.includes('IMAGE_NANO_BANANA_PRO_1K')
  )
    && !provider.capabilities.includes('IMAGE_NANO_BANANA')
    && !provider.capabilities.includes('IMAGE_NANO_BANANA_2')
    && !provider.capabilities.includes('IMAGE');
  const routeCapabilities = normalizePublicModelCapabilities(routeCapabilitiesOverride);
  // This route-level flag selects the reference-image protocol. Keep public
  // quality, output limits and billing on the canonical model capabilities.
  const routeImageEdit = routeCapabilities.supportsImageEdit;
  const canonicalCapabilities = input.imageCapabilities
    && typeof input.imageCapabilities === 'object'
    && !Array.isArray(input.imageCapabilities)
    ? input.imageCapabilities as Record<string, unknown>
    : {};
  const routeResolutions = Array.isArray(routeCapabilities.resolutions)
    ? routeCapabilities.resolutions.map(item => String(item).trim().toLowerCase()).filter(Boolean)
    : [];
  const routeDefaultResolution = routeResolutions.length === 1 ? routeResolutions[0] : undefined;
  return {
    ...input,
    ...(typeof routeImageEdit === 'boolean' ? {
      imageCapabilities: { ...canonicalCapabilities, supportsImageEdit: routeImageEdit },
    } : {}),
    model: input.clientPlatform === 'tablet' && provider.kind === 'XAIS'
      ? resolveXaisPublicImageModel(input.model, input.resolution)
      : resolveImageModel(provider, input.model, input.inputImages.length > 0),
    ...(!input.resolution && routeDefaultResolution ? { resolution: routeDefaultResolution } : {}),
    ...(isImage2OneKOnly && !input.resolution && !routeDefaultResolution ? { resolution: '1k' } : {}),
    ...(isBananaDualTwoKOnly && !input.resolution && !routeDefaultResolution ? { resolution: '2k' } : {}),
  };
}

export function splitTabletImageProviderInputs(input: ImageInput): ImageInput[] {
  if (input.clientPlatform !== 'tablet' || input.count <= 1) return [input];
  return Array.from({ length: input.count }, (_, index) => {
    const suffix = `:output:${index + 1}`;
    const requestId = `${input.clientRequestId.slice(0, Math.max(1, 128 - suffix.length))}${suffix}`;
    return {
      ...input,
      clientRequestId: requestId,
      count: 1,
    };
  });
}

export function boundProviderImageResults(images: string[], count: number) {
  return Array.from(new Set(images)).slice(0, Math.max(0, count));
}

export async function prepareRouteImageAdapterRequest(
  provider: AiProviderChannel,
  input: ImageInput,
  route: ImageAdapterRouteContext,
  preparedReferences?: string[],
) {
  if (input.model !== route.upstreamModel) {
    throw new ImageAdapterError(
      'IMAGE_MODEL_IDENTITY_MISMATCH',
      `Selected route model ${route.upstreamModel} changed to ${input.model} before adapter dispatch`,
    );
  }
  const adapter = getImageModelAdapter(route.adapterKey);
  const references = preparedReferences ?? (adapter.execution === 'gemini-native'
    ? await Promise.all(input.inputImages.map(materializeNewApiReferenceImage))
    : input.inputImages);
  const adapterInput = {
    requestedCanonicalModel: route.requestedCanonicalModel,
    resolvedCanonicalModel: route.resolvedCanonicalModel,
    canonicalModelId: route.canonicalModelId,
    canonicalModelKey: route.canonicalModelKey,
    routeId: route.routeId,
    channelId: route.channelId,
    upstreamModel: route.upstreamModel,
    // This upstream owns version/size handling. Do not append natural-language
    // constraints after a user's native Midjourney parameters.
    prompt: imageAdapterConfig(route.adapterConfig).referenceSerializer === 'multipart_image_array' ? input.prompt.trim()
      : isUselgMidjourneyFull(provider, route) ? uselgMidjourneyFullPrompt(input.prompt)
      : aiMediaMidjourneyPrompt(isUselgMidjourneyImagine(provider, route)
        ? input.prompt.trim() : promptWithConstraints(input, provider.kind), provider, input, route),
    ...(input.negativePrompt ? { negativePrompt: input.negativePrompt } : {}),
    references,
    ...(input.resolution ? { resolution: input.resolution } : {}),
    aspectRatio: input.aspectRatio,
    count: input.count,
    outputFormat: input.outputFormat,
    ...(input.background ? { background: input.background } : {}),
    adapterConfig: route.adapterConfig,
    capabilities: input.imageCapabilities,
    ...(input.quality ? { quality: input.quality } : {}),
  };
  // Validate the existing route contract before downloading or creating any
  // temporary references. A missing serializer must never be guessed.
  const prepared = prepareImageAdapterRequest(adapter, adapterInput);
  if (!prepared || !references.length) return prepared;
  const config = imageAdapterConfig(route.adapterConfig);
  const configuredGenericDataUrl = adapter.key === 'GENERIC_OPENAI_IMAGE'
    && config.referenceSerializer !== 'multipart_image_array'
    && config.referenceTransport === 'data_url' && !usesSeedreamReferences(adapter.key, route.upstreamModel);
  if (configuredGenericDataUrl) {
    if (references.length > 5) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', '该路由的 Data URL 参考图最多支持 5 张。', prepared.endpoint);
    }
    const converted: string[] = [];
    for (const source of references) converted.push((await prepareGenericImageDataUrlReference(source)).value);
    const convertedRequest = prepareImageAdapterRequest(adapter, { ...adapterInput, references: converted });
    return convertedRequest ? { ...convertedRequest, preparedReferences: converted } : null;
  }
  if (config.referenceSerializer === 'multipart_image_array' || preparedReferences || !usesSeedreamReferences(adapter.key, route.upstreamModel)) return prepared;
  const transport = seedreamReferenceTransport(config);
  const converted: string[] = [];
  try {
    // Bound per-request memory use while materializing multiple references.
    for (const [index, source] of references.entries()) {
      const reference = await prepareSeedreamReference(source, transport);
      converted.push(reference.value);
      console.info('[image_adapter_reference_prepared]', {
        clientRequestId: input.clientRequestId,
        providerId: provider.id,
        routeId: route.routeId,
        adapterKey: adapter.key,
        configuredModel: route.upstreamModel,
        submittedModel: prepared.submittedModel,
        referenceIndex: index,
        referenceSourceType: input.referenceSourceTypes?.[index] ?? referenceSourceType(source),
        referenceTransport: transport,
        referenceSerializer: config.referenceSerializer,
        mime: reference.mime,
        sizeBytes: reference.sizeBytes,
      });
    }
    const convertedRequest = prepareImageAdapterRequest(adapter, { ...adapterInput, references: converted });
    return convertedRequest ? { ...convertedRequest, preparedReferences: converted } : null;
  } catch (error) {
    if (transport === 'public_https') await Promise.all(converted.map(removeProviderReference));
    console.warn('[image_adapter_reference_preparation_failed]', {
      clientRequestId: input.clientRequestId,
      routeId: route.routeId,
      adapterKey: adapter.key,
      referenceSourceType: input.referenceSourceTypes?.[converted.length] ?? referenceSourceType(references[converted.length] ?? ''),
      referenceTransport: transport,
    });
    throw error;
  }
}

async function markImageRequestProcessing(
  prisma: PrismaClient,
  userId: string,
  requestId: string,
) {
  await prisma.$transaction(async (transaction) => {
    await transaction.aiRequest.updateMany({
      where: {
        id: requestId,
        userId,
        status: { in: ['RESERVED', 'PROCESSING'] },
      },
      data: { status: 'PROCESSING' },
    });
  });
}

async function rememberImageTaskIdentity(
  prisma: PrismaClient,
  userId: string,
  requestId: string,
  identity: {
    taskId: string;
    statusUrl: string;
    profile: ImageTaskExecutionConfig['profile'];
    directImageSources?: string[];
    clientRequestId: string;
    providerId?: string;
    routeId?: string | null;
    submittedModel?: string;
    executionConfig?: unknown;
    taskMetadata?: ImageTaskMetadata;
    imageOperationContext?: ImageOperationContext;
  },
) {
  await prisma.$transaction(async (transaction) => {
    const current = await transaction.aiRequest.findFirst({
      where: { id: requestId, userId, status: 'PROCESSING' },
      select: { result: true },
    });
    if (!current) return;
    const currentResult = current.result && typeof current.result === 'object' && !Array.isArray(current.result)
      ? current.result as Record<string, unknown>
      : {};
    const priorTasks: unknown[] = Array.isArray(currentResult.tasks) ? currentResult.tasks : [];
    await transaction.aiRequest.updateMany({
      where: { id: requestId, userId, status: 'PROCESSING' },
      data: {
        result: toInputJson({
          ...(identity.taskMetadata ? { taskMetadata: identity.taskMetadata } : {}),
          ...(identity.imageOperationContext ? { imageOperationContext: identity.imageOperationContext } : {}),
          kind: 'image_task_submission',
          state: 'PROCESSING',
          tasks: [
            ...priorTasks,
            {
              taskId: identity.taskId,
              statusUrl: identity.statusUrl,
              ...(identity.directImageSources ? { directImageSources: identity.directImageSources } : {}),
              profile: identity.profile,
              clientRequestId: identity.clientRequestId,
              providerId: identity.providerId,
              routeId: identity.routeId,
              submittedModel: identity.submittedModel,
              executionConfig: identity.executionConfig,
              submittedAt: new Date().toISOString(),
            },
          ],
        }),
      },
    });
  });
}

type ImageAdapterRequest = (
  path: string,
  body?: unknown,
  timeoutOverrideMs?: number,
  extraHeaders?: Record<string, string>,
  onResponseStatus?: (status: number) => void,
  diagnosticScope?: ImageResponseDiagnosticScope,
) => Promise<unknown>;

type PreparedImageAdapterExecutionOptions = {
  request?: ImageAdapterRequest;
  wait?: (milliseconds: number) => Promise<unknown>;
  onTaskMetadata?: (metadata: ImageTaskMetadata) => void;
  onTaskSubmitted?: (identity: {
    taskId: string;
    statusUrl: string;
    profile: ImageTaskExecutionConfig['profile'];
    directImageSources?: string[];
    taskMetadata?: ImageTaskMetadata;
    imageOperationContext?: ImageOperationContext;
  }) => Promise<void>;
};

function withImageTaskParameter(
  body: Record<string, unknown>,
  name: string | undefined,
  value: unknown,
) {
  if (!name) return { ...body };
  const output: Record<string, unknown> = { ...body };
  const segments = name.split('.').filter(Boolean);
  let cursor = output;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const current = cursor[segment];
    const next = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...current as Record<string, unknown> }
      : {};
    cursor[segment] = next;
    cursor = next;
  }
  cursor[segments.at(-1)!] = value;
  return output;
}

function directPreparedImageResults(
  started: unknown,
  inputImages: string[],
  count: number,
) {
  const summary = summarizeUselgImageStatus(started, inputImages, count);
  const prioritizedAssets = prioritizedUselgAssetImages(summary.assets, count);
  const images = prioritizedAssets.images.length
    ? prioritizedAssets.images
    : uniqueImageAdapterImages(started, inputImages, count);
  if (!images.length) {
    throw new UpstreamImageError(
      502,
      'DIRECT image response did not contain a final image; task polling is disabled for this Route',
      started,
    );
  }
  return images;
}

function imageAdapterSubmitDiagnosticEndpoint(provider: AiProviderChannel, endpoint: string) {
  const safeUrl = imageTaskDiagnosticUrl(provider, endpoint);
  if (/^https?:\/\//i.test(endpoint) || !safeUrl) return safeUrl;
  // Keep the established relative submit-path log contract while removing any
  // query credentials and fragment from the actual upstream endpoint.
  return new URL(safeUrl).pathname;
}

function imageAdapterPostDiagnostics(
  provider: Pick<AiProviderChannel, 'kind'>,
  secrets: ProviderSecrets,
  body: Record<string, unknown>,
) {
  const headerNames = Object.keys(secrets.headers).map(name => name.toLowerCase());
  return {
    providerKind: provider.kind,
    requestBodyFingerprint: createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex'),
    hasConfiguredIdempotencyHeader: headerNames.includes('idempotency-key'),
    hasConfiguredRequestIdHeader: headerNames.includes('x-request-id'),
  };
}

export async function generatePreparedImageAdapterImages(
  provider: AiProviderChannel,
  secrets: ProviderSecrets,
  input: ImageInput,
  prepared: PreparedImageAdapterRequest,
  route?: ImageAdapterRouteContext,
  options?: PreparedImageAdapterExecutionOptions,
) {
  const scopedReceiptHeaders = aiMediaMidjourneyRequestHeaders(provider, input, route)
    ?? uselgMidjourneyImagineHeaders(provider, input, route)
    ?? uselgMidjourneyFullHeaders(provider, input, route)
    ?? genericImageRequestHeaders(provider, input, route);
  const executionMode = imageRouteExecutionMode(route?.executionMode);
  const fileRoute = ['GENERIC_OPENAI_IMAGE', 'SEEDREAM_IMAGES_API'].includes(prepared.adapterKey)
    && imageAdapterConfig(route?.adapterConfig).referenceSerializer === 'multipart_image_array';
  const resultLimit = fileRoute ? 1 : imageResultLimit(input.imageCapabilities, input.count);
  if (fileRoute && executionMode !== 'TASK') throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID',
    'Multipart file-array routes require TASK execution to preserve accepted receipts');
  const midjourneyFullTask = isUselgMidjourneyFull(provider, route);
  if (midjourneyFullTask && executionMode !== 'TASK') {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID',
      'Midjourney V8.2-full 请使用异步 TASK 执行方式，不能配置为 DIRECT 或 INHERIT。', prepared.endpoint);
  }
  if (isUselgMidjourneyImagine(provider, route) && executionMode !== 'TASK') {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID',
      'Midjourney V8.2 Imagine requires asynchronous TASK execution, not DIRECT or INHERIT.', prepared.endpoint);
  }
  const request: ImageAdapterRequest = options?.request ?? (prepared.contentType === 'multipart/form-data'
    ? async (path, body, timeoutOverrideMs, extraHeaders, onResponseStatus, diagnosticScope) => {
      if (body === undefined) return providerRequest(provider, secrets, path, undefined, timeoutOverrideMs, extraHeaders, onResponseStatus, diagnosticScope);
      const staged: StagedNewApiEditImage[] = [];
      try {
        for (const [index, source] of (prepared.fileReferences ?? []).entries()) {
          staged.push(await stageMultipartImageReference(source, index));
        }
        return await providerNewApiImageEditRequest(provider, secrets, input, staged, undefined, {
          body: body as Record<string, unknown>, endpoint: path, fieldName: 'image[]', extraHeaders,
          timeoutMs: timeoutOverrideMs, diagnosticScope, onResponseStatus,
        });
      } finally { await Promise.all(staged.map(image => image.cleanup().catch(() => {}))); }
    }
    : prepared.execution === 'gemini-native'
    ? (path, body, timeoutOverrideMs, extraHeaders, _onResponseStatus, diagnosticScope) => bigmodelRequest(
      provider,
      secrets,
      path,
      body,
      extraHeaders,
      timeoutOverrideMs,
      diagnosticScope,
      input.resolution?.trim().toLowerCase() === '8k' ? { maxResponseBytes: GEMINI_NATIVE_RESPONSE_MAX_BYTES } : undefined,
    )
    : (path, body, timeoutOverrideMs, extraHeaders, onResponseStatus, diagnosticScope) => providerRequest(
      provider,
      secrets,
      path,
      body,
      timeoutOverrideMs,
      extraHeaders,
      onResponseStatus,
      diagnosticScope,
    ));

  // INHERIT deliberately retains the historical adapter behavior: the first
  // request may wait for the full generation timeout and the old resolver may
  // consume either a direct response or provider-returned task controls.
  if (executionMode === 'INHERIT' || executionMode === 'DIRECT') {
    const images: string[] = [];
    const requestCount = prepared.execution === 'gemini-native' ? input.count : 1;
    for (let index = 0; index < requestCount; index += 1) {
      const submission = {
        clientRequestId: input.clientRequestId,
        canonicalModel: route?.canonicalModelKey ?? input.model,
        routeId: route?.routeId ?? '', providerId: provider.id,
        adapterKey: prepared.adapterKey, executionMode, endpoint: imageAdapterSubmitDiagnosticEndpoint(provider, prepared.endpoint),
        outputIndex: index, method: 'POST',
      };
      console.info('[image_adapter_submit_started]', {
        ...submission, ...imageAdapterPostDiagnostics(provider, secrets, prepared.body),
      });
      const submitStartedAt = Date.now();
      const started = scopedReceiptHeaders
        ? await request(prepared.endpoint, prepared.body, IMAGE_GENERATION_TIMEOUT_MS, scopedReceiptHeaders)
        : await request(prepared.endpoint, prepared.body, IMAGE_GENERATION_TIMEOUT_MS);
      console.info('[image_adapter_submit_completed]', {
        ...submission, durationMs: Date.now() - submitStartedAt,
        taskId: getTaskId(started), state: newApiImageTaskState(started),
      });
      const expectedCount = prepared.execution === 'gemini-native' ? 1 : resultLimit;
      images.push(...(executionMode === 'DIRECT'
        ? directPreparedImageResults(started, input.inputImages, expectedCount)
        : await resolveImageAdapterResponse(
          provider,
          secrets,
          started,
          input.inputImages,
          expectedCount,
          options?.wait,
          (path, body, timeoutOverrideMs) => request(path, body, timeoutOverrideMs),
        )));
    }
    return images;
  }

  const rawTaskConfig = route?.executionConfig;
  const seedreamImagesTask = prepared.execution === 'images-api'
    && (prepared.adapterKey === 'SEEDREAM_IMAGES_API' || imageModelToken(prepared.submittedModel).startsWith('seedream'));
  const taskConfigForNormalization = prepared.adapterKey === 'SEEDREAM_IMAGES_API'
    && rawTaskConfig && typeof rawTaskConfig === 'object' && !Array.isArray(rawTaskConfig)
    && typeof (rawTaskConfig as Record<string, unknown>).submitEndpoint !== 'string'
    ? { ...(rawTaskConfig as Record<string, unknown>), submitEndpoint: prepared.endpoint }
    : rawTaskConfig;
  const image25Task = isGptImage25Identity(input.model, prepared.submittedModel, route?.canonicalModelKey);
  const executionConfig = normalizeImageTaskExecutionConfig(taskConfigForNormalization, {
    modelIdentities: [input.model, prepared.submittedModel, route?.canonicalModelKey],
    ...(seedreamImagesTask ? {
      submitEndpoint: prepared.endpoint,
      statusEndpointTemplate: '/v1/images/tasks/{taskId}?view=summary',
      asyncParameterName: 'async',
    } : {}),
  });
  const explicitTaskConfig = taskConfigForNormalization && typeof taskConfigForNormalization === 'object' && !Array.isArray(taskConfigForNormalization)
    ? taskConfigForNormalization as Record<string, unknown> : {};
  // A protocol default must not override an explicit adapter-level async flag.
  // Explicit execution parameters still take precedence over the adapter body.
  if (image25Task && executionConfig.asyncParameterName === 'async'
    && explicitTaskConfig.asyncParameterName == null
    && explicitTaskConfig.asyncParameterValue == null
    && typeof prepared.body.async === 'boolean') {
    executionConfig.asyncParameterValue = prepared.body.async;
  }
  if (executionConfig.profile === 'USELG_IMAGE_TASK' && provider.kind !== 'USELG') {
    throw new ImageAdapterError(
      'IMAGE_ADAPTER_CONFIG_INVALID',
      'USELG_IMAGE_TASK may only be used with a USELG provider channel',
      executionConfig.submitEndpoint,
    );
  }

  const adapterExecutionStartedAt = Date.now();
  // Images API adapters choose generation vs edit from the actual reference
  // payload. Replace a generic route's ordinary generation endpoint with its
  // prepared edit endpoint, but preserve independent task-submit contracts.
  const taskSubmitEndpoint = fileRoute || prepared.adapterKey === 'SEEDREAM_IMAGES_API'
    || (input.inputImages.length > 0 && usesSeedreamReferences(prepared.adapterKey, prepared.submittedModel))
    || (prepared.adapterKey === 'GENERIC_OPENAI_IMAGE'
      && genericOpenAiImageTaskUsesNativeEdit(input.inputImages, input.imageCapabilities,
        route?.adapterConfig, executionConfig.submitEndpoint))
    ? prepared.endpoint
    : executionConfig.submitEndpoint;
  const diagnosticContext: ImageAdapterTaskDiagnosticContext = {
    clientRequestId: input.clientRequestId,
    canonicalModel: route?.canonicalModelKey ?? input.model,
    routeId: route?.routeId ?? '',
    providerId: provider.id,
    adapterKey: prepared.adapterKey,
    adapterExecutionStartedAt,
    configuredModel: route?.upstreamModel ?? input.model,
    submittedModel: prepared.submittedModel,
    profile: executionConfig.profile,
  };
  const taskBody = { ...prepared.body };
  if (executionConfig.asyncParameterName) delete taskBody.async;
  const submitBody = withImageTaskParameter(
    taskBody,
    executionConfig.asyncParameterName,
    executionConfig.asyncParameterValue,
  );
  validateUselgMidjourneyImagineSubmission(provider, route, taskSubmitEndpoint, submitBody);
  validateUselgMidjourneyFullSubmission(provider, route, taskSubmitEndpoint, submitBody);
  console.info('[image_adapter_submit_started]', {
    clientRequestId: diagnosticContext.clientRequestId,
    canonicalModel: diagnosticContext.canonicalModel,
    routeId: diagnosticContext.routeId,
    providerId: diagnosticContext.providerId,
    adapterKey: diagnosticContext.adapterKey,
    executionMode,
    profile: executionConfig.profile,
    endpoint: imageAdapterSubmitDiagnosticEndpoint(provider, taskSubmitEndpoint),
    method: 'POST',
    ...imageAdapterPostDiagnostics(provider, secrets, submitBody),
  });

  const submitStartedAt = Date.now();
  const submitDiagnosticScope = startImageResponseDiagnostic({
    clientRequestId: diagnosticContext.clientRequestId,
    providerId: diagnosticContext.providerId,
    routeId: diagnosticContext.routeId,
    adapterKey: diagnosticContext.adapterKey,
    phase: 'generate',
    attempt: 1,
    addressSource: 'execution_config',
    targetUrl: providerDiagnosticTarget(provider, taskSubmitEndpoint),
    timeoutMs: executionConfig.submitTimeoutMs,
    method: 'POST',
  });
  let started: unknown;
  try {
    started = (await runImageResponseDiagnosticRequest(
      submitDiagnosticScope,
      scope => request(
        taskSubmitEndpoint,
        submitBody,
        executionConfig.submitTimeoutMs,
        scopedReceiptHeaders ?? uselgIdempotencyHeaders(provider, input),
        undefined,
        scope,
      ),
    )).value;
  } catch (error) {
    if (isAmbiguousImageTaskSubmitError(error) || fileRoute && error instanceof UpstreamImageError
      && (error.status >= 500 || error.status === 408)) {
      throw new AmbiguousImageTaskSubmissionError(
        error.status,
        `Image task submission outcome is uncertain: ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }

  // Only confirmed model contracts may finish TASK submission with receipt-free
  // OpenAI data[]; unrelated Generic routes retain their existing semantics.
  const acceptsFinalSubmitImages = image25Task || midjourneyFullTask || fileRoute;
  const finalSubmitImages = acceptsFinalSubmitImages
    ? imageTaskSubmitFinalImages(started, executionConfig, input.inputImages, resultLimit) : [];
  const configuredEnvelope = configuredImageTaskEnvelope(started, executionConfig);
  const submitSummary = executionConfig.profile === 'USELG_IMAGE_TASK'
    ? summarizeUselgImageStatus(
      configuredEnvelope,
      input.inputImages,
      resultLimit,
      submitDiagnosticScope,
    )
    : {
      taskId: acceptsFinalSubmitImages ? imageExplicitTaskId(configuredEnvelope) : getTaskId(configuredEnvelope),
      state: newApiImageTaskState(configuredEnvelope),
      statusUrl: nestedStringByKeys(configuredEnvelope, new Set(['status_url', 'poll_url'])),
    };
  const statusUrl = 'statusUrl' in submitSummary ? submitSummary.statusUrl : '';
  if (!submitSummary.taskId && !statusUrl && !finalSubmitImages.length) {
    if (fileRoute) throw new ImageTaskRecoveryRequiredError({ taskId: '', statusUrl: '', resultUrl: '' }, 'status', 'missing_task_receipt');
    throw new UpstreamImageError(
      502,
      'TASK submit response contained neither task_id nor status_url',
      started,
    );
  }
  console.info('[image_adapter_submit_completed]', {
    clientRequestId: diagnosticContext.clientRequestId,
    canonicalModel: diagnosticContext.canonicalModel,
    routeId: diagnosticContext.routeId,
    providerId: diagnosticContext.providerId,
    adapterKey: diagnosticContext.adapterKey,
    durationMs: Date.now() - submitStartedAt,
    hasTaskId: Boolean(submitSummary.taskId),
    taskId: submitSummary.taskId,
    state: finalSubmitImages.length ? 'success' : submitSummary.state,
    hasStatusUrl: Boolean(statusUrl),
    statusUrl: imageTaskDiagnosticUrl(provider, statusUrl),
    profile: executionConfig.profile,
    upstreamModel: route?.upstreamModel ?? prepared.submittedModel,
    configuredModel: diagnosticContext.configuredModel,
    submittedModel: prepared.submittedModel,
    status: finalSubmitImages.length ? 'success' : submitSummary.state,
    assetCount: finalSubmitImages.length || collectUselgTaskAssets(configuredEnvelope).length,
    resultUrl: imageTaskDiagnosticUrl(provider, nestedStringByKeys(configuredEnvelope, new Set(['result_url']))),
  });
  if (finalSubmitImages.length) {
    if (!fileRoute) return finalSubmitImages;
    const directImageSources = finalSubmitImages.filter(source => /^https?:\/\//i.test(source));
    if (directImageSources.length) {
      try {
        await options?.onTaskSubmitted?.({ taskId: '', statusUrl: '', profile: executionConfig.profile, directImageSources });
      } catch (cause) {
        throw new ImageTaskRecoveryRequiredError({ taskId: '', statusUrl: '', resultUrl: directImageSources[0]! },
          'result', 'receipt_persistence_failed', cause);
      }
    }
    return resolveImageAdapterResponse(provider, secrets, started, input.inputImages, resultLimit, options?.wait,
      undefined, diagnosticContext, undefined, undefined, true);
  }
  const preserveMetadata = prepared.adapterKey === 'GENERIC_OPENAI_IMAGE'
    && executionConfig.profile === 'GENERIC_TASK'
    && imageAdapterConfig(route?.adapterConfig).preserveTaskMetadata === true;
  const initialTaskMetadata = preserveMetadata ? mergeImageTaskMetadata(
    extractImageTaskMetadata({ operation: submitBody.operation, speed: submitBody.speed }, submitSummary.taskId),
    extractImageTaskMetadata(configuredEnvelope, submitSummary.taskId),
  ) : undefined;
  const operationConfig = prepared.adapterKey === 'GENERIC_OPENAI_IMAGE' ? imageAdapterConfig(route?.adapterConfig) : {};
  const imageOperationContext: ImageOperationContext | undefined = preserveMetadata && operationConfig.enableTaskOperations
    && route?.routeId && initialTaskMetadata && isImageOperation(initialTaskMetadata.operation)
    && isImageOperationSpeed(initialTaskMetadata.speed)
    ? { version: 1, protocol: 'GENERIC_TASK', providerId: provider.id, routeId: route.routeId,
      submittedModel: prepared.submittedModel, taskId: initialTaskMetadata.taskId,
      operation: initialTaskMetadata.operation, speed: initialTaskMetadata.speed,
      providerConnectionFingerprint: imageOperationProviderFingerprint(provider),
      ...(statusUrl ? { statusUrl } : {}) } : undefined;
  if (initialTaskMetadata) options?.onTaskMetadata?.(initialTaskMetadata);
  try {
    await options?.onTaskSubmitted?.({
      taskId: submitSummary.taskId, statusUrl, profile: executionConfig.profile,
      ...(initialTaskMetadata ? { taskMetadata: initialTaskMetadata } : {}),
      ...(imageOperationContext ? { imageOperationContext } : {}),
    });
  } catch (cause) {
    throw new ImageTaskRecoveryRequiredError({
      taskId: submitSummary.taskId, statusUrl,
      resultUrl: nestedStringByKeys(configuredEnvelope, new Set(['result_url'])),
    }, 'status', 'receipt_persistence_failed', cause);
  }

  if (executionConfig.profile === 'USELG_IMAGE_TASK') {
    return resolveUselgImageResponse(
      provider,
      secrets,
      configuredEnvelope,
      input.inputImages,
      resultLimit,
      options?.wait,
      {
        clientRequestId: diagnosticContext.clientRequestId,
        providerId: diagnosticContext.providerId,
        model: prepared.submittedModel,
        canonicalModel: diagnosticContext.canonicalModel,
        routeId: diagnosticContext.routeId,
        adapterKey: diagnosticContext.adapterKey,
        adapterExecutionStartedAt,
        statusAddressSource: nestedStringByKeys(
          started,
          new Set(['status_url', 'poll_url']),
        ) ? 'upstream' : 'execution_config',
        resultAddressSource: nestedStringByKeys(
          started,
          new Set(['result_url']),
        ) ? 'upstream' : 'execution_config',
      },
      async (path, body, timeoutOverrideMs, onResponseStatus, diagnosticScope) => configuredImageTaskEnvelope(
        await request(
          path,
          body,
          timeoutOverrideMs,
          undefined,
          onResponseStatus,
          diagnosticScope,
        ),
        executionConfig,
        submitSummary.taskId,
      ),
    );
  }

  return resolveImageAdapterResponse(
    provider,
    secrets,
    configuredEnvelope,
    input.inputImages,
    resultLimit,
    options?.wait,
    async (path, body, timeoutOverrideMs) => configuredImageTaskEnvelope(
      await request(path, body, timeoutOverrideMs),
      executionConfig,
      submitSummary.taskId,
    ),
    diagnosticContext,
    async (path, timeoutMs) => configuredImageTaskEnvelope(
      options?.request
        ? await options.request(path, undefined, timeoutMs)
        : await imageTaskResultContent(provider, secrets, path, timeoutMs),
      executionConfig,
      submitSummary.taskId,
    ),
    preserveMetadata ? options?.onTaskMetadata : undefined,
    fileRoute,
  );
}

function legacyUselgTaskUsesNativeEdit(
  provider: AiProviderChannel,
  input: ImageInput,
  route: ImageAdapterRouteContext | undefined,
  prepared: PreparedImageAdapterRequest | null,
  config: ImageTaskExecutionConfig | null,
) {
  return !prepared && provider.kind === 'USELG' && config?.profile === 'USELG_IMAGE_TASK'
    && (config.submitEndpoint === '/v1/images/generations' || config.submitEndpoint === '/v1/images/edits')
    && config.asyncParameterName === 'async' && typeof config.asyncParameterValue === 'boolean'
    && isGptImage25Identity(input.model, route?.canonicalModelKey)
    && input.inputImages.length > 0
    && (input.imageCapabilities as { supportsImageEdit?: boolean } | undefined)?.supportsImageEdit !== false;
}

async function generateImagesFromProvider(
  provider: AiProviderChannel,
  effectiveInput: ImageInput,
  adapterRoute?: ImageAdapterRouteContext,
  executionOptions?: Pick<PreparedImageAdapterExecutionOptions, 'onTaskSubmitted' | 'onTaskMetadata'> & { preparedReferences?: string[] },
) {
  const startedAt = Date.now();
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const generateLegacyBatch = async (input: ImageInput, preserveUpstreamModel = false) => provider.kind === 'XAIS'
    ? generateXaisImages(provider, secrets, input, preserveUpstreamModel)
    : provider.kind === 'BIGMODEL' && isBigmodelBananaModel(input.model)
      ? generateBigmodelBananaImages(provider, secrets, input, preserveUpstreamModel)
      : provider.kind === 'MIKOTO' && isMikotoBananaModel(input.model)
        ? generateMikotoBananaImages(provider, secrets, input, preserveUpstreamModel)
        : provider.kind === 'USELG' && isUselgGeminiImageModel(input.model)
          ? generateUselgGeminiImages(provider, secrets, input, preserveUpstreamModel)
          : generateNewApiImages(provider, secrets, input);
  const generateLegacyDirectBatch = async (input: ImageInput, preserveUpstreamModel = false) => {
    if (provider.kind === 'XAIS') {
      throw new ImageAdapterError(
        'IMAGE_ADAPTER_CONFIG_INVALID',
        'DIRECT execution is not available for the legacy XAIS task protocol',
      );
    }
    if (provider.kind === 'BIGMODEL' && isBigmodelBananaModel(input.model)) {
      return generateBigmodelBananaImages(provider, secrets, input, preserveUpstreamModel);
    }
    if (provider.kind === 'MIKOTO' && isMikotoBananaModel(input.model)) {
      return generateMikotoBananaImages(provider, secrets, input, preserveUpstreamModel);
    }
    if (provider.kind === 'USELG' && isUselgGeminiImageModel(input.model)) {
      return generateUselgGeminiDirectImages(provider, secrets, input, preserveUpstreamModel);
    }
    return generateNewApiImages(provider, secrets, input, 'DIRECT');
  };
  const generateBatch = async (input: ImageInput) => {
    const executionMode = imageRouteExecutionMode(adapterRoute?.executionMode);
    const taskExecutionConfig = executionMode === 'TASK'
      ? normalizeImageTaskExecutionConfig(adapterRoute?.executionConfig, {
        modelIdentities: [input.model, adapterRoute?.canonicalModelKey],
      })
      : null;
    const prepared = adapterRoute
      ? await prepareRouteImageAdapterRequest(provider, input, adapterRoute, executionOptions?.preparedReferences)
      : null;
    if (executionMode === 'TASK') {
      if (!adapterRoute) {
        throw new ImageAdapterError(
          'IMAGE_ADAPTER_CONFIG_INVALID',
          'TASK execution requires a managed Image Route',
        );
      }
      const legacyBody = buildNewApiImageGenerationBody(input, input.inputImages, false, provider.kind);
      delete legacyBody.async;
      const legacyEdit = legacyUselgTaskUsesNativeEdit(provider, input, adapterRoute, prepared, taskExecutionConfig);
      const taskRoute = legacyEdit ? { ...adapterRoute,
        executionConfig: { ...taskExecutionConfig!, submitEndpoint: '/v1/images/edits' },
      } : adapterRoute;
      const taskPrepared: PreparedImageAdapterRequest = prepared ?? {
        adapterKey: 'LEGACY',
        execution: 'images-api',
        submittedModel: input.model,
        endpoint: legacyEdit ? '/v1/images/edits' : taskExecutionConfig!.submitEndpoint,
        method: 'POST',
        contentType: 'application/json',
        body: legacyBody,
      };
      const stagedImages: StagedNewApiEditImage[] = [];
      try {
        if (legacyEdit) {
          for (const [index, source] of input.inputImages.entries()) {
            stagedImages.push(await stageNewApiEditImage(source, index));
          }
        }
        return await generatePreparedImageAdapterImages(
          provider, secrets, input, taskPrepared, taskRoute,
          legacyEdit ? { ...executionOptions,
            request: async (path, body, timeoutMs, headers, onResponseStatus, diagnosticScope) => body === undefined
              ? providerRequest(provider, secrets, path, undefined, timeoutMs, headers, onResponseStatus, diagnosticScope)
              : providerNewApiImageEditRequest(provider, secrets, input, stagedImages, undefined,
                { body: body as Record<string, unknown>, timeoutMs, diagnosticScope }),
          } : executionOptions,
        );
      } finally {
        await Promise.all(stagedImages.map(image => image.cleanup().catch(() => {})));
      }
    }
    if (prepared) {
      return generatePreparedImageAdapterImages(
        provider,
        secrets,
        input,
        prepared,
        adapterRoute,
      );
    }
    return executionMode === 'DIRECT'
      ? generateLegacyDirectBatch(
        input,
        Boolean(adapterRoute?.adapterKey && adapterRoute.adapterKey !== 'LEGACY'),
      )
      : generateLegacyBatch(
        input,
        Boolean(adapterRoute?.adapterKey && adapterRoute.adapterKey !== 'LEGACY'),
      );
  };
  const providerImages: string[] = [];
  for (const input of splitTabletImageProviderInputs(effectiveInput)) {
    try {
      providerImages.push(...await generateBatch(input));
    } catch (error) {
      if (!providerImages.length) throw error;
      // A completed sub-batch must never be regenerated by switching channels.
      break;
    }
  }
  if (!providerImages.length) throw new UpstreamImageError(502, '渠道没有返回图片数据');
  const upstreamCompletedAt = Date.now();
  const boundedProviderImages = boundProviderImageResults(providerImages, imageResultLimit(effectiveInput.imageCapabilities, effectiveInput.count));
  const persistenceContext: ImageResultPersistenceContext = {
    requireAnimatedGif: effectiveInput.outputFormat === 'gif',
    clientRequestId: effectiveInput.clientRequestId,
    canonicalModel: adapterRoute?.canonicalModelKey ?? effectiveInput.model,
    routeId: adapterRoute?.routeId ?? null,
    providerId: provider.id,
    adapterKey: adapterRoute?.adapterKey?.trim() || 'LEGACY',
  };
  let images: string[] = [];
  let storageMirrorScheduled = false;
  const localPersistenceStartedAt = Date.now();
  try {
    images = await persistGeneratedImageResultsAndScheduleMirrors(
      boundedProviderImages,
      provider.name,
      persistenceContext,
    );
    if (!images.length) throw new Error('渠道没有返回图片数据');
    storageMirrorScheduled = true;
    return images;
  } finally {
    const localPersistenceCompletedAt = Date.now();
    console.info('[image_generation_timing]', {
      clientRequestId: effectiveInput.clientRequestId,
      canonicalModel: persistenceContext.canonicalModel,
      routeId: persistenceContext.routeId,
      providerId: provider.id,
      provider: provider.name,
      adapterKey: persistenceContext.adapterKey,
      model: effectiveInput.model,
      resolution: effectiveInput.resolution ?? '',
      upstreamDurationMs: upstreamCompletedAt - startedAt,
      localPersistenceDurationMs: localPersistenceCompletedAt - localPersistenceStartedAt,
      // Keep the legacy field for existing dashboards while making the
      // foreground/local boundary explicit.
      mirrorDurationMs: localPersistenceCompletedAt - upstreamCompletedAt,
      requestDurationMs: localPersistenceCompletedAt - startedAt,
      totalDurationMs: localPersistenceCompletedAt - startedAt,
      storageMirrorScheduled,
      // The mirror is deliberately detached from this request. Its actual
      // duration is emitted by the background upload completion/failure log.
      storageMirrorDurationMs: null,
      resultCount: images.length,
    });
  }
}

/** Retain the original request/receipt on exhausted reads. No generation or wallet write here.
 * This is an explicit manual-confirmation hold, not an unattended background job. */
async function retainImageRetryRecovery(
  prisma: PrismaClient, userId: string, requestId: string,
  error: ImageTaskRecoveryRequiredError,
  providerId: string,
) {
  await prisma.$transaction(async transaction => {
    const row = await transaction.aiRequest.findFirst({
      where: { id: requestId, userId, status: { in: ['RESERVED', 'PROCESSING'] } },
      select: { result: true },
    });
    if (!row) return;
    const previous = row.result && typeof row.result === 'object' && !Array.isArray(row.result)
      ? row.result as Record<string, unknown> : {};
    await transaction.aiRequest.updateMany({
      where: { id: requestId, userId, status: { in: ['RESERVED', 'PROCESSING'] } },
      data: {
        status: 'PROCESSING',
        result: toInputJson({ ...previous, recovery: {
          version: 1, state: 'manual_confirmation_required', code: error.code,
          stage: error.stage, reason: error.reason, providerId,
          identity: error.identity, observedAt: new Date().toISOString(),
        } }),
      },
    });
  });
}

export async function executeWalletImageGeneration(prisma: PrismaClient, input: ImageInput) {
  const requestStartedAt = Date.now();

  // A client may retry the POST after the upstream provider has completed but
  // before the original response reached the desktop.  The request ID is the
  // idempotency key, so a completed request must be replayable instead of
  // turning into a 409 that leaves the client waiting forever.
  const existingResult = typeof (prisma as PrismaClient & {
    aiRequest?: { findUnique?: unknown };
  }).aiRequest?.findUnique === 'function'
    ? await getWalletImageGenerationByRequest(
      prisma,
      input.userId,
      input.clientRequestId,
    )
    : null;
  if (existingResult?.status === 'succeeded'
    && existingResult.images?.length
    && existingResult.provider
    && existingResult.providerChannelId
    && existingResult.providerChannelName
    && existingResult.model
    && existingResult.chargedCredits) {
    console.info('[image_generation_replay]', {
      clientRequestId: input.clientRequestId,
      requestedModel: input.model,
      requestedProvider: input.provider ?? '',
      requestedProviderChannelId: input.providerChannelId ?? '',
      requestedResolution: input.resolution ?? '',
      requestedAspectRatio: input.aspectRatio,
      actualProvider: existingResult.provider,
      actualProviderChannelId: existingResult.providerChannelId,
      actualModel: existingResult.model,
      durationMs: Date.now() - requestStartedAt,
      source: 'preflight',
    });
    return {
      images: existingResult.images,
      ...(existingResult.imageAssets ? { imageAssets: existingResult.imageAssets } : {}),
      ...(existingResult.taskMetadata ? { taskMetadata: existingResult.taskMetadata } : {}),
      provider: existingResult.provider,
      providerChannelId: existingResult.providerChannelId,
      providerChannelName: existingResult.providerChannelName,
      model: existingResult.model,
      chargedCredits: existingResult.chargedCredits,
    };
  }

  await ensureAiCatalogSeeded(prisma);
  const catalogSeededAt = Date.now();
  const catalogResolution = catalogDelegateAvailable(prisma)
    ? await resolveCatalogModel(prisma, input.model, 'image', {
      requireEnabled: true,
    })
    : null;
  const catalogResolvedAt = Date.now();
  const canonicalModelKey = catalogResolution?.model.canonicalModelKey ?? input.model;
  const requestedCanonicalModel = catalogResolution?.requestIdentity.requestedCanonicalModel ?? input.model;
  const managedRouting = catalogResolution?.model.routingMode === 'MANAGED';
  if (managedRouting && (input.provider || input.providerChannelId)) {
    console.info('[legacy_wallet_route_hint_ignored]', {
      requestedCanonicalModel,
      resolvedCanonicalModel: canonicalModelKey,
      legacyProviderHint: input.provider ?? null,
      legacyProviderChannelId: input.providerChannelId ?? null,
      ignored: true,
      usageContext: 'image_generation',
    });
  }
  const validatedInput: ImageInput = {
    ...input,
    imageCapabilities: catalogResolution?.model.capabilities,
    quality: resolveImageOutputCapabilities(catalogResolution?.model.capabilities).supportedQualities.length ? input.quality : undefined,
    referenceSourceTypes: input.inputImages.map(referenceSourceType),
    inputImages: input.inputImages,
  };
  try { imageQualityFields(validatedInput.imageCapabilities, validatedInput.quality); }
  catch { throw new CloudAiError('invalid_request', 'Unsupported image quality', 400); }
  if (catalogResolution
    && !catalogModelSupportsImageRequest(
      withGptImage2DimensionCapabilities(
        catalogResolution.model.capabilities,
        catalogResolution.model.canonicalModelKey,
        catalogResolution.model.displayName,
        input.model,
        ...catalogResolution.enabledRoutes.map(route => route.upstreamModelId),
      ),
      validatedInput.resolution,
      validatedInput.aspectRatio,
    )) {
    throw new CloudAiError('invalid_request', '所选模型不支持该请求分辨率', 400);
  }
  const gifRequested = input.outputFormat === 'gif';
  if (gifRequested && input.background === 'transparent') {
    throw new CloudAiError('invalid_request', '透明背景选项仅用于 PNG。', 400);
  }
  const compatibleCatalogRoutes = catalogResolution?.enabledRoutes.filter(route => (
    (!gifRequested || gifImageRouteSupportsRequest(route, catalogResolution.model.capabilities, managedRouting))
    && imageRouteSupportsRequest(
      route,
      canonicalModelKey,
      validatedInput.resolution,
      validatedInput.aspectRatio,
      managedRouting,
    )
  )) ?? [];
  if (!managedRouting
    && validatedInput.providerChannelId
    && catalogResolution
    && !compatibleCatalogRoutes.some(route => route.channelId === validatedInput.providerChannelId)) {
    throw new CloudAiError(
      'provider_model_family_mismatch',
      '所选渠道不支持该模型的请求分辨率',
      400,
    );
  }
  if (gifRequested && compatibleCatalogRoutes.length === 0) {
    throw new CloudAiError('gif_route_not_available', '该图片模型当前没有可用的 GIF 路由。', 503);
  }
  if (managedRouting && compatibleCatalogRoutes.length === 0) {
    throw new ModelCatalogError(
      'MODEL_ROUTE_NOT_AVAILABLE',
      'No operational route supports the selected canonical image model request',
      503,
    );
  }
  const routeProviders = compatibleCatalogRoutes.flatMap(route => (
    route.channel ? [route.channel] : []
  ));
  const uniqueRouteProviders = Array.from(new Map(routeProviders.map(provider => [provider.id, provider])).values());
  const compatibleDefaultRoute = catalogResolution?.route
    ? compatibleCatalogRoutes.find(route => route.id === catalogResolution.route?.id) ?? compatibleCatalogRoutes[0]
    : compatibleCatalogRoutes[0];
  const preferredRouteChannelId = (!managedRouting ? validatedInput.providerChannelId : undefined)
    ?? compatibleDefaultRoute?.channelId
    ?? undefined;
  const preferredRouteProvider = preferredRouteChannelId
    ? uniqueRouteProviders.find(provider => provider.id === preferredRouteChannelId)
    : undefined;
  const providers = uniqueRouteProviders.length > 0
    ? [
      ...(preferredRouteProvider ? [preferredRouteProvider] : []),
      ...uniqueRouteProviders.filter(provider => provider.id !== preferredRouteProvider?.id),
    ]
    : await selectImageProviders(
      prisma,
      preferredRouteChannelId,
      validatedInput.model,
      validatedInput.resolution,
      validatedInput.clientPlatform,
    );
  const primaryProvider = providers[0]!;
  const primaryRoute = compatibleCatalogRoutes.find(route => route.channelId === primaryProvider.id)
    ?? (catalogResolution?.route?.channelId === null ? catalogResolution.route : null)
    ?? null;
  let primaryFileRoute = false;
  const reservationInput = {
    ...effectiveImageInputForProvider(
      primaryProvider,
      validatedInput,
      primaryRoute ? effectiveRouteCapabilitiesOverride(primaryRoute, managedRouting) : undefined,
    ),
    ...(primaryRoute ? { model: primaryRoute.upstreamModelId } : {}),
  };
  try {
    const configured = primaryRoute && ['GENERIC_OPENAI_IMAGE', 'SEEDREAM_IMAGES_API'].includes(primaryRoute.adapterKey ?? '')
      ? imageAdapterConfig(primaryRoute.adapterConfig) : {};
    primaryFileRoute = configured.referenceSerializer === 'multipart_image_array';
    validateConfiguredImagesInput({ prompt: input.prompt.trim(), references: input.inputImages, count: input.count,
      capabilities: validatedInput.imageCapabilities }, configured);
    const override = primaryRoute ? effectiveRouteCapabilitiesOverride(primaryRoute, managedRouting) : undefined;
    if (override) validateConfiguredImagesInput({ prompt: input.prompt.trim(), references: input.inputImages,
      count: input.count, capabilities: override }, configured);
    if (configured.referenceSerializer === 'multipart_image_array' && imageRouteExecutionMode(primaryRoute?.executionMode) !== 'TASK') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Multipart file-array routes require TASK execution');
    }
  } catch (error) {
    if (error instanceof ImageAdapterError) throw new CloudAiError(error.code, error.message, 400);
    throw error;
  }
  validatedInput.inputImages = await resolveReferenceImageSources(prisma, input.userId, input.inputImages);
  reservationInput.inputImages = validatedInput.inputImages;
  const referencesResolvedAt = Date.now();
  const pricingSnapshot = catalogResolution
    ? await capturePricingSnapshot(prisma, catalogResolution.model, primaryRoute?.id ?? null, {
      resolution: reservationInput.resolution ?? '2k',
      count: primaryFileRoute ? 1 : imageResultLimit(validatedInput.imageCapabilities, validatedInput.count),
      ...(primaryFileRoute ? { submissionMode: 'multipart_image_array' } : {}),
      ...(gifRequested ? { outputFormat: 'gif' } : {}),
      ...(primaryRoute?.adapterKey === 'GENERIC_OPENAI_IMAGE' && imageAdapterConfig(primaryRoute.adapterConfig).enableTaskOperations
        ? { operation: imageAdapterConfig(primaryRoute.adapterConfig).requestParameters!.operation!,
          speed: imageAdapterConfig(primaryRoute.adapterConfig).requestParameters!.speed! } : {}),
      ...(validatedInput.quality ? { quality: validatedInput.quality } : {}),
      ...(resolveImageOutputCapabilities(validatedInput.imageCapabilities).billingMode ? { billingMode: resolveImageOutputCapabilities(validatedInput.imageCapabilities).billingMode } : {}),
    }, input.userId)
    : undefined;
  await assertPublicProviderUrl(primaryProvider.baseUrl);
  const reservation = await reserveImageCredits(
    prisma,
    reservationInput,
    pricingSnapshot,
    canonicalModelKey,
  );
  const reservationReadyAt = Date.now();
  if ('replayResult' in reservation) {
    console.info('[image_generation_replay]', {
      clientRequestId: input.clientRequestId,
      requestedModel: input.model,
      requestedProvider: input.provider ?? '',
      requestedProviderChannelId: input.providerChannelId ?? '',
      requestedResolution: input.resolution ?? '',
      requestedAspectRatio: input.aspectRatio,
      actualProvider: reservation.replayResult.provider,
      actualProviderChannelId: reservation.replayResult.providerChannelId,
      actualModel: reservation.replayResult.model,
      durationMs: Date.now() - requestStartedAt,
      source: 'reservation-race',
    });
    return reservation.replayResult;
  }
  const reservedAt = Date.now();
  let activeProvider = primaryProvider;
  let activeInput = reservationInput;
  let activeAdapterKey = 'LEGACY';
  let activeEndpoint: string | null = null;
  let activeRouteId: string | null = primaryRoute?.id ?? null;
  let activeFallbackType = 'none';
  let missingResultSwitched = false;
  try {
    for (let index = 0; index < providers.length; index += 1) {
      activeProvider = providers[index]!;
      const activeRoute = compatibleCatalogRoutes.find(route => route.channelId === activeProvider.id);
      activeInput = index === 0
        ? reservationInput
        : {
          ...effectiveImageInputForProvider(
            activeProvider,
            validatedInput,
            activeRoute ? effectiveRouteCapabilitiesOverride(activeRoute, managedRouting) : undefined,
          ),
          ...(activeRoute ? { model: activeRoute.upstreamModelId } : {}),
        };
      if (index > 0) await assertPublicProviderUrl(activeProvider.baseUrl);
      try {
        if (catalogResolution && activeRoute && activeRoute.canonicalModelId !== catalogResolution.model.id) {
          throw new ModelCatalogError(
            'MODEL_IDENTITY_MISMATCH',
            'Image route does not belong to the requested canonical model',
            409,
          );
        }
        if (catalogResolution) {
          assertCanonicalModelIdentity(
            catalogResolution.requestIdentity.matchedBy === 'canonical'
              ? catalogResolution.requestIdentity.requestedModel
              : catalogResolution.requestIdentity.requestedCanonicalModel,
            catalogResolution.model.canonicalModelKey,
          );
        }
        const activeAdapterRoute: ImageAdapterRouteContext | undefined = catalogResolution && activeRoute
          ? {
            adapterKey: activeRoute.adapterKey,
            adapterConfig: activeRoute.adapterConfig,
            executionMode: activeRoute.executionMode,
            executionConfig: activeRoute.executionConfig,
            requestedCanonicalModel,
            resolvedCanonicalModel: canonicalModelKey,
            canonicalModelId: catalogResolution.model.id,
            canonicalModelKey,
            routeId: activeRoute.id,
            channelId: activeRoute.channelId ?? activeProvider.id,
            upstreamModel: activeRoute.upstreamModelId,
          }
          : undefined;
        activeAdapterKey = activeAdapterRoute?.adapterKey ?? 'LEGACY';
        activeRouteId = activeRoute?.id ?? null;
        activeFallbackType = index === 0 ? 'none' : 'same_canonical_route';
        let preparedAdapterRequest: PreparedImageAdapterRequest | null;
        try {
          const routeExecutionMode = imageRouteExecutionMode(activeAdapterRoute?.executionMode);
          const taskExecutionConfig = routeExecutionMode === 'TASK'
            ? normalizeImageTaskExecutionConfig(activeAdapterRoute?.executionConfig, {
              modelIdentities: [activeInput.model, activeAdapterRoute?.canonicalModelKey],
            })
            : null;
          preparedAdapterRequest = activeAdapterRoute
            ? await prepareRouteImageAdapterRequest(activeProvider, activeInput, activeAdapterRoute)
            : null;
          activeEndpoint = legacyUselgTaskUsesNativeEdit(activeProvider, activeInput, activeAdapterRoute,
            preparedAdapterRequest, taskExecutionConfig)
            ? '/v1/images/edits'
            : preparedAdapterRequest
            && ((activeInput.inputImages.length > 0
              && usesSeedreamReferences(preparedAdapterRequest.adapterKey, preparedAdapterRequest.submittedModel))
              || (preparedAdapterRequest.adapterKey === 'GENERIC_OPENAI_IMAGE'
                && genericOpenAiImageTaskUsesNativeEdit(activeInput.inputImages, activeInput.imageCapabilities,
                  activeAdapterRoute?.adapterConfig, taskExecutionConfig?.submitEndpoint ?? '')))
            ? preparedAdapterRequest.endpoint
            : taskExecutionConfig?.submitEndpoint ?? preparedAdapterRequest?.endpoint ?? null;
        } catch (error) {
          activeEndpoint = error instanceof ImageAdapterError ? error.endpoint ?? null : null;
          throw error;
        }
        console.info('[image_generation_upstream_dispatch]', {
          clientRequestId: input.clientRequestId,
          requestedModel: input.model,
          requestedCanonicalModel,
          resolvedCanonicalModel: canonicalModelKey,
          canonicalModelKey,
          provider: activeProvider.name,
          providerId: activeProvider.id,
          submittedUpstreamModel: activeInput.model,
          routeId: activeRoute?.id ?? null,
          providerChannelId: activeProvider.id,
          adapterKey: activeAdapterKey,
          usageContext: 'image_generation',
          resolution: validatedInput.resolution ?? null,
          aspectRatio: validatedInput.aspectRatio,
          endpoint: activeEndpoint,
          fallbackType: activeFallbackType,
          catalogSeedMs: catalogSeededAt - requestStartedAt,
          catalogResolveMs: catalogResolvedAt - catalogSeededAt,
          referenceResolveMs: referencesResolvedAt - catalogResolvedAt,
          reservationMs: reservationReadyAt - referencesResolvedAt,
          preflightDurationMs: reservationReadyAt - requestStartedAt,
        });
        if (imageRouteExecutionMode(activeAdapterRoute?.executionMode) === 'TASK') {
          await markImageRequestProcessing(
            prisma,
            validatedInput.userId,
            reservation.requestId,
          );
        }
        let taskMetadata: ImageTaskMetadata | undefined;
        let imageOperationContext: ImageOperationContext | undefined;
        const images = await generateImagesFromProvider(
          activeProvider,
          activeInput,
          activeAdapterRoute,
          {
            ...(preparedAdapterRequest?.preparedReferences ? { preparedReferences: preparedAdapterRequest.preparedReferences } : {}),
            onTaskMetadata: metadata => { taskMetadata = mergeImageTaskMetadata(taskMetadata, metadata); },
            onTaskSubmitted: async (identity) => {
              imageOperationContext = identity.imageOperationContext;
              await rememberImageTaskIdentity(prisma, validatedInput.userId, reservation.requestId,
                { ...identity, clientRequestId: activeInput.clientRequestId, providerId: activeProvider.id,
                  routeId: activeRoute?.id ?? null, submittedModel: activeInput.model,
                  executionConfig: activeAdapterRoute?.executionConfig });
            },
          },
        );
        if (imageOperationContext) {
          const imageDimensions = await imageOperationResultDimensions(images);
          if (imageDimensions) imageOperationContext = { ...imageOperationContext, imageDimensions };
        }
        const charged = await settleImageCredits(
          prisma,
          activeInput,
          reservation.requestId,
          reservation.unitCredits,
          images.length,
          {
            images,
            imageAssets: images.map(url => ({ assetType: 'image', url })),
            ...(taskMetadata ? { taskMetadata } : {}),
            ...(imageOperationContext ? { imageOperationContext } : {}),
            provider: publicWalletImageProviderKind(activeProvider),
            providerChannelId: activeProvider.id,
            providerChannelName: activeProvider.name,
            model: canonicalModelKey,
          },
          reservation.pricingSnapshot,
          activeRoute?.id ?? null,
        );
        console.info('[image_generation_complete]', {
          clientRequestId: input.clientRequestId,
          reservationRequestId: reservation.requestId,
          requestedModel: input.model,
          requestedProvider: input.provider ?? '',
          requestedProviderChannelId: input.providerChannelId ?? '',
          requestedResolution: input.resolution ?? '',
          requestedAspectRatio: input.aspectRatio,
          canonicalModelKey,
          submittedUpstreamModel: activeInput.model,
          initialUpstreamModel: reservationInput.model,
          actualProvider: publicWalletImageProviderKind(activeProvider),
          actualProviderChannelId: activeProvider.id,
          actualProviderChannelName: activeProvider.name,
          routeId: activeRoute?.id ?? '',
          adapterKey: activeAdapterKey,
          endpoint: activeEndpoint,
          reservationDurationMs: reservedAt - requestStartedAt,
          generationDurationMs: Date.now() - reservedAt,
          totalDurationMs: Date.now() - requestStartedAt,
          resultCount: images.length,
        });
        return {
          images,
          imageAssets: images.map(url => ({ assetType: 'image' as const, url })),
          ...(taskMetadata ? { taskMetadata } : {}),
          provider: publicWalletImageProviderKind(activeProvider),
          providerChannelId: activeProvider.id,
          providerChannelName: activeProvider.name,
          model: canonicalModelKey,
          chargedCredits: charged,
        };
      } catch (error) {
        // A lost POST without a receipt cannot be queried. A connection refused
        // before dispatch, on the other hand, is safe to move immediately.
        if (error instanceof UpstreamImageError && error.status === 0 && !imageConnectionFailedBeforeSubmit(error)) {
          throw new ImageTaskRecoveryRequiredError({ taskId: '', statusUrl: '', resultUrl: '' },
            'status', 'submission_outcome_unknown', error);
        }
        if (activeRoute?.adapterKey === 'GENERIC_OPENAI_IMAGE'
          && imageAdapterConfig(activeRoute.adapterConfig).enableTaskOperations) {
          if (error instanceof UpstreamImageError && ![400, 401, 403, 404, 422].includes(error.status)) {
            throw new ImageTaskRecoveryRequiredError({ taskId: '', statusUrl: '', resultUrl: '' },
              'status', 'submission_outcome_unknown', error);
          }
          throw error;
        }
        const missingResult = error instanceof ImageTaskRecoveryRequiredError;
        if (!imageProviderCanFailOver(error) || (missingResult && missingResultSwitched)) throw error;
        // Keep the original price and submission contract. Skip incompatible
        // routes without losing a later compatible channel.
        const nextIndex = providers.findIndex((candidate, position) => {
          if (position <= index) return false;
          const route = compatibleCatalogRoutes.find(item => item.channelId === candidate.id);
          if (!route || !['GENERIC_OPENAI_IMAGE', 'SEEDREAM_IMAGES_API'].includes(route.adapterKey ?? '')) return !primaryFileRoute;
          const config = imageAdapterConfig(route.adapterConfig);
          return !config.enableTaskOperations && (config.referenceSerializer === 'multipart_image_array') === primaryFileRoute;
        });
        const nextProvider = providers[nextIndex];
        if (!nextProvider) throw error;
        if (missingResult) missingResultSwitched = true;
        const nextRoute = compatibleCatalogRoutes.find(route => route.channelId === nextProvider.id);
        if (activeRoute || nextRoute) {
          // Retire the old receipt before a new submission. A later recovery
          // must only poll the currently active route, even after a crash.
          const moved = await prisma.$transaction(transaction => transaction.aiRequest.updateMany({
            where: { id: reservation.requestId, userId: input.userId, routeId: activeRouteId,
              status: { in: ['RESERVED', 'PROCESSING'] } },
            data: { result: Prisma.DbNull, routeId: nextRoute?.id ?? null },
          }));
          if (moved.count !== 1) throw new CloudAiError('image_request_not_active', '该生图请求已结束或渠道已变更', 409);
        }
        index = nextIndex - 1;
        console.warn('[image_provider_failover]', {
          clientRequestId: input.clientRequestId,
          model: input.model,
          status: error instanceof UpstreamImageError ? error.status : null,
          ...(missingResult ? { stage: error.stage, reason: error.reason, readAttempts: error.readAttempts } : {}),
          fromProviderId: activeProvider.id,
          fromProvider: activeProvider.name,
          toProviderId: nextProvider.id,
          toProvider: nextProvider.name,
        });
      }
    }
    throw new Error('全部生图渠道请求失败');
  } catch (cause) {
    if (cause instanceof CloudAiError && cause.code === 'image_request_not_active') throw cause;
    const error = cause instanceof ImageTaskTerminalFailureError
      ? new UpstreamImageError(502, cause.message, undefined, { cause }) : cause;
    if (error instanceof ImageTaskRecoveryRequiredError) {
      try { await retainImageRetryRecovery(prisma, input.userId, reservation.requestId, error, activeProvider.id); }
      catch (journalError) {
        console.error('[image_recovery_journal_failed]', { clientRequestId: input.clientRequestId, ...safeImageDeliveryError(journalError) });
      }
      console.warn('[image_task_recovery_required]', {
        clientRequestId: input.clientRequestId, taskId: error.identity.taskId,
        stage: error.stage, reason: error.reason, newGenerationSubmitted: activeFallbackType !== 'none', creditsReleased: false,
      });
      throw new CloudAiError(error.code, '图片结果待确认，已停止自动重发。请保留请求 ID 联系管理员恢复原任务。', 503);
    }
    console.warn(
      error instanceof AmbiguousImageTaskSubmissionError
        ? '[image_generation_uncertain]'
        : '[image_generation_failed]', {
      clientRequestId: input.clientRequestId,
      reservationRequestId: reservation.requestId,
      requestedModel: input.model,
      requestedProvider: input.provider ?? '',
      requestedProviderChannelId: input.providerChannelId ?? '',
      requestedResolution: input.resolution ?? '',
      requestedAspectRatio: input.aspectRatio,
      requestedCanonicalModel,
      resolvedCanonicalModel: canonicalModelKey,
      canonicalModelKey,
      submittedUpstreamModel: activeInput.model,
      initialUpstreamModel: reservationInput.model,
      upstreamModel: activeInput.model,
      routeId: activeRouteId,
      channelId: activeProvider.id,
      adapterKey: activeAdapterKey,
      endpoint: activeEndpoint,
      fallbackType: activeFallbackType,
      lastProviderId: activeProvider.id,
      lastProviderName: activeProvider.name,
      totalDurationMs: Date.now() - requestStartedAt,
      error: error instanceof Error ? error.message : String(error),
      },
    );
    if (error instanceof AmbiguousImageTaskSubmissionError) {
      if (primaryFileRoute) await retainImageRetryRecovery(prisma, input.userId, reservation.requestId,
        new ImageTaskRecoveryRequiredError({ taskId: '', statusUrl: '', resultUrl: '' }, 'status', 'submission_outcome_unknown', error), activeProvider.id);
      console.warn('[image_adapter_submit_ambiguous]', {
        clientRequestId: input.clientRequestId,
        canonicalModel: canonicalModelKey,
        routeId: activeRouteId,
        providerId: activeProvider.id,
        adapterKey: activeAdapterKey,
        status: error.status,
        requestStatus: 'PROCESSING',
        creditsReleased: false,
        routeFailoverAttempted: activeFallbackType !== 'none',
      });
      throw new CloudAiError(
        error.code,
        'Image task submission outcome is uncertain; the request remains processing and was not submitted to another route',
        503,
      );
    }
    const failureDiagnostic = buildFailureDiagnostic(error, { stage: 'image_generation', resolution: input.resolution });
    await releaseImageCredits(prisma, reservationInput, reservation.requestId, reservation.estimated, failureDiagnostic);
    if (error instanceof CloudAiError || error instanceof ModelCatalogError || error instanceof ReferenceUploadError) throw error;
    if (error instanceof ImageResultPersistenceError) {
      throw new CloudAiError(error.code, error.message, 502);
    }
    if (error instanceof ImageAdapterError) {
      const statusCode = error.code === 'PROVIDER_REFERENCE_EDIT_UNSUPPORTED'
        ? 502
        : error.code === 'IMAGE_ADAPTER_CONFIG_INVALID' ? 400 : 409;
      throw new CloudAiError(error.code, error.message, statusCode);
    }
    if (error instanceof UpstreamImageError) {
      if (activeProvider.kind === 'NEW_API' && isNewApiParamOverrideCopyError(error)) {
        throw new CloudAiError(
          'provider_param_override_invalid',
          'NewAPI 生图渠道的参数覆盖配置错误：copy.from 指向 images/generations 或 images/edits 请求中不存在的字段，请检查该渠道的 ParamOverride operations',
          502,
        );
      }
      throw new CloudAiError(
        error.status === 401 ? 'provider_auth_failed' : 'provider_request_failed',
        error.status === 401
          ? '生图渠道鉴权失败，请管理员检查渠道密钥'
          : failureDiagnostic.detail
            ? `${failureDiagnostic.message}: ${failureDiagnostic.detail}`
            : failureDiagnostic.message,
        502,
      );
    }
    throw new CloudAiError(
      'image_generation_failed',
      error instanceof Error ? error.message : '生图失败',
      502,
    );
  }
}

const imageSnapshotSelect = {
  capability: true, status: true, result: true, failureDiagnostic: true, completedAt: true,
} satisfies Prisma.AiRequestSelect;

export async function getWalletImageGenerationByRequest(
  prisma: PrismaClient,
  userId: string,
  clientRequestId: string,
) {
  const request = await prisma.aiRequest.findUnique({
    where: {
      userId_clientRequestId: {
        userId,
        clientRequestId,
      },
    },
    select: imageSnapshotSelect,
  });
  return publicImageSnapshot(request);
}

function publicImageSnapshot(request: Prisma.AiRequestGetPayload<{ select: typeof imageSnapshotSelect }> | null) {
  if (!request || request.capability !== 'IMAGE') return null;
  const result = parseWalletImageGenerationResult(
    storageService.rewriteStoredUrls(request.result) as Prisma.JsonValue | null,
  );
  const failure = request.status === 'FAILED' || request.status === 'REFUNDED'
    ? readFailureDiagnostic(request.failureDiagnostic) : null;
  return {
    status: request.status.toLowerCase(),
    ...(request.status === 'PROCESSING' && request.result && typeof request.result === 'object'
      && !Array.isArray(request.result) && 'recovery' in request.result
      ? { confirmationRequired: true, recoveryStatus: 'manual_confirmation_required' } : {}),
    completedAt: request.completedAt?.getTime() ?? null,
    ...(failure ? { error: {
      code: failure.code, message: failure.message, detail: failure.detail, httpStatus: failure.httpStatus,
    } } : {}),
    ...(result ?? {}),
  };
}

const imageRecoverySessions = new Map<string, Promise<Awaited<ReturnType<typeof getWalletImageGenerationByRequest>>>>();

/** Resume the accepted receipt by GET only. Never dispatch or reserve a new job. */
export async function recoverWalletImageGeneration(prisma: PrismaClient, userId: string, clientRequestId: string) {
  const key = `${userId}:${clientRequestId}`;
  const active = imageRecoverySessions.get(key);
  if (active) return active;
  const session = resumeWalletImageGeneration(prisma, userId, clientRequestId);
  imageRecoverySessions.set(key, session);
  try { return await session; }
  finally { if (imageRecoverySessions.get(key) === session) imageRecoverySessions.delete(key); }
}

async function resumeWalletImageGeneration(prisma: PrismaClient, userId: string, clientRequestId: string) {
  const request = await prisma.aiRequest.findUnique({
    where: { userId_clientRequestId: { userId, clientRequestId } },
    select: { ...imageSnapshotSelect, id: true, userId: true, pricingSnapshot: true, routeId: true,
      canonicalModelId: true, estimatedCredits: true, route: { include: { channel: true } } },
  });
  if (!request || request.userId !== userId || request.capability !== 'IMAGE') {
    throw new CloudAiError('image_request_not_found', '没有找到对应的生图任务', 404);
  }
  if (request.status === 'SUCCEEDED') return publicImageSnapshot(request);
  if (request.status !== 'PROCESSING' || !imageRecoveryDiagnostic(request.result)) {
    throw new CloudAiError('image_recovery_unavailable', '该请求没有待恢复的图片任务', 409);
  }
  const journal = request.result as Record<string, unknown>;
  const recovery = journal.recovery as Record<string, unknown>;
  const identity = recovery.identity as { taskId?: string; statusUrl?: string; resultUrl?: string } | undefined;
  const tasks = Array.isArray(journal.tasks) ? journal.tasks as Array<Record<string, unknown>> : [];
  const receipt = tasks.find(task => task.taskId === identity?.taskId);
  const snapshot = request.pricingSnapshot as PricingSnapshot | null;
  // Historical requests without a receipt or captured tariff require manual
  // handling. Never guess a task, switch channels, or use today's price.
  const directImageSources = Array.isArray(receipt?.directImageSources) && receipt.directImageSources.length <= 16
    && receipt.directImageSources.every(source => typeof source === 'string' && /^https?:\/\//i.test(source))
    ? receipt.directImageSources as string[] : [];
  if ((!identity?.taskId || !identity.statusUrl) && !directImageSources.length || tasks.length !== 1 || !receipt
    || !snapshot || snapshot.schemaVersion !== 1 || snapshot.modality !== 'image'
    || !snapshot.request || !snapshot.pricing) {
    throw new CloudAiError('IMAGE_TASK_RECOVERY_REQUIRED', '原任务回执或原始价格不完整，需要管理员核对；不会重新生成', 409);
  }
  const routeId = typeof receipt.routeId === 'string' ? receipt.routeId : request.routeId;
  const route = routeId === request.routeId ? request.route
    : routeId ? await prisma.aiModelRoute.findUnique({ where: { id: routeId }, include: { channel: true } }) : null;
  const provider = route?.channel;
  if (!route || !provider || provider.id !== recovery.providerId
    || route.canonicalModelId !== request.canonicalModelId) {
    throw new CloudAiError('IMAGE_TASK_RECOVERY_REQUIRED', '原任务渠道或模型映射已变化，需要管理员核对；不会重新生成', 409);
  }
  const strictFileRoute = snapshot.request.submissionMode === 'multipart_image_array'
    || imageAdapterConfig(route.adapterConfig).referenceSerializer === 'multipart_image_array';
  if (directImageSources.length && !strictFileRoute) throw new CloudAiError('IMAGE_TASK_RECOVERY_REQUIRED', 'Direct-result recovery requires the original multipart route', 409);
  const config = normalizeImageTaskExecutionConfig(receipt.executionConfig ?? route.executionConfig);
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const resultLimit = Math.max(1, Math.min(16, Math.floor(Number(snapshot.request.count) || 1)));
  const submittedModel = typeof receipt.submittedModel === 'string' ? receipt.submittedModel : route.upstreamModelId;
  let taskMetadata = projectImageTaskMetadata(journal.taskMetadata);
  let imageOperationContext = parseImageOperationContext(journal.imageOperationContext);
  if (imageOperationContext?.providerConnectionFingerprint
    && imageOperationContext.providerConnectionFingerprint !== imageOperationProviderFingerprint(provider)) {
    throw new CloudAiError('IMAGE_TASK_RECOVERY_REQUIRED', '原任务渠道账户已变化，需要管理员核对；不会重新生成', 409);
  }
  const preserveMetadata = route.adapterKey === 'GENERIC_OPENAI_IMAGE' && config.profile === 'GENERIC_TASK'
    && imageAdapterConfig(route.adapterConfig).preserveTaskMetadata === true;
  const input: ImageInput = {
    userId, clientRequestId, model: snapshot.canonicalModelKey, prompt: '', inputImages: [],
    aspectRatio: '1:1', resolution: typeof snapshot.request.resolution === 'string' ? snapshot.request.resolution : undefined,
    outputFormat: snapshot.request.outputFormat === 'gif' ? 'gif' : 'png', count: resultLimit,
  };
  const recoveryIdentity = { taskId: identity?.taskId ?? '', statusUrl: identity?.statusUrl ?? '',
    resultUrl: identity?.resultUrl || directImageSources[0] || '' };
  try {
    await assertPublicProviderUrl(provider.baseUrl);
    const initial = directImageSources.length ? { status: 'success', data: directImageSources.map(url => ({ url })) }
      : { task_id: identity!.taskId, status: 'processing', status_url: identity!.statusUrl,
        ...(identity!.resultUrl ? { result_url: identity!.resultUrl } : {}) };
    const sources = await resolveImageAdapterResponse(provider, secrets, initial, [], resultLimit, undefined,
      async (path, body, timeoutMs) => {
        if (body !== undefined) throw new Error('Image recovery only permits GET');
        return configuredImageTaskEnvelope(await providerRequest(provider, secrets, path, undefined, timeoutMs), config, identity?.taskId ?? '');
      }, {
        clientRequestId, canonicalModel: snapshot.canonicalModelKey, routeId: route.id, providerId: provider.id,
        adapterKey: route.adapterKey || 'LEGACY', configuredModel: submittedModel,
        submittedModel, profile: config.profile,
        adapterExecutionStartedAt: Date.now(),
      }, async (path, timeoutMs) => configuredImageTaskEnvelope(
        await imageTaskResultContent(provider, secrets, path, timeoutMs), config, identity?.taskId ?? ''),
      preserveMetadata ? metadata => { taskMetadata = mergeImageTaskMetadata(taskMetadata, metadata); } : undefined, strictFileRoute);
    const images = await persistGeneratedImageResultsAndScheduleMirrors(sources, provider.name, {
      clientRequestId, canonicalModel: snapshot.canonicalModelKey, routeId: route.id,
      providerId: provider.id, adapterKey: route.adapterKey || 'LEGACY',
      requireAnimatedGif: input.outputFormat === 'gif',
    });
    if (!images.length) throw new ImageTaskRecoveryRequiredError(recoveryIdentity, 'result', 'result_not_ready');
    if (imageOperationContext) {
      const imageDimensions = await imageOperationResultDimensions(images);
      if (imageDimensions) imageOperationContext = { ...imageOperationContext, imageDimensions };
    }
    await settleImageCredits(prisma, input, request.id, '0', images.length, {
      images, imageAssets: images.map(url => ({ assetType: 'image', url })),
      ...(taskMetadata ? { taskMetadata } : {}),
      ...(imageOperationContext ? { imageOperationContext } : {}),
      provider: publicWalletImageProviderKind(provider), providerChannelId: provider.id,
      providerChannelName: provider.name, model: snapshot.canonicalModelKey,
    }, snapshot, route.id);
    console.info('[image_task_recovered]', { clientRequestId, taskId: recoveryIdentity.taskId, resultCount: images.length, newGenerationSubmitted: false });
    return getWalletImageGenerationByRequest(prisma, userId, clientRequestId);
  } catch (error) {
    if (error instanceof ImageTaskTerminalFailureError) {
      await releaseImageCredits(prisma, input, request.id, serializeCredit(request.estimatedCredits),
        buildFailureDiagnostic(error, { stage: 'request_recovery', resolution: input.resolution }));
      return getWalletImageGenerationByRequest(prisma, userId, clientRequestId);
    }
    const pending = error instanceof ImageTaskRecoveryRequiredError ? error
      : new ImageTaskRecoveryRequiredError(recoveryIdentity, 'result', 'read_not_retryable', error);
    await retainImageRetryRecovery(prisma, userId, request.id, pending, provider.id);
    throw new CloudAiError('IMAGE_TASK_RECOVERY_REQUIRED', '原任务结果仍待确认，已保留预扣积分；不会重新生成', 503);
  }
}


export type VideoInput = {
  userId: string;
  clientRequestId: string;
  provider?: 'new-api' | 'xais-chat' | 'mikoto' | 'minimax' | undefined;
  providerChannelId?: string | undefined;
  model: string;
  prompt: string;
  inputImages: string[];
  inputVideos: string[];
  inputAudios: string[];
  aspectRatio: string | undefined;
  resolution?: string | undefined;
  duration?: number | undefined;
  inputMode?: 'REF' | 'FLF' | undefined;
  generateAudio?: boolean | undefined;
  count: number;
};

const isSeedance20VideoModel = (model: string) => {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token === 'seedance2'
    || token === 'seedance20'
    || token === 'seedance2fast'
    || token === 'seedance20fast'
    || token === 'sourcemix20'
    || token === 'sourcemix20fast';
};

const isMiniMaxH3VideoModel = (model: string) => (
  model.trim().toLowerCase().replace(/[\s_.-]+/g, '') === 'minimaxh3'
);

const VIDEO_RESULT_KEYS = /^(?:result|results|output|outputs|video|videos|video_url|videoUrl|result_url|resultUrl|cos_url|cosUrl|url|urls|uri|uris|href|download|downloads|file|files)$/i;
const VIDEO_REFERENCE_KEYS = /^(?:image|images|input|inputs|reference|references|referenceImages|referenceVideos|referenceAudios|audio|audios)$/i;

function hasImageResultExtension(value: string) {
  try {
    return /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(new URL(value).pathname);
  } catch {
    return false;
  }
}

export function collectGeneratedVideoStrings(
  value: unknown,
  output: string[] = [],
  trusted = false,
  depth = 0,
): string[] {
  if (!value || depth > 10) return output;
  if (typeof value === 'string') {
    const dataUrls = value.match(/data:video\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=\s]+/gi);
    if (dataUrls) output.push(...dataUrls.map(item => item.replace(/\s+/g, '')));
    const urls = value.match(/https?:\/\/[^\s"'<>)}\]]+/gi) || [];
    for (const candidate of urls) {
      const source = candidate.replace(/[.,;，。；]+$/g, '');
      if (!hasImageResultExtension(source)
        && (trusted || /\.(?:avi|m4v|mov|mp4|webm)(?:$|[?#])/i.test(source)
          || /\/v1\/ai\/video-results\/|\/generated-videos\//i.test(source))) {
        output.push(source);
      }
    }
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectGeneratedVideoStrings(
        item,
        output,
        item && typeof item === 'object' ? false : trusted,
        depth + 1,
      );
    }
    return output;
  }
  if (typeof value !== 'object') return output;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (VIDEO_REFERENCE_KEYS.test(key) || /^(?:error|err|message|msg|detail|trace|stack|debug)$/i.test(key)) continue;
    const nestedTrusted = VIDEO_RESULT_KEYS.test(key);
    if (typeof nested === 'string' && /^(?:b64_json|video_base64|base64)$/i.test(key)) {
      output.push(`data:video/mp4;base64,${nested.replace(/^data:video\/[a-zA-Z0-9.+-]+;base64,/i, '')}`);
      continue;
    }
    collectGeneratedVideoStrings(nested, output, nestedTrusted, depth + 1);
  }
  return output;
}

export async function mirrorGeneratedVideoResponse(
  value: unknown,
  _providerName: string,
  mirrorVideo: (source: string) => Promise<string> = mirrorGeneratedVideoResultToStorage,
  trusted = false,
) {
  const sources = Array.from(new Set(collectGeneratedVideoStrings(value, [], trusted)));
  if (!sources.length) return value;
  const mirrored = await Promise.all(sources.map(async (source) => {
    try {
      return await mirrorVideo(source);
    } catch (error) {
      throw new Error('视频结果保存失败', { cause: error });
    }
  }));
  return { walletVideoResults: mirrored };
}

/**
 * Provider result URLs on the provider origin can require the same bearer
 * token that was used for the status request.  Never forward that token to a
 * different origin (signed CDN URLs must remain unauthenticated).
 */
export function providerVideoResultRequestHeaders(
  provider: Pick<AiProviderChannel, 'baseUrl'>,
  source: string,
  secrets: ProviderSecrets,
) {
  if (!/^https?:\/\//i.test(source)) return undefined;
  try {
    const sourceOrigin = new URL(source).origin;
    const providerOrigin = new URL(provider.baseUrl).origin;
    return sourceOrigin === providerOrigin ? upstreamHeaders(secrets) : undefined;
  } catch {
    return undefined;
  }
}

const isKlingVideoModel = (model: string) => /kling/i.test(model.trim());

function videoProviderKind(provider?: VideoInput['provider']) {
  if (provider === 'xais-chat') return 'XAIS' as const;
  if (provider === 'new-api') return 'NEW_API' as const;
  if (provider === 'mikoto') return 'MIKOTO' as const;
  if (provider === 'minimax') return 'MINIMAX' as const;
  return undefined;
}

export function videoCapabilityForModel(model: string): AiCapability {
  return isMiniMaxH3VideoModel(model) ? 'VIDEO_MINIMAX' : 'VIDEO';
}

export function providerSupportsVideoModel(
  provider: { capabilities: readonly AiCapability[] },
  model: string,
) {
  return provider.capabilities.includes(videoCapabilityForModel(model));
}

export function videoRouteSupportsRequest<T extends {
  channel: { capabilities: readonly AiCapability[] } | null;
  capabilitiesOverride?: unknown;
  metadata?: unknown;
}>(
  route: T,
  model: string,
  resolution?: string,
  duration?: number,
  managedRouting = false,
  aspectRatio?: string,
  input?: Pick<VideoInput, 'prompt' | 'inputImages' | 'inputVideos' | 'inputAudios' | 'inputMode'>,
) {
  if (!route.channel) return false;
  if (!managedRouting && !providerSupportsVideoModel(route.channel, model)) return false;
  const capabilities = effectiveRouteCapabilitiesOverride(route, managedRouting);
  if (!catalogModelSupportsVideoRequest(capabilities, resolution, duration, aspectRatio)) return false;
  return !input || catalogModelSupportsVideoInputs(capabilities, input);
}

export function catalogModelSupportsVideoRequest(
  capabilitiesValue: unknown,
  resolution?: string,
  duration?: number,
  aspectRatio?: string,
) {
  const capabilities = resolveVideoCapabilities(capabilitiesValue);
  const requestedResolution = String(resolution || '').trim().toLowerCase();
  if (requestedResolution
    && capabilities.resolutions.length > 0
    && !capabilities.resolutions.includes(requestedResolution)) return false;
  if (duration !== undefined && !videoDurationAllowed(capabilities, duration)) return false;
  return videoAspectRatioAllowed(capabilities, aspectRatio);
}

export function catalogModelSupportsVideoInputs(
  capabilitiesValue: unknown,
  input: Pick<VideoInput, 'prompt' | 'inputImages' | 'inputVideos' | 'inputAudios' | 'inputMode'>,
) {
  return videoCapabilitiesSupportRequest(capabilitiesValue, {
    ...input,
    count: 1,
  });
}

export async function selectVideoProvider(
  prisma: PrismaClient,
  preference?: VideoInput['provider'],
  providerChannelId?: string,
  requestedModel?: string,
  managedRouting = false,
) {
  const kind = videoProviderKind(preference);
  const common = { status: 'ACTIVE' as const, capabilities: { hasSome: VIDEO_PROVIDER_CAPABILITIES } };
  if (providerChannelId) {
    const selected = await prisma.aiProviderChannel.findFirst({
      where: {
        status: 'ACTIVE',
        id: providerChannelId,
        ...(kind ? { kind } : {}),
      },
    });
    if (!selected) throw new CloudAiError('provider_unavailable', '所选视频渠道不可用或已被停用', 503);
    if (!managedRouting && requestedModel && !providerSupportsVideoModel(selected, requestedModel)) {
      throw new CloudAiError('provider_model_family_mismatch', '所选视频渠道不支持该模型', 400);
    }
    await assertPublicProviderUrl(selected.baseUrl);
    return selected;
  }
  const preferredCandidates = kind
    ? await prisma.aiProviderChannel.findMany({ where: { ...common, kind }, orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }] })
    : [];
  const preferred = requestedModel
    ? preferredCandidates.filter(provider => providerSupportsVideoModel(provider, requestedModel))
    : preferredCandidates;
  if (kind && preferred.length === 0) {
    throw new CloudAiError(
      'provider_unavailable',
      `Video provider ${preference} is unavailable or disabled`,
      503,
    );
  }
  const fallbackCandidates = preferred.length === 0
    ? await prisma.aiProviderChannel.findMany({ where: common, orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }] })
    : [];
  const fallback = requestedModel
    ? fallbackCandidates.filter(provider => providerSupportsVideoModel(provider, requestedModel))
    : fallbackCandidates;
  const provider = chooseProviderForCapability(preferred.length ? preferred : fallback, 'VIDEO');
  if (!provider) throw new CloudAiError('provider_unavailable', '当前没有可用的视频渠道', 503);
  await assertPublicProviderUrl(provider.baseUrl);
  return provider;
}

function xaisVideoBody(input: VideoInput) {
  const references = [...input.inputImages, ...input.inputVideos, ...input.inputAudios];
  return {
    prompt: input.prompt,
    model: input.model,
    ref: references,
    ...(input.aspectRatio ? { ratio: input.aspectRatio } : {}),
    custom_field: {
      res: input.resolution || '720p',
      input: isSeedance20VideoModel(input.model) ? 'REF' : input.inputMode || 'REF',
      duration: String(input.duration || 15),
      outputFormat: 'video/mp4',
    },
  };
}

export function resolveMikotoSeedanceModel(model: string, resolution?: string) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  const isFast = token.includes('sourcemix20fast')
    || token.includes('seedance2fast')
    || token.includes('seedance20fast')
    || token.includes('seedancefast');
  const normalizedResolution = String(resolution || '').trim().toLowerCase();
  if (isFast) return normalizedResolution === '480p' ? 'seedance-fast-480p' : 'seedance-fast-720p';
  return normalizedResolution === '1080p' ? 'seedance-2.0-1080p' : 'seedance-2.0-720p';
}

function isMikotoOmniKlingModel(model: string) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token.includes('omni') || token.includes('klingo1');
}

function isMikotoKlingModelForFamily(model: string, omni: boolean) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token.includes('kling') && isMikotoOmniKlingModel(model) === omni;
}

export function resolveMikotoKlingModel(model: string) {
  const trimmed = model.trim();
  const token = trimmed.toLowerCase().replace(/[\s_.-]+/g, '');
  if (token === 'klingomnivideo') return 'kling-o1-text-to-video';
  if (token === 'klingvideo') return 'kling-v2.6-pro-t2v';
  return trimmed;
}

export function resolveMikotoVideoModel(model: string, resolution?: string) {
  return isKlingVideoModel(model)
    ? resolveMikotoKlingModel(model)
    : resolveMikotoSeedanceModel(model, resolution);
}

function isMikotoFastSeedanceModel(model: string) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token.includes('sourcemix20fast')
    || token.includes('seedance2fast')
    || token.includes('seedance20fast')
    || token.includes('seedancefast');
}

function isMikotoSoraV3ProModel(model: string) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  return token === 'sorav3pro';
}

function isMikotoSeedanceModelForFamily(model: string, fast: boolean) {
  const token = model.trim().toLowerCase().replace(/[\s_.-]+/g, '');
  if (!token.includes('seedance') && !token.includes('sourcemix')) return false;
  return isMikotoFastSeedanceModel(model) === fast;
}

/**
 * Mikoto deployments do not all expose the same public model alias. Prefer
 * the channel's configured model when it matches the requested family, then
 * try the resolution-aware aliases used by older deployments and the two
 * canonical Seedance aliases used by newer deployments.
 */
export function mikotoSeedanceModelCandidates(input: VideoInput, configuredModel?: string | null) {
  const fast = isMikotoFastSeedanceModel(input.model);
  const resolution = String(input.resolution || '720p').trim().toLowerCase();
  const referenceCount = (input.inputImages?.length ?? 0)
    + (input.inputVideos?.length ?? 0)
    + (input.inputAudios?.length ?? 0);
  const supportsSoraV3Pro = !fast && resolution === '720p' && referenceCount <= 12;
  const candidates = [
    configuredModel?.trim(),
    resolveMikotoSeedanceModel(input.model, input.resolution),
    fast ? 'seedance-2.0-fast' : 'seedance-2.0',
    fast ? 'seedance2fast' : 'seedance2',
    ...(supportsSoraV3Pro ? ['sora-v3-pro'] : []),
  ].filter((model): model is string => (
    !!model && (
      isMikotoSeedanceModelForFamily(model, fast)
      || (supportsSoraV3Pro && isMikotoSoraV3ProModel(model))
    )
  ));
  return Array.from(new Set(candidates));
}

/**
 * The canvas uses stable public Kling names, while Mikoto exposes versioned
 * upstream model IDs. Prefer an explicitly configured channel model, then the
 * known Mikoto alias, followed by matching IDs reported by /v1/models.
 */
export function mikotoKlingModelCandidates(
  input: VideoInput,
  configuredModel?: string | null,
  discoveredModels: string[] = [],
) {
  const omni = isMikotoOmniKlingModel(input.model);
  const candidates = [
    configuredModel?.trim(),
    resolveMikotoKlingModel(input.model),
    ...discoveredModels.map(model => model.trim()),
    input.model.trim(),
  ].filter((model): model is string => (
    !!model && isMikotoKlingModelForFamily(model, omni)
  ));
  return Array.from(new Set(candidates));
}

function mikotoVideoModel(input: VideoInput, modelOverride?: string) {
  return modelOverride?.trim() || resolveMikotoVideoModel(input.model, input.resolution);
}

export function mikotoSoraV3ProVideoBody(input: VideoInput, model = 'sora-v3-pro') {
  const duration = Math.max(4, Math.min(15, Math.round(Number(input.duration) || 15)));
  const [imageUrl, ...referenceImageUrls] = input.inputImages;
  const referenceMode = input.inputMode === 'FLF'
    ? input.inputImages.length >= 2 ? 'start_end' : 'start_frame'
    : 'auto';
  return {
    model,
    prompt: input.prompt,
    seconds: String(duration),
    aspect_ratio: input.aspectRatio || '16:9',
    resolution: '720p',
    ...(imageUrl ? { image_url: imageUrl } : {}),
    ...(referenceImageUrls.length ? { reference_image_urls: referenceImageUrls } : {}),
    ...(input.inputVideos.length === 1
      ? { reference_video: input.inputVideos[0] }
      : input.inputVideos.length > 1 ? { reference_videos: input.inputVideos } : {}),
    ...(input.inputAudios.length
      ? { audio_url: input.inputAudios.length === 1 ? input.inputAudios[0] : input.inputAudios }
      : {}),
    video_config: { reference_mode: referenceMode },
  };
}

function mikotoVideoBody(input: VideoInput, modelOverride?: string) {
  const requestedDuration = Math.max(4, Math.min(15, Math.round(Number(input.duration) || 15)));
  const duration = isKlingVideoModel(input.model)
    ? ([5, 10, 15].find(value => value >= requestedDuration) ?? 15)
    : requestedDuration;
  const model = mikotoVideoModel(input, modelOverride);
  if (isMikotoSoraV3ProModel(model)) return mikotoSoraV3ProVideoBody(input, model);
  const hasReferences = input.inputImages.length > 0
    || input.inputVideos.length > 0
    || input.inputAudios.length > 0;
  if (isKlingVideoModel(input.model)) {
    const isOmni = /omni/i.test(input.model);
    const resolution = input.resolution === '1080p' ? '1080p' : '720p';
    const vertical = input.aspectRatio === '9:16';
    const size = resolution === '1080p'
      ? (vertical ? '1080x1920' : '1920x1080')
      : (vertical ? '720x1280' : '1280x720');
    const content = [
      { type: 'text', text: input.prompt },
      ...input.inputImages.map(url => ({
        type: 'image_url',
        image_url: { url, detail: 'high' },
      })),
    ];
    const extraBody = {
      seconds: duration,
      duration,
      aspect_ratio: input.aspectRatio || '16:9',
      aspectRatio: input.aspectRatio || '16:9',
      resolution,
      size,
      reference_mode: isOmni ? 'element' : 'frame',
    };
    return {
      model,
      prompt: input.prompt,
      messages: [{ role: 'user', content: input.inputImages.length ? content : input.prompt }],
      seconds: String(duration),
      duration,
      aspect_ratio: input.aspectRatio || '16:9',
      aspectRatio: input.aspectRatio || '16:9',
      resolution,
      size,
      reference_mode: isOmni ? 'element' : 'frame',
      extra_body: extraBody,
    };
  }
  return {
    model,
    prompt: input.prompt,
    duration,
    ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    ...(input.inputImages.length ? { images: input.inputImages } : {}),
    ...(input.inputVideos.length ? { referenceVideos: input.inputVideos } : {}),
    ...(input.inputAudios.length ? { referenceAudios: input.inputAudios } : {}),
    ...(hasReferences ? { reference_mode: input.inputMode === 'FLF' ? 'frame' : 'media' } : {}),
  };
}

export function minimaxVideoBody(input: VideoInput) {
  const isFirstLastFrame = input.inputMode === 'FLF';
  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: input.prompt },
    ...input.inputImages.map((url, index) => ({
      type: 'image_url',
      image_url: { url },
      role: isFirstLastFrame
        ? index === 0 ? 'first_frame' : 'last_frame'
        : 'reference_image',
    })),
    ...input.inputVideos.map((url) => ({
      type: 'video_url',
      video_url: { url },
      role: 'reference_video',
    })),
    ...input.inputAudios.map((url) => ({
      type: 'audio_url',
      audio_url: { url },
      role: 'reference_audio',
    })),
  ];
  const requestedResolution = String(input.resolution || '').trim().toLowerCase();
  // MiniMax H3 accepts only its native 768P/2K labels. Keep the client's
  // Seedance-compatible 480p/720p/1080p controls and translate them here.
  const resolution = requestedResolution === '1080p' || requestedResolution === '2k'
    ? '2K'
    : '768P';
  const requestedRatio = input.aspectRatio?.trim() || 'adaptive';
  let ratio = requestedRatio;
  if (content.length === 1 && requestedRatio === 'adaptive') {
    ratio = '16:9';
  } else if (isFirstLastFrame && input.inputImages.length > 0) {
    ratio = 'adaptive';
  }
  const duration = Math.max(4, Math.min(15, Math.round(Number(input.duration) || 5)));
  return {
    model: 'MiniMax-H3',
    content,
    resolution,
    duration,
    ratio,
  };
}

function shouldTryMikotoVideoModel(error: unknown) {
  if (error instanceof UpstreamImageError) {
    return [400, 404, 422, 500, 502, 503, 504].includes(error.status);
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : '';
  return /(?:503|temporarily unavailable|no available channel|model.+(?:not found|unavailable))/i.test(message);
}

async function reserveVideo(
  prisma: PrismaClient,
  input: VideoInput,
  pricingSnapshot: PricingSnapshot | undefined,
  canonicalModelKey: string,
  dispatch: VideoDispatch,
) {
  const estimated = pricingSnapshot
    ? estimateSnapshotCredits(pricingSnapshot)
    : calculateVideoRequestCredits(
      undefined,
      String(env.VIDEO_REQUEST_CREDITS),
      input.duration,
      input.resolution,
      input.count,
      {
        imageCount: input.inputImages.length,
        videoCount: input.inputVideos.length,
      },
    ).toString();
  const estimatedCredits = creditDecimal(estimated);
  return prisma.$transaction(async transaction => {
    const billingMemberId = selectedMember(input.userId);
    const billing = billingAccount(transaction, input.userId, billingMemberId);
    // Insert the unique request first. A concurrent replay rolls back before
    // it can reserve credits or create an extra batch.
    const request = await transaction.aiRequest.create({ data: {
      userId: input.userId,
      clientRequestId: input.clientRequestId,
      billingMemberId,
      capability: 'VIDEO',
      logicalModel: canonicalModelKey ?? input.model,
      ...(pricingSnapshot ? {
        canonicalModelId: pricingSnapshot.canonicalModelId,
        routeId: pricingSnapshot.routeId,
        priceVersionId: pricingSnapshot.priceVersionId,
        pricingSnapshot: toInputJson(pricingSnapshot),
      } : {}),
      status: 'RESERVED',
      estimatedCredits,
      videoDispatch: sealVideoDispatch(input, dispatch),
      videoTasks: { create: Array.from({ length: input.count }, (_, outputIndex) => ({
        outputIndex,
        routeId: dispatch.genericRouteIds[0] ?? null,
        status: 'QUEUED',
        nextPollAt: new Date(),
      })) },
    }, include: { videoTasks: { orderBy: { outputIndex: 'asc' } } } });
    const updated = await billing.debit(estimatedCredits, { availableCredits: { decrement: estimatedCredits }, reservedCredits: { increment: estimatedCredits } }, true);
    if (updated.count !== 1) throw new CloudAiError('insufficient_credits', '授权钱包余额不足', 402);
    const wallet = await billing.balance();
    await billing.record({ data: {
      userId: input.userId, requestId: request.id, type: 'RESERVE', amount: estimatedCredits.negated(),
      balanceAfter: wallet.availableCredits, description: '视频请求预扣',
    } });
    return publicVideoRequest(request);
  });
}

export async function executeWalletVideoGeneration(prisma: PrismaClient, input: VideoInput) {
  const admissionDeadline = Date.now() + 60_000;
  const existing = await getVideoRequestByClientId(prisma, input.userId, input.clientRequestId);
  if (existing) return existing;
  const referenceImages = input.inputImages;
  try {
    await ensureAiCatalogSeeded(prisma);
    const catalogResolution = catalogDelegateAvailable(prisma)
      ? await resolveCatalogModel(prisma, input.model, 'video', {
        requireEnabled: true,
      })
      : null;
    const canonicalModelKey = catalogResolution?.model.canonicalModelKey ?? input.model;
    const requestedCanonicalModel = catalogResolution?.requestIdentity.requestedCanonicalModel ?? input.model;
    const managedRouting = catalogResolution?.model.routingMode === 'MANAGED';
    if (managedRouting && (input.provider || input.providerChannelId)) {
      console.info('[legacy_wallet_route_hint_ignored]', {
        requestedCanonicalModel,
        resolvedCanonicalModel: canonicalModelKey,
        legacyProviderHint: input.provider ?? null,
        legacyProviderChannelId: input.providerChannelId ?? null,
        ignored: true,
        usageContext: 'video_generation',
      });
    }
    let normalizedManagedRequest: NormalizedVideoRequest | null = null;
    if (managedRouting && catalogResolution) {
      try {
        normalizedManagedRequest = normalizeManagedVideoRequest(
          input,
          canonicalModelKey,
          catalogResolution.model.capabilities,
        );
      } catch (error) {
        if (error instanceof ManagedVideoRequestError) {
          throw new CloudAiError(error.code, error.message, error.statusCode);
        }
        throw error;
      }
      input = {
        ...input,
        resolution: normalizedManagedRequest.resolution,
        duration: normalizedManagedRequest.duration,
        aspectRatio: normalizedManagedRequest.aspectRatio,
        inputMode: normalizedManagedRequest.inputMode,
        count: normalizedManagedRequest.count,
      };
    }
    if (!catalogResolution && isSeedance20VideoModel(input.model)
      && (input.inputImages.length > 9 || input.inputVideos.length > 3 || input.inputAudios.length > 3)) {
      throw new CloudAiError('invalid_request', 'Seedance 2.0 supports 9 images, 3 videos, and 3 audios at most', 400);
    }
    if (!catalogResolution && isMiniMaxH3VideoModel(input.model)
      && (input.inputImages.length > 9 || input.inputVideos.length > 3 || input.inputAudios.length > 3)) {
      throw new CloudAiError('invalid_request', 'MiniMax H3 supports 9 images, 3 videos, and 3 audios at most', 400);
    }
    if (catalogResolution && !managedRouting
      && !catalogModelSupportsVideoRequest(
        catalogResolution.model.capabilities,
        input.resolution,
        input.duration,
        input.aspectRatio,
      )) {
      throw new CloudAiError('invalid_request', '所选视频模型不支持该分辨率、时长或画面比例', 400);
    }
    if (catalogResolution && !managedRouting
      && !catalogModelSupportsVideoInputs(catalogResolution.model.capabilities, input)) {
      throw new CloudAiError('invalid_request', '所选视频模型不支持当前输入素材或输入模式', 400);
    }
    input = {
      ...input,
      inputImages: await resolveReferenceImageSources(prisma, input.userId, input.inputImages),
    };
    await Promise.all([
      resolveVideoReferenceSources(prisma, input.userId, input.inputVideos, 'video'),
      resolveVideoReferenceSources(prisma, input.userId, input.inputAudios, 'audio'),
    ]);
    if (normalizedManagedRequest) {
      normalizedManagedRequest = { ...normalizedManagedRequest, inputImages: input.inputImages };
    }
    const compatibleCatalogRoutes = catalogResolution
      ? managedRouting && normalizedManagedRequest
        ? selectManagedVideoRoutes(
          catalogResolution.enabledRoutes.map(route => ({
            ...route,
            // Video route overrides are the actual upstream SKU boundary. Do
            // not discard a persisted override based on legacy discovery metadata.
            capabilitiesOverride: route.capabilitiesOverride,
          })),
          catalogResolution.model.id,
          catalogResolution.model.capabilities,
          normalizedManagedRequest,
          catalogResolution.model.defaultRouteId,
        )
        : catalogResolution.enabledRoutes.filter(route => (
          videoRouteSupportsRequest(
            route,
            canonicalModelKey,
            input.resolution,
            input.duration,
            false,
            input.aspectRatio,
            input,
          )
        ))
      : [];
    if (!managedRouting
      && input.providerChannelId
      && catalogResolution
      && !compatibleCatalogRoutes.some(route => route.channelId === input.providerChannelId)) {
      throw new CloudAiError('provider_model_family_mismatch', '所选视频渠道不支持该模型能力', 400);
    }
    if (managedRouting && compatibleCatalogRoutes.length === 0) {
      throw new ModelCatalogError(
        'MODEL_ROUTE_NOT_AVAILABLE',
        'No operational route supports the selected canonical video model request',
        503,
      );
    }
    const compatibleDefaultRoute = catalogResolution?.route
      ? compatibleCatalogRoutes.find(route => route.id === catalogResolution.route?.id) ?? compatibleCatalogRoutes[0]
      : compatibleCatalogRoutes[0];
    const provider = await selectVideoProvider(
      prisma,
      managedRouting ? undefined : input.provider,
      (managedRouting ? compatibleDefaultRoute?.channelId : input.providerChannelId)
        ?? compatibleDefaultRoute?.channelId
        ?? undefined,
      canonicalModelKey,
      managedRouting,
    );
    const route = compatibleCatalogRoutes.find(candidate => candidate.channelId === provider.id)
      ?? (catalogResolution?.route?.channelId === null ? catalogResolution.route : null)
      ?? null;
    if (catalogResolution && route && route.canonicalModelId !== catalogResolution.model.id) {
      throw new ModelCatalogError(
        'MODEL_IDENTITY_MISMATCH',
        'Video route does not belong to the requested canonical model',
        409,
      );
    }
    if (catalogResolution) {
      assertCanonicalModelIdentity(
        catalogResolution.requestIdentity.matchedBy === 'canonical'
          ? catalogResolution.requestIdentity.requestedModel
          : catalogResolution.requestIdentity.requestedCanonicalModel,
        catalogResolution.model.canonicalModelKey,
      );
    }
    const upstreamInput = {
      ...input,
      model: route?.upstreamModelId
        ?? (catalogResolution ? legacyUpstreamModelForCanonical(canonicalModelKey, 'video') : input.model),
    };
    const pricingSnapshot = catalogResolution
      ? await capturePricingSnapshot(prisma, catalogResolution.model, route?.id ?? null, {
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        count: input.count,
        inputMode: input.inputMode ?? 'REF',
        referenceImageCount: input.inputImages.length,
        referenceVideoCount: input.inputVideos.length,
        ...(input.duration !== undefined
          ? { referenceVideoSeconds: input.duration * input.inputVideos.length }
          : {}),
        ...(input.resolution ? { referenceVideoResolution: input.resolution } : {}),
      }, input.userId)
      : undefined;
    const adapter = managedRouting && route ? getVideoAdapter(route.adapterKey) : undefined;
    if (managedRouting && !adapter) {
      throw new CloudAiError('video_adapter_unavailable', '视频渠道当前不可用', 503);
    }
    if (provider.kind === 'MIKOTO' && isKlingVideoModel(upstreamInput.model)) {
      const maxImages = /omni/i.test(upstreamInput.model) ? 3 : 2;
      if (upstreamInput.inputImages.length > maxImages || upstreamInput.inputVideos.length || upstreamInput.inputAudios.length) {
        throw new CloudAiError('invalid_request', `当前 Kling 渠道最多支持 ${maxImages} 张参考图`, 400);
      }
    }
    const genericRouteIds = adapter?.executionMode === 'async-task'
      ? [route!, ...compatibleCatalogRoutes.filter(candidate => candidate.id !== route?.id)]
        .filter(candidate => candidate.channel && getVideoAdapter(candidate.adapterKey)?.executionMode === 'async-task')
        .map(candidate => candidate.id)
      : [];
    if (input.generateAudio !== undefined && genericRouteIds.length === 0) {
      throw new CloudAiError('invalid_request', '当前视频渠道不支持设置生成音频，请配置支持该参数的适配器', 400);
    }
    if (Date.now() >= admissionDeadline) {
      throw new CloudAiError('video_admission_expired', '视频提交校验超时，任务未受理', 408);
    }
    return await reserveVideo(prisma, upstreamInput, pricingSnapshot, canonicalModelKey, {
      providerChannelId: provider.id, genericRouteIds, input: { ...upstreamInput, inputImages: referenceImages },
      ...(normalizedManagedRequest ? { normalizedInput: normalizedManagedRequest } : {}),
    });
  } catch (error) {
    // A competing transaction may have won while this request was being prepared.
    const replay = await getVideoRequestByClientId(prisma, input.userId, input.clientRequestId);
    if (replay) return replay;
    throw error;
  }
}

export function legacyVideoSubmitRejected(error: unknown) {
  const status = error instanceof UpstreamImageError ? error.status
    : error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
  // 409 can be an existing idempotency receipt. 429/5xx and response loss
  // are not conclusive enough to resend a potentially accepted generation.
  return [400, 401, 402, 403, 404, 405, 415, 422].includes(status);
}

export async function submitLegacyVideoTask(provider: AiProviderChannel, upstreamInput: VideoInput, idempotencyKey: string) {
  await assertPublicProviderUrl(provider.baseUrl);
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  let mikotoVideoModels: string[] = [];
  if (provider.kind === 'MIKOTO' && isKlingVideoModel(upstreamInput.model)) {
    try {
      const value = await providerRequest(provider, secrets, '/v1/models', undefined, 15_000);
      mikotoVideoModels = collectProviderModelIds(value);
    } catch {
      // Discovery is optional; the model mapping has a configured fallback.
    }
  }
  const path = provider.kind === 'XAIS'
    ? '/xais/workerTaskStart'
    : provider.kind === 'MIKOTO' ? '/v1/videos'
      : provider.kind === 'MINIMAX' ? minimaxH3EndpointPath(provider.baseUrl, '/v2/video_generation')
      : '/v1/video/generations';
  const mikotoModels = provider.kind === 'MIKOTO'
      ? isSeedance20VideoModel(upstreamInput.model)
      ? mikotoSeedanceModelCandidates(upstreamInput, provider.defaultModel)
      : isKlingVideoModel(upstreamInput.model)
        ? mikotoKlingModelCandidates(upstreamInput, provider.defaultModel, mikotoVideoModels)
        : []
    : [];
  const modelAttempts = mikotoModels.length > 0 ? mikotoModels : [undefined];
  let result: unknown = null;
  let lastError: unknown = null;
  for (let modelIndex = 0; modelIndex < modelAttempts.length; modelIndex += 1) {
    const modelOverride = modelAttempts[modelIndex];
    const body = provider.kind === 'XAIS' ? xaisVideoBody(upstreamInput) : provider.kind === 'MIKOTO' ? mikotoVideoBody(upstreamInput, modelOverride) : provider.kind === 'MINIMAX' ? minimaxVideoBody(upstreamInput) : {
      model: upstreamInput.model,
      prompt: upstreamInput.prompt,
      n: 1,
      ...(upstreamInput.inputImages.length ? { images: upstreamInput.inputImages } : {}),
      ...(upstreamInput.inputVideos.length ? { videos: upstreamInput.inputVideos } : {}),
      ...(upstreamInput.inputAudios.length ? { audios: upstreamInput.inputAudios } : {}),
      ...(isSeedance20VideoModel(upstreamInput.model)
        ? { ref: [...upstreamInput.inputImages, ...upstreamInput.inputVideos, ...upstreamInput.inputAudios] }
        : {}),
      ...(upstreamInput.aspectRatio ? { aspect_ratio: upstreamInput.aspectRatio, ratio: upstreamInput.aspectRatio } : {}),
      ...(upstreamInput.resolution ? { resolution: upstreamInput.resolution } : {}),
      ...(upstreamInput.duration ? { duration: upstreamInput.duration } : {}),
    };
    try {
      result = await providerRequest(provider, secrets, path, body, undefined, { 'Idempotency-Key': idempotencyKey });
      const failure = getFailure(result);
      if (failure) {
        // A structured rejection with no receipt is safe to fail; a gateway
        // message without an explicit rejection is not proof of delivery.
        const failureStatus = Number(/^HTTP (4\d\d)\b/i.exec(failure)?.[1]);
        throw new UpstreamImageError(Number.isFinite(failureStatus) ? failureStatus : 0, failure);
      }
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      if (provider.kind === 'MIKOTO'
         && (isSeedance20VideoModel(upstreamInput.model) || isKlingVideoModel(upstreamInput.model))
        && modelIndex < modelAttempts.length - 1
        && legacyVideoSubmitRejected(error) && shouldTryMikotoVideoModel(error)) {
        continue;
      }
      throw error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  if (lastError) throw new Error('Mikoto video generation failed');
  const classification = classifyLegacyVideoSubmitResponse(result);
  const pollAfterMs = clampVideoPollAfterMs(videoPollHint(result));
  return {
    upstreamTaskId: classification.taskIds[0],
    source: classification.kind === 'deliverable' ? classification.sources[0] : undefined,
    pollAfterMs,
  };
}

export async function pollLegacyVideoTask(provider: AiProviderChannel, upstreamTaskId: string) {
  await assertPublicProviderUrl(provider.baseUrl);
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const path = provider.kind === 'XAIS'
    ? `/xais/workerTaskWait?json=1&id=${encodeURIComponent(upstreamTaskId)}`
    : provider.kind === 'MIKOTO'
      ? `/v1/videos/${encodeURIComponent(upstreamTaskId)}`
      : provider.kind === 'MINIMAX'
        ? minimaxH3StatusPath(provider.baseUrl, upstreamTaskId)
      : `/v1/video/generations/${encodeURIComponent(upstreamTaskId)}`;
  const upstreamStatus = await providerRequest(provider, secrets, path, undefined, 60_000);
  const waited = findVideoTaskEnvelope(upstreamStatus, upstreamTaskId)
    ?? (collectTaskIdsFromValue(upstreamStatus).length > 0
      ? { task_id: upstreamTaskId, status: 'processing' }
      : upstreamStatus);
  const terminalFailure = getVideoTerminalFailure(waited);
  if (terminalFailure) return { state: 'failed' as const, error: terminalFailure };
  if (!isVideoSuccessState(waited) && !VIDEO_PENDING_STATES.has(videoTaskState(waited))) {
    throw new Error('Upstream video state could not be confirmed');
  }
  let deliveryPayload = waited;
  if (provider.kind === 'XAIS') {
    const attachments = collectAttachmentIds(waited)
      .filter((value) => !/^(?:pending|processing|queued|completed|success|succeeded|failed|failure|error|cancelled|canceled)$/i.test(value));
    if (attachments.length > 0) {
      const resolved: unknown[] = [];
      for (const attachment of Array.from(new Set(attachments))) {
        resolved.push(await providerRequest(provider, secrets, `/xais/attUrls?att=${encodeURIComponent(attachment)}`));
      }
      deliveryPayload = { result: waited, attachments: resolved };
    }
  }
  let sources = getDeliverableVideoSources(deliveryPayload);
  if (provider.kind === 'MINIMAX' && isVideoSuccessState(waited)) {
    // H3 CDN URLs are often extensionless, so the generic media filter cannot
    // recognize them. Prefer explicit H3 output fields before resolving a
    // file_id through the provider's file API.
    const h3Sources = collectMiniMaxH3VideoSources(deliveryPayload);
    if (h3Sources.length > 0) {
      sources = h3Sources;
    } else {
      const fileIds = collectMiniMaxH3FileIds(deliveryPayload);
      for (const fileId of fileIds) {
        const retrievePaths = [
          minimaxH3EndpointPath(provider.baseUrl, `/v2/files/retrieve?file_id=${encodeURIComponent(fileId)}`),
          minimaxH3EndpointPath(provider.baseUrl, `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`),
          `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
        ];
        for (const retrievePath of new Set(retrievePaths)) {
          try {
            const filePayload = await providerRequest(provider, secrets, retrievePath);
            const retrievedSources = collectMiniMaxH3VideoSources(filePayload);
            if (retrievedSources.length > 0) {
              sources = retrievedSources;
              break;
            }
          } catch {
            // Compatibility endpoint not available; try the next download path.
          }
        }
        if (sources.length > 0) break;
      }
    }
  }
  const success = isVideoSuccessState(waited) && sources.length > 0;
  const source = success ? sources[0] : undefined;
  const pollAfterMs = clampVideoPollAfterMs(videoPollHint(upstreamStatus) ?? videoPollHint(waited));
  return { state: source ? 'completed' as const : 'processing' as const, source, pollAfterMs };
}

function videoPollHint(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  return record.poll_after_ms ?? record.pollAfterMs;
}
