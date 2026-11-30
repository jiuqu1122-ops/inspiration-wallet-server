import type { AiCapability, AiProviderChannel } from '@prisma/client';

type Channel = Pick<AiProviderChannel, 'kind' | 'capabilities' | 'defaultModel'>;
export type CatalogPath = '/v1/models' | '/v1beta/models' | '/models';

export function modelCatalogEntries(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value as unknown[];
  if (!value || typeof value !== 'object') return null;
  const { data, models } = value as { data?: unknown; models?: unknown };
  return Array.isArray(data) ? data : Array.isArray(models) ? models : null;
}

const NON_TEXT_MODEL_PATTERN = /(?:^|[-_/.\s])(?:embeddings?|embed|rerank|re-rank|image|images|imagen|img2|flux|sdxl|stable[-_.\s]?diffusion|dall[-_.\s]?e|recraft|ideogram|midjourney|seedream|nano[-_.\s]?banana|video|sora|veo|kling|seedance|tts|speech|whisper|transcrib(?:e|er)|transcription|moderation)(?:$|[-_/.\s\d])/i;

export function isLikelyTextModel(model: string) {
  const normalized = model.trim();
  return normalized.length > 0 && !NON_TEXT_MODEL_PATTERN.test(normalized);
}

export const isNativeBigmodelImageCapability = (capability: AiCapability) => capability.startsWith('IMAGE_NANO_BANANA');

export function isKnownChatModel(model: string) {
  return /^(?:gpt[-_.]?\d|chatgpt[-_.]|o[1-9](?:[-_.]|$)|claude[-_.]|deepseek[-_.](?:chat|reasoner))/i.test(model.trim())
    && isLikelyTextModel(model);
}

export function bigmodelChatDefault(channel: Channel) {
  // The admin form historically saved even chat keys with the single default IMAGE capability.
  return channel.kind === 'BIGMODEL' && channel.capabilities.length === 1 && channel.capabilities[0] === 'IMAGE'
    && isKnownChatModel(channel.defaultModel ?? '');
}

export function modelCatalogPlan(channel: Channel): { paths: CatalogPath[]; alternatives?: boolean } {
  if (channel.kind === 'VOLCENGINE_ARK') return { paths: ['/models'] };
  if (channel.kind === 'MINIMAX') return { paths: [] };
  if (channel.kind !== 'BIGMODEL') return { paths: ['/v1/models'] };
  const caps = channel.capabilities;
  if (caps.length === 1 && caps[0] === 'IMAGE') {
    const model = channel.defaultModel?.trim() ?? '';
    if (bigmodelChatDefault(channel) || /^gpt[-_.]image(?:[-_.]|$)/i.test(model)) return { paths: ['/v1/models'] };
    // With an untyped key, keep the native directory first for image defaults.
    // A group/protocol rejection can be resolved with the other read-only catalog.
    const paths: CatalogPath[] = isLikelyTextModel(model)
      ? ['/v1/models', '/v1beta/models'] : ['/v1beta/models', '/v1/models'];
    return { paths, alternatives: true };
  }
  const native = caps.includes('IMAGE') || caps.some(isNativeBigmodelImageCapability);
  const openAi = caps.some(c => c === 'LLM' || c === 'VISION' || c === 'IMAGE_GPT' || c === 'IMAGE_GPT_1K' || c === 'IMAGE_GROK');
  if (native && openAi) return { paths: ['/v1/models', '/v1beta/models'] };
  return { paths: [native ? '/v1beta/models' : '/v1/models'] };
}

export async function readModelCatalogs<T>(channel: Channel, read: (path: CatalogPath) => Promise<T>) {
  const plan = modelCatalogPlan(channel);
  const catalogs: { path: CatalogPath; value: T }[] = [];
  const errors: { path: CatalogPath; cause: unknown }[] = [];
  for (const path of plan.paths) {
    try {
      catalogs.push({ path, value: await read(path) });
      if (plan.alternatives) return { catalogs, errors: [] };
    } catch (cause) {
      errors.push({ path, cause });
      const status = Number((cause as { status?: number } | null)?.status);
      if (plan.alternatives && ![400, 404, 405].includes(status)) break;
    }
  }
  return { catalogs, errors };
}
