import { billingAccount, selectedMember } from '../enterprise/billing.js';
import { buildFailureDiagnostic, type FailureDiagnostic } from './failure-diagnostic.js';
import { Prisma, type AiCapability, type AiProviderChannel, type PrismaClient } from '@prisma/client';
import { Agent } from 'undici';
import { appendTaskEventsInTransaction, executionLease, type ModelStreamEvent, type PendingTaskEvent, type TaskExecutionIdentity } from './task-events.js';
import { env } from '../../config/env.js';
import { decryptProviderSecrets } from '../../lib/provider-secrets.js';
import { assertPublicProviderUrl, providerEndpoint } from '../providers/url.js';
import { MIN_AI_IMAGE_TAGS, normalizeImageTagAnalysis } from './tag-analysis.js';
import { extractChatTokenUsage } from './chat-pricing.js';
import { resolveChatRouteCapacities } from './model-capacity.js';
import { prepareChatContext, rejectedDialoguePlan, rejectedOutputAllowance, type ChatCapacity } from './chat-context.js';
import { chatModelSettings, reasoningEfforts, resolveChatProtocol, type ChatProtocol, type ReasoningEffort } from './reasoning-effort.js';
import { buildResponsesBody, ResponsesProjection } from './responses-adapter.js';
import { creditDecimal } from '../wallets/credit-amount.js';
import { createAgentChatReferenceImageResolver, ReferenceUploadError } from './reference-upload-service.js';
import { ensureAiCatalogSeeded } from './catalog-seed.js';
import {
  assertCanonicalModelIdentity,
  catalogDelegateAvailable,
  legacyUpstreamModelForCanonical,
  ModelCatalogError,
  resolveAutomaticChatModel,
  resolveCatalogModel,
  type ResolvedCatalogModel,
} from './model-catalog.js';
import {
  calculateSnapshotCharge,
  capturePricingSnapshot,
  estimateSnapshotCredits,
  resolveMembershipContextCredits,
  toInputJson,
  type ChargeBreakdown,
  type PricingSnapshot,
} from './pricing-center.js';
import {
  isFixedCanvasLlmUsageContext,
  resolveAgentUsageContext,
} from './usage-context.js';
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
  getUsageFixedCredits,
  resolveUsageModelBinding,
  type AiUsageModelKey,
} from './usage-model-binding.js';

const REQUEST_CREDITS = BigInt(env.AGENT_REQUEST_CREDITS);
const agentUpstreamDispatcher = new Agent({
  connectTimeout: env.AI_UPSTREAM_CONNECT_TIMEOUT_MS,
  // Application timers below provide the user-facing timeout classification.
  // Keep Undici slightly behind them so an ambiguous accepted request is never
  // misclassified as a retry-safe transport failure.
  headersTimeout: env.AI_UPSTREAM_FIRST_RESPONSE_TIMEOUT_MS + 5_000,
  bodyTimeout: env.AI_UPSTREAM_IDLE_TIMEOUT_MS + 5_000,
});

export const getAgentRequestCredits = () => REQUEST_CREDITS;

export class CloudAiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CloudAiError';
  }
}

// Only a verified pre-generation rejection can be recovered in-place.
// An exhausted completion is never eligible for another paid attempt.
class AgentBudgetError extends CloudAiError {
  constructor(kind: 'input' | 'output', readonly rejection?: { allowance?: number | undefined }) {
    super(kind === 'input' ? 'agent_input_limit' : 'agent_output_limit',
      kind === 'input'
        ? '本次输入超过模型可用的上下文长度。请压缩上下文或减少附件后再试。本次模型请求未扣除积分。'
        : '模型用完输出额度，未生成可用答复。可降低推理强度或分步生成。本次模型请求未扣除积分。',
      422);
  }
}

function isInputLimitRejection(detail: string) {
  return /\b(?:context_length_exceeded|prompt_too_long|input_too_long|input_tokens_exceeded|input_token_limit_exceeded)\b/i.test(detail)
    || /\b(?:prompt|input)(?:\s+(?:length|tokens?))? (?:is )?(?:too long|exceeds? (?:the )?(?:model(?:'s)? )?(?:maximum|max|context|token))\b/i.test(detail)
    || /\b(?:maximum context length|context (?:window|length) (?:limit )?exceeded|too many input tokens)\b/i.test(detail)
    || /(?:输入|上下文)\s*(?:内容|长度|tokens?\s*(?:数|数量)?)?\s*(?:过长|超出上限|超过(?:模型|最大|限制))/i.test(detail);
}

// Only our atomic extra debit can pause a completed task. An upstream 402
// (or a provider's insufficient_quota error) is not a user-wallet decision.
export class SettlementCreditsRequired extends CloudAiError {
  constructor(readonly requiredCredits: string, enterprise = false) {
    super('insufficient_credits', enterprise
      ? '企业额度不足，请联系企业主补充分配。额度补足后将自动结算原请求，请勿重复提交。'
      : '积分不足，当前对话已停止。充值后将自动结算原请求，请勿重复提交。', 402);
  }
}

async function listProviders(prisma: PrismaClient, capability: 'LLM' | 'VISION' = 'LLM') {
  return prisma.aiProviderChannel.findMany({
    where: { status: 'ACTIVE', capabilities: { has: capability } },
    orderBy: [{ priority: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }],
  });
}

export function providerSupportsInspirationAnalysis(
  provider: Pick<AiProviderChannel, 'capabilities'>,
) {
  return provider.capabilities.includes('VISION');
}

export async function listInspirationProviders(prisma: PrismaClient) {
  return (await listProviders(prisma, 'VISION'))
    .filter(providerSupportsInspirationAnalysis);
}

async function selectProvider(prisma: PrismaClient) {
  const provider = (await listProviders(prisma))[0];
  if (!provider) {
    throw new CloudAiError('provider_unavailable', '当前没有可用的 Agent 渠道', 503);
  }
  await assertPublicProviderUrl(provider.baseUrl);
  return provider;
}

function upstreamHeaders(apiKey: string, customHeaders: Record<string, string>) {
  const headers = new Headers({
    accept: 'text/event-stream, application/json',
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    'user-agent': 'Inspiration-Wallet-Server/1',
  });
  for (const [name, value] of Object.entries(customHeaders)) headers.set(name, value);
  return headers;
}

function providerFailureMessage(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = providerFailureMessage(item);
      if (found) return found;
    }
    return '';
  }
  const record = value as Record<string, unknown>;
  for (const key of ['error', 'err', 'fail_reason', 'failure_reason']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (candidate && typeof candidate === 'object') {
      const details = candidate as Record<string, unknown>;
      if (typeof details.message === 'string' && details.message.trim()) return details.message.trim();
      const nested = providerFailureMessage(candidate);
      if (nested) return nested;
    }
  }
  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
  if (/^(failed|failure|error|cancelled|canceled)$/.test(status)) {
    return typeof record.message === 'string' && record.message.trim() ? record.message.trim() : status;
  }
  for (const key of ['data', 'result', 'task', 'response']) {
    const found = providerFailureMessage(record[key]);
    if (found) return found;
  }
  return '';
}

async function discoverModel(
  provider: { baseUrl: string; defaultModel: string | null },
  apiKey: string,
  customHeaders: Record<string, string>,
  preferredModel?: string,
  preferProviderDefault = false,
) {
  const configuredModel = resolveConfiguredAgentModel(
    provider,
    preferredModel,
    preferProviderDefault,
  );
  if (configuredModel && isLikelyAgentTextModel(configuredModel)) return configuredModel;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(providerEndpoint(provider.baseUrl, '/v1/models'), {
      headers: upstreamHeaders(apiKey, customHeaders),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value: unknown = await response.json();
    const data: unknown = value && typeof value === 'object' && 'data' in value
      ? (value as { data?: unknown }).data
      : null;
    const model: unknown = Array.isArray(data)
      ? (data as unknown[]).find((item: unknown) => (
          item !== null
          && typeof item === 'object'
          && 'id' in item
          && typeof (item as { id?: unknown }).id === 'string'
          && isLikelyAgentTextModel((item as { id: string }).id)
        ))
      : null;
    const modelId = model
      && typeof model === 'object'
      && 'id' in model
      && typeof (model as { id?: unknown }).id === 'string'
      ? (model as { id: string }).id
      : '';
    if (!modelId) {
      throw new CloudAiError(
        'provider_model_missing',
        '渠道没有配置可用于 Agent 的文本模型，也未能自动读取模型',
        503,
      );
    }
    return modelId;
  } finally {
    clearTimeout(timeout);
  }
}

const DEFAULT_AGENT_MODEL_SENTINELS = new Set([
  'unmind-agent',
  'auto',
  'default',
  'recommended',
]);

export function isDefaultAgentModelSentinel(value?: string | null) {
  const normalized = value?.trim().toLowerCase() ?? '';
  return !normalized || DEFAULT_AGENT_MODEL_SENTINELS.has(normalized);
}

export function resolveConfiguredAgentModel(
  provider: { defaultModel: string | null },
  requestedModel?: string | null,
  preferProviderDefault = false,
) {
  const requested = isDefaultAgentModelSentinel(requestedModel)
    ? ''
    : requestedModel?.trim() ?? '';
  const configured = provider.defaultModel?.trim() ?? '';
  // An explicit client selection is authoritative on every channel. Provider
  // defaults are only used for automatic requests.
  if (preferProviderDefault && !requested) return configured || null;
  return requested || configured || null;
}

export function usageModelBindingKeyForAgentContext(
  usageContext: string | undefined,
): AiUsageModelKey | null {
  if (usageContext === 'web_search') return 'WEB_SEARCH';
  return usageContext === 'canvas_text_agent'
    || usageContext === 'prompt_optimization'
    || usageContext === 'workflow'
    ? 'CANVAS_TEXT'
    : null;
}

const NON_AGENT_TEXT_MODEL_PATTERN = /(?:^|[-_/.\s])(?:embeddings?|embed|rerank|re-rank|image|images|imagen|img2|flux|sdxl|stable[-_.\s]?diffusion|dall[-_.\s]?e|recraft|ideogram|midjourney|seedream|nano[-_.\s]?banana|hidream|kolors|jimeng|video|sora|veo|kling|seedance|tts|speech|whisper|transcrib(?:e|er)|transcription|moderation)(?:$|[-_/.\s\d])/i;

export function isLikelyAgentTextModel(model: string) {
  const normalized = model.trim();
  if (!normalized) return false;
  if (/^xais\s+(?:nano|img)/i.test(normalized)) return false;
  return !NON_AGENT_TEXT_MODEL_PATTERN.test(normalized);
}

export function buildAgentModelCandidates(
  provider: { defaultModel: string | null },
  requestedModel: string | null | undefined,
  discoveredModels: string[],
) {
  const requested = isDefaultAgentModelSentinel(requestedModel) ? '' : requestedModel?.trim() ?? '';
  if (requested) return [requested];

  const configured = provider.defaultModel?.trim() ?? '';
  // The channel default is an operator decision. Automatic requests must not
  // replace it with an unrelated model merely because /v1/models exposes a
  // numerically newer model (for example GPT on a Grok-configured channel).
  if (configured && isLikelyAgentTextModel(configured)) return [configured];
  const discovered = Array.from(new Set(discoveredModels.filter(isLikelyAgentTextModel)));
  const numericParts = (model: string) => (
    (model.match(/\d+(?:\.\d+)*/)?.[0] || '')
      .split('.')
      .filter(Boolean)
      .map(part => Number(part))
  );
  const sorted = discovered
    .map((model, index) => ({ model, index, numericParts: numericParts(model) }))
    .sort((left, right) => {
      const length = Math.max(left.numericParts.length, right.numericParts.length);
      for (let index = 0; index < length; index += 1) {
        const difference = (right.numericParts[index] || 0) - (left.numericParts[index] || 0);
        if (difference !== 0) return difference;
      }
      return left.index - right.index;
    })
    .map(item => item.model);
  return sorted;
}

export function buildSingleProviderAgentRetryModels(
  provider: { defaultModel: string | null },
  requestedModel: string | null | undefined,
  discoveredModels: string[],
  failedModel: string,
  retryFailedModel: boolean,
) {
  const alternatives = buildAgentModelCandidates(
    provider,
    requestedModel,
    discoveredModels,
  ).filter(model => model !== failedModel);
  return Array.from(new Set([
    ...(retryFailedModel && failedModel ? [failedModel] : []),
    ...alternatives,
  ]));
}

const AGENT_PROTOCOL_FALLBACK_STATUSES = new Set([400, 401, 403, 404, 405, 422, 429]);

export function isAgentProtocolFallbackStatus(status: number) {
  return AGENT_PROTOCOL_FALLBACK_STATUSES.has(status);
}

const AGENT_AMBIGUOUS_UPSTREAM_STATUSES = new Set([504, 524]);

export function isAgentAmbiguousUpstreamStatus(status: number) {
  return AGENT_AMBIGUOUS_UPSTREAM_STATUSES.has(status);
}

export function isAgentProviderFallbackStatus(status: number) {
  return !isAgentAmbiguousUpstreamStatus(status)
    && (status >= 500 || [402, 408, 425].includes(status) || isAgentProtocolFallbackStatus(status));
}

const AGENT_PROVIDER_RETRY_STATUSES = new Set([429, 502, 503, 520, 521, 522, 523]);
const AGENT_MAX_MODEL_ATTEMPTS = 6; // Original request plus five retries, shared by every route.
const AGENT_MAX_RETRY_AFTER_MS = 30_000;

export function isAgentProviderRetryStatus(status: number) {
  return AGENT_PROVIDER_RETRY_STATUSES.has(status);
}

export function sanitizeAgentUpstreamDetail(value: string, redactInlineImages = false) {
  if (redactInlineImages) {
    value = value.replace(/data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]+/gi, '[IMAGE DATA REDACTED]');
  }
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/((?:api[_ -]?key|token|authorization|secret)\s*[:=]\s*)[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api[_-]?key|token|access_token|key)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

function scalarString(value: unknown) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

// The initial Chat 400/422 can be a compatibility negotiation. Inspect only a
// bounded error body and keep the HTTP status even if that stream is broken.
async function readAgentErrorBody(response: Response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let expired = false;
  const timeout = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => undefined);
  }, Math.min(10_000, env.AI_UPSTREAM_IDLE_TIMEOUT_MS));
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return expired ? '' : Buffer.concat(chunks).toString('utf8');
      size += value.byteLength;
      if (size > 64 * 1024) {
        void reader.cancel().catch(() => undefined);
        return '';
      }
      chunks.push(value);
    }
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

// Some gateways wrap parameter refusals in 502. In the absence of a structured
// parameter, require a refusal directly tied to the field. Merely echoing the
// setting alongside an unrelated failure must not disable normal retries.
function rejectsReasoningEffort(status: number, param: string, code: string, message: string, effort: ReasoningEffort) {
  if (status !== 400 && status !== 422 && status !== 502) return false;
  if (param && !/^reasoning[._]effort$/i.test(param)) return false;
  if (/^(unsupported|invalid)_reasoning_effort$/i.test(code)) return true;
  if (param) {
    return status !== 502 || /^(?:invalid|unsupported|unknown|unrecognized)_(?:value|parameter|argument|request_error)$/i.test(code)
      || /unsupported|not supported|does not support|invalid value|unknown parameter|unrecognized|不支持|无效/i.test(message);
  }
  const detail = message.replace(/['"‘’“”\x60]/gu, '').replace(/\s+/g, ' ');
  // A gateway can omit param and name only the invalid value. Require a
  // corroborating effort list; a model name or a value in the list is not a rejection.
  if (status !== 502 && /^(?:invalid_request_error|invalid_value|unsupported_value)$/i.test(code)) {
    const rejected = /\b(?:unsupported|invalid) value\s*:\s*([a-z]+)\b/i.exec(detail)?.[1];
    const list = /\bsupported values(?: are)?\s*:\s*([^.;]+)/i.exec(detail)?.[1];
    if (rejected?.toLowerCase() === effort && list) {
      const allowed = new Set(list.toLowerCase().match(/[a-z0-9_-]+/g));
      allowed.delete('and');
      allowed.delete('or');
      if (!allowed.has(effort) && allowed.size >= 2
        && reasoningEfforts.filter(level => allowed.has(level)).length === allowed.size) return true;
    }
  }
  return /(?:\b(?:invalid|unsupported|unrecognized|unknown)(?: (?:parameter|argument|value|field))?(?: for)?|\bdoes not support|不支持|无效的?)\s*[:：]?\s*reasoning[._ ]effort\b/i.test(detail)
    || /\breasoning[._ ]effort\b\s*(?:is\s+)?(?:unsupported|not supported|invalid|不支持|无效)/i.test(detail);
}

async function agentHttpError(response: Response, redactInlineImages: boolean, effort: ReasoningEffort | undefined) {
  const { status } = response;
  const text = await readAgentErrorBody(response);
  let message = '';
  let code = '';
  let param = '';
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const error = record.error && typeof record.error === 'object'
        ? record.error as Record<string, unknown>
        : null;
      message = scalarString(error?.message) || scalarString(record.message)
        || (typeof record.error === 'string' ? record.error.trim() : '');
      code = scalarString(error?.code) || scalarString(error?.type) || scalarString(record.code);
      param = scalarString(error?.param) || scalarString(record.param);
    }
  } catch {
    message = text;
  }
  if ([400, 413, 422].includes(status) && !isContentRejection(code + ' ' + message)) {
    const allowance = rejectedOutputAllowance(message);
    if (allowance !== undefined || isInputLimitRejection(code + ' ' + message)) {
      throw new AgentBudgetError('input', { allowance });
    }
  }
  const effortRejected = effort !== undefined && rejectsReasoningEffort(status, param, code, message, effort);
  const safeMessage = sanitizeAgentUpstreamDetail(message, redactInlineImages);
  const safeCode = code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100);
  const detail = effortRejected ? 'HTTP ' + status + '[REASONING_EFFORT_REJECTED]：模型服务拒绝了所选的推理强度。' : [
    `HTTP ${status}`,
    safeCode ? `[${safeCode}]` : '',
    safeMessage ? `：${safeMessage}` : '',
  ].filter(Boolean).join('');
  const legacyTokenField = (param === 'max_completion_tokens' || /\bmax_completion_tokens\b/.test(message))
    && /unsupported|not supported|unknown|unrecognized|unexpected|not permitted/i.test(code + ' ' + message);
  return new AgentUpstreamHttpError(status, detail, agentRetryAfterMs(response.headers.get('retry-after')), effortRejected, legacyTokenField);
}

type AgentToolCallAccumulator = {
  id: string;
  type: string;
  name: string;
  arguments: string;
  argumentsSnapshot?: boolean;
};

type AgentChoiceAccumulator = {
  index: number;
  role: string;
  content: string;
  reasoningContent: string;
  refusal: string;
  toolCalls: Map<number, AgentToolCallAccumulator>;
  slotsByCallId: Map<string, number>;
  wireAliases: Map<number, number>;
  finishReason: unknown;
  logprobs?: unknown;
};

export type AgentExecutionProgress = {
  stage: string;
  progress: number;
  provider?: string;
  model?: string;
  attempt?: number;
  durationMs?: number;
  firstChunkMs?: number;
  upstreamStatus?: number;
  chatProtocol?: ChatProtocol;
  reasoningEffort?: ReasoningEffort | undefined;
  effortRejected?: boolean;
};

export type AgentExecutionOptions = {
  signal?: AbortSignal;
  searchRanking?: { validateResult: (result: unknown) => void };
  onProgress?: (progress: AgentExecutionProgress) => void | Promise<void>;
  onModelEvents?: (events: ModelStreamEvent[]) => Promise<void>;
  beforeFinalize?: () => Promise<void>;
  pendingCheckpointEvents?: () => Promise<PendingTaskEvent[]>;
  task?: TaskExecutionIdentity;
};

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function streamedText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => {
    if (typeof part === 'string') return part;
    const record = objectValue(part);
    return typeof record?.text === 'string' ? record.text : '';
  }).join('');
}

function appendStableFragment(current: string, fragment: unknown) {
  if (typeof fragment !== 'string' || !fragment) return current;
  if (!current) return fragment;
  return current === fragment ? current : `${current}${fragment}`;
}

function mergeStreamedToolCalls(
  accumulator: AgentChoiceAccumulator,
  value: unknown,
) {
  if (!Array.isArray(value)) return;
  for (const [fallbackIndex, item] of value.entries()) {
    const call = objectValue(item);
    if (!call) continue;
    const wireIndex = typeof call.index === 'number' ? call.index : fallbackIndex;
    const id = typeof call.id === 'string' ? call.id : '';
    const knownSlot = id ? accumulator.slotsByCallId.get(id) : undefined;
    // Some streams omit the continuation index or increment it per fragment.
    // An already established ID identifies the original call even in interleaved events.
    const index = knownSlot ?? (!id ? accumulator.wireAliases.get(wireIndex) : undefined) ?? wireIndex;
    if (typeof call.index === 'number' && knownSlot !== undefined && index !== wireIndex
      && !accumulator.toolCalls.has(wireIndex)) {
      accumulator.wireAliases.set(wireIndex, index);
    } else if (index === wireIndex) {
      accumulator.wireAliases.delete(wireIndex);
    }
    const existing: AgentToolCallAccumulator = accumulator.toolCalls.get(index) ?? {
      id: '',
      type: 'function',
      name: '',
      arguments: '',
    };
    const fn = objectValue(call.function);
    const mergedId = appendStableFragment(existing.id, id);
    if (mergedId !== existing.id) {
      if (existing.id) accumulator.slotsByCallId.delete(existing.id);
      existing.id = mergedId;
      accumulator.slotsByCallId.set(mergedId, index);
    }
    existing.type = typeof call.type === 'string' && call.type ? call.type : existing.type;
    existing.name = appendStableFragment(existing.name, fn?.name);
    const args = fn?.arguments;
    if (typeof args === 'string') {
      // A parsed object is a complete snapshot, not the start of a text stream.
      // Accept an empty continuation or identical snapshot echo, never append it.
      if (existing.argumentsSnapshot) {
        if (args && args !== existing.arguments) {
          throw new AgentUpstreamUnconfirmedError('Upstream mixed structured tool arguments with text fragments');
        }
      } else {
        existing.arguments += args;
      }
    } else if (objectValue(args)) {
      // Some compatible gateways send an object instead of the JSON string.
      // Preserve it, provided it does not rewrite a prefix already projected.
      const snapshot = JSON.stringify(args);
      if (!snapshot.startsWith(existing.arguments)) {
        throw new AgentUpstreamUnconfirmedError('Upstream changed structured tool arguments after a streamed prefix');
      }
      existing.arguments = snapshot;
      existing.argumentsSnapshot = true;
    }
    accumulator.toolCalls.set(index, existing);
  }
}

function mergeStreamedChoice(
  choices: Map<number, AgentChoiceAccumulator>,
  value: unknown,
  fallbackIndex: number,
) {
  const choice = objectValue(value);
  if (!choice) return;
  const index = typeof choice.index === 'number' ? choice.index : fallbackIndex;
  const accumulator: AgentChoiceAccumulator = choices.get(index) ?? {
    index,
    role: 'assistant',
    content: '',
    reasoningContent: '',
    refusal: '',
    toolCalls: new Map<number, AgentToolCallAccumulator>(),
    slotsByCallId: new Map<string, number>(),
    wireAliases: new Map<number, number>(),
    finishReason: null,
  };
  const delta = objectValue(choice.delta) ?? objectValue(choice.message);
  if (typeof delta?.role === 'string' && delta.role) accumulator.role = delta.role;
  accumulator.content += streamedText(delta?.content);
  accumulator.reasoningContent += streamedText(delta?.reasoning_content);
  accumulator.refusal += streamedText(delta?.refusal);
  mergeStreamedToolCalls(accumulator, delta?.tool_calls);
  if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
    accumulator.finishReason = choice.finish_reason;
  }
  if (choice.logprobs !== undefined) accumulator.logprobs = choice.logprobs;
  choices.set(index, accumulator);
}

function buildAgentCompletionResult(
  metadata: Record<string, unknown>,
  choices: Map<number, AgentChoiceAccumulator>,
  lastPayload: unknown,
) {
  if (choices.size === 0) {
    if (lastPayload !== undefined) return lastPayload;
    throw new CloudAiError('provider_invalid_response', 'Agent channel stream did not contain a result', 502);
  }
  return {
    ...metadata,
    object: 'chat.completion',
    choices: Array.from(choices.values())
      .sort((left, right) => left.index - right.index)
      .map(choice => ({
        index: choice.index,
        message: {
          role: choice.role,
          content: choice.content,
          ...(choice.reasoningContent ? { reasoning_content: choice.reasoningContent } : {}),
          ...(choice.refusal ? { refusal: choice.refusal } : {}),
          ...(choice.toolCalls.size > 0 ? {
            tool_calls: Array.from(choice.toolCalls.entries())
              .sort(([left], [right]) => left - right)
              .map(([, call]) => ({
                id: call.id,
                type: call.type,
                function: { name: call.name, arguments: call.arguments },
              })),
          } : {}),
        },
        finish_reason: choice.finishReason,
        ...(choice.logprobs !== undefined ? { logprobs: choice.logprobs } : {}),
      })),
  };
}

export class AgentCompletionSseParser {
  private readonly responses?: ResponsesProjection;
  constructor(protocol: ChatProtocol = 'chat_completions', private readonly summaryOnly = false) {
    if (protocol === 'responses') this.responses = new ResponsesProjection();
  }

  private buffer = '';
  private readonly metadata: Record<string, unknown> = {};
  private readonly choices = new Map<number, AgentChoiceAccumulator>();
  private lastPayload: unknown;
  private sawEvent = false;
  private done = false;
  private events: ModelStreamEvent[] = [];
  private readonly blocks = new Map<string, { index: number; length: number; id: string; name: string; closed: boolean }>();
  private nextBlockIndex = 0;
  private readonly finishedChoices = new Set<number>();

  drainEvents(): ModelStreamEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }

  private projectChoice(choice: AgentChoiceAccumulator) {
    const emit = (key: string, kind: string, text: string, id = '', name = '') => {
      let block = this.blocks.get(key);
      if (!block) {
        block = { index: this.nextBlockIndex++, length: 0, id: '', name: '', closed: false };
        this.blocks.set(key, block);
        this.events.push({ type: 'block.start', payload: { blockIndex: block.index, kind, choiceIndex: choice.index } });
      }
      if (block.closed) {
        if (text.length === block.length && id === block.id && name === block.name) return;
        throw new AgentUpstreamUnconfirmedError('Upstream changed a finished content block');
      }
      const delta = text.slice(block.length);
      if (kind === 'tool_call') {
        if (delta || id !== block.id || name !== block.name) this.events.push({
          type: 'tool_call.delta', payload: { blockIndex: block.index, argumentsDelta: delta,
            ...(id !== block.id ? { id } : {}), ...(name !== block.name ? { name } : {}) },
        });
      } else if (delta) this.events.push({ type: 'text.delta', payload: { blockIndex: block.index, text: delta } });
      block.length = text.length;
      block.id = id;
      block.name = name;
    };
    for (const [kind, text] of [['text', choice.content], ['reasoning', choice.reasoningContent], ['refusal', choice.refusal]]) {
      if (text) emit(`${choice.index}:${kind}`, kind!, text);
    }
    for (const [slot, call] of choice.toolCalls) emit(`${choice.index}:tool:${slot}`, 'tool_call', call.arguments, call.id, call.name);
    if (choice.finishReason !== null && choice.finishReason !== undefined && !this.finishedChoices.has(choice.index)) {
      for (const [key, block] of this.blocks) if (key.startsWith(`${choice.index}:`) && !block.closed) {
        block.closed = true;
        this.events.push({ type: 'block.end', payload: { blockIndex: block.index } });
      }
      this.events.push({ type: 'model.finish', payload: { choiceIndex: choice.index, finishReason: toInputJson(choice.finishReason) } });
      this.finishedChoices.add(choice.index);
    }
  }

  push(chunk: string) {
    if (this.done || !chunk) return;
    this.buffer += chunk;
    let boundary = this.buffer.search(/\r?\n\r?\n/);
    while (boundary >= 0 && !this.done) {
      const event = this.buffer.slice(0, boundary);
      const separator = this.buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
      this.buffer = this.buffer.slice(boundary + separator.length);
      this.consumeEvent(event);
      boundary = this.buffer.search(/\r?\n\r?\n/);
    }
    if (!this.done && /^\s*data\s*:\s*\[DONE\]\s*$/i.test(this.buffer)) {
      this.consumeEvent(this.buffer);
      this.buffer = '';
    }
  }

  isDone() {
    return this.done;
  }

  finish() {
    if (!this.done && this.buffer.trim()) this.consumeEvent(this.buffer);
    this.buffer = '';
    if (this.responses && !this.responses.done) {
      throw new AgentUpstreamUnconfirmedError('Responses stream ended before final confirmation');
    }
    if (!this.sawEvent) {
      throw new CloudAiError('provider_invalid_response', 'Agent channel stream did not contain an event', 502);
    }
    const hasFinishReason = Array.from(this.choices.values())
      .some(choice => choice.finishReason !== null && choice.finishReason !== undefined);
    if (this.summaryOnly && (!hasFinishReason || this.choices.size !== 1)) {
      throw new AgentUpstreamUnconfirmedError('Missing summary completion confirmation');
    }
    if (!this.done && this.choices.size > 0 && !hasFinishReason) {
      throw new AgentUpstreamUnconfirmedError('Agent channel stream ended unexpectedly');
    }
    for (const choice of this.choices.values()) if (!this.finishedChoices.has(choice.index)) {
      choice.finishReason ??= 'stop';
      this.projectChoice(choice);
    }
    return buildAgentCompletionResult(this.metadata, this.choices, this.lastPayload);
  }

  private consumeEvent(event: string) {
    const data = event
      .split(/\r?\n/)
      .filter(line => !line.startsWith(':'))
      .filter(line => /^data(?::|$)/.test(line))
      .map(line => line.startsWith('data:') ? line.slice(5).trimStart() : '')
      .join('\n')
      .trim();
    if (!data) return;
    this.sawEvent = true;
    if (data === '[DONE]') {
      this.done = true;
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      throw new CloudAiError('provider_invalid_response', 'Agent channel returned an invalid stream event', 502);
    }
    checkAgentBudget(value, this.blocks.size > 0);
    if (this.responses) {
      value = this.responses.accept(value);
      if (!value) return;
      this.done = this.responses.done;
    }
    this.lastPayload = value;
    const record = objectValue(value);
    if (!record) return;
    if (providerFailureMessage(value)) {
      throw reportedAgentFailure(value, this.blocks.size > 0);
    }
    for (const key of ['id', 'created', 'model', 'system_fingerprint', 'service_tier']) {
      if (record[key] !== undefined && record[key] !== null) this.metadata[key] = record[key];
    }
    if (record.usage !== undefined && record.usage !== null) {
      this.metadata.usage = record.usage;
      this.events.push({ type: 'usage', payload: { usage: toInputJson(record.usage) } });
    }
    if (Array.isArray(record.choices)) {
      record.choices.forEach((choice, index) => {
        if (this.summaryOnly) {
          const raw = objectValue(choice);
          const delta = objectValue(raw?.delta) ?? objectValue(raw?.message);
          if (delta?.function_call || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length)) {
            throw new AgentUpstreamUnconfirmedError('Unexpected tool in summary');
          }
        }
        mergeStreamedChoice(this.choices, choice, index);
        const choiceIndex = typeof objectValue(choice)?.index === 'number' ? objectValue(choice)!.index as number : index;
        const merged = this.choices.get(choiceIndex);
        if (merged) this.projectChoice(merged);
      });
    }
  }
}

export function looksLikeAgentSsePayload(value: string) {
  const firstLine = value
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .find(line => line.trim().length > 0);
  return !!firstLine && /^\s*(?::|(?:data|event|id|retry)\s*:)/i.test(firstLine);
}

export class AgentCompletionResponseAccumulator {
  private parser: AgentCompletionSseParser | null;
  private buffered = '';
  private jsonEvents: ModelStreamEvent[] = [];

  constructor(contentType = '', private readonly protocol: ChatProtocol = 'chat_completions',
    private readonly summaryOnly = false) {
    this.parser = contentType.toLowerCase().includes('text/event-stream')
      ? new AgentCompletionSseParser(protocol, summaryOnly)
      : null;
  }

  push(chunk: string) {
    if (!chunk || this.parser?.isDone()) return;
    if (this.parser) {
      this.parser.push(chunk);
      return;
    }
    this.buffered += chunk;
    if (!looksLikeAgentSsePayload(this.buffered)) return;
    this.parser = new AgentCompletionSseParser(this.protocol, this.summaryOnly);
    this.parser.push(this.buffered);
    this.buffered = '';
  }

  isDone() {
    return this.parser?.isDone() ?? false;
  }

  drainEvents() { return this.parser?.drainEvents() ?? this.jsonEvents.splice(0); }

  finish() {
    if (this.parser) return this.parser.finish();
    const result = parseAgentCompletionResponseText(this.buffered);
    checkAgentBudget(result, false);
    if (providerFailureMessage(result)) {
      throw reportedAgentFailure(result);
    }
    // Keep complete JSON replies on the same wire contract as streamed replies.
    // Both the projected deltas and final receipt must carry the same JSON text;
    // consumers may otherwise serialize an object with a different key order.
    const choices = objectValue(result)?.choices;
    if (Array.isArray(choices)) for (const value of choices) {
      const choice = objectValue(value);
      const message = objectValue(choice?.delta) ?? objectValue(choice?.message);
      if (!Array.isArray(message?.tool_calls)) continue;
      for (const call of message.tool_calls) {
        const fn = objectValue(objectValue(call)?.function);
        if (fn && objectValue(fn.arguments)) fn.arguments = JSON.stringify(fn.arguments);
      }
    }
    const projection = new AgentCompletionSseParser(this.protocol, this.summaryOnly);
    projection.push(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`);
    const normalized = projection.finish();
    this.jsonEvents.push(...projection.drainEvents());
    return this.protocol === 'responses' ? normalized : result;
  }
}

export function parseAgentCompletionResponseText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new CloudAiError('provider_invalid_response', 'Agent channel returned an empty response', 502);
  }
  if (!/^\s*(?:data(?::|$)|:)/m.test(text)) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      throw new CloudAiError('provider_invalid_response', 'Agent channel returned invalid JSON', 502);
    }
  }
  const parser = new AgentCompletionSseParser();
  parser.push(text);
  return parser.finish();
}

function analysisResponseContentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      const partRecord = objectValue(part);
      if (!partRecord) return '';
      if (typeof partRecord.text === 'string') return partRecord.text;
      if (partRecord.json && typeof partRecord.json === 'object') {
        return JSON.stringify(partRecord.json);
      }
      return '';
    }).join('');
  }
  return value && typeof value === 'object' ? JSON.stringify(value) : '';
}

function jsonObjectTextCandidates(text: string) {
  const normalized = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  if (!normalized) return [];
  const objects: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (character === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(normalized.slice(start, index + 1));
        start = -1;
      }
    }
  }
  return Array.from(new Set([normalized, ...objects.reverse()]));
}

export function parseImageAnalysisResponsePayloads(value: unknown) {
  const root = objectValue(value);
  const choice = Array.isArray(root?.choices) ? objectValue(root.choices[0]) : null;
  const message = objectValue(choice?.message);
  const response = objectValue(root?.response);
  const texts = [
    analysisResponseContentText(message?.content),
    analysisResponseContentText(message?.reasoning_content),
    analysisResponseContentText(choice?.text),
    analysisResponseContentText(root?.output_text),
    analysisResponseContentText(response?.output_text),
    root && ('tags' in root || 'cmf' in root || 'form' in root) ? JSON.stringify(root) : '',
  ].filter(Boolean);
  const payloads: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const candidate of jsonObjectTextCandidates(text)) {
      try {
        const parsed = JSON.parse(candidate) as unknown;
        const parsedRecord = objectValue(parsed);
        if (!parsedRecord) continue;
        const key = JSON.stringify(parsedRecord);
        if (seen.has(key)) continue;
        seen.add(key);
        payloads.push(parsedRecord);
      } catch {
        // A compatible JSON object may still appear later in the same text.
      }
    }
  }
  return payloads;
}

class AgentUpstreamHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string,
    public readonly retryAfterMs?: number,
    public readonly effortRejected = false,
    public readonly legacyTokenField = false,
  ) {
    super(detail);
    this.name = 'AgentUpstreamHttpError';
  }
}

export type AgentUpstreamTimeoutPhase = 'first_response' | 'stream_idle';

export class AgentUpstreamTimeoutError extends Error {
  constructor(
    public readonly phase: AgentUpstreamTimeoutPhase,
    public readonly timeoutMs: number,
  ) {
    super(phase === 'first_response'
      ? `Upstream Agent did not return response headers within ${timeoutMs}ms`
      : `Upstream Agent stream was idle for ${timeoutMs}ms`);
    this.name = 'AgentUpstreamTimeoutError';
  }
}

class AgentUpstreamUnconfirmedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'AgentUpstreamUnconfirmedError';
  }
}

// Distinguish an absent reply from a stream that was already partially delivered.
class AgentNoReplyError extends AgentUpstreamUnconfirmedError {}

function isContentRejection(detail: string) {
  return /content[_ ](?:policy|filter)|moderation|safety[_ ]system|sensitive content|安全审核|敏感内容|违规内容|审核不通过/i.test(detail);
}

function hasUsableAgentReply(value: unknown) {
  const row = objectValue(value);
  if (streamedText(row?.output_text).trim() || streamedText(objectValue(row?.response)?.output_text).trim()) return true;
  return Array.isArray(row?.choices) && row.choices.some(candidate => {
    const choice = objectValue(candidate);
    const message = objectValue(choice?.message) ?? objectValue(choice?.delta);
    const tools = message?.tool_calls;
    return analysisResponseContentText(message?.content).trim() || streamedText(choice?.text).trim()
      || streamedText(message?.refusal).trim() || scalarString(objectValue(message?.function_call)?.name)
      || Array.isArray(tools) && tools.some(call => scalarString(objectValue(objectValue(call)?.function)?.name));
  });
}

function checkAgentOutputLimit(value: unknown) {
  const row = objectValue(value);
  const usage = objectValue(row?.usage);
  const reasoning = objectValue(usage?.output_tokens_details ?? usage?.completion_tokens_details)?.reasoning_tokens;
  // Normalize decimal strings exactly as the wallet does when charging a reply.
  const tokens = reasoning == null ? undefined : extractChatTokenUsage(value)?.outputTokens;
  const choices = Array.isArray(row?.choices) ? row.choices : [];
  const truncated = choices.some(raw => ['length', 'max_tokens', 'max_output_tokens'].includes(scalarString(objectValue(raw)?.finish_reason)));
  if (truncated) {
    // An incomplete tool call cannot be run, even if a name was streamed.
    const visible = choices.some(raw => {
      const choice = objectValue(raw);
      const msg = objectValue(choice?.message) ?? objectValue(choice?.delta);
      return analysisResponseContentText(msg?.content).trim() || streamedText(choice?.text).trim() || streamedText(msg?.refusal).trim();
    });
    if (!visible) throw new AgentBudgetError('output');
  }
  if (tokens && tokens.toString() === scalarString(reasoning) && !hasUsableAgentReply(value)) {
    throw new AgentBudgetError('output');
  }
}

function checkAgentBudget(value: unknown, partial: boolean) {
  const row = objectValue(value);
  const response = objectValue(row?.response) ?? row;
  const error = objectValue(row?.error) ?? objectValue(response?.error);
  const failure = providerFailureMessage(value);
  const filtered = Array.isArray(row?.choices) && row.choices.some(choice => objectValue(choice)?.finish_reason === 'content_filter');
  const detail = [error?.code, error?.type, row?.code, objectValue(response?.incomplete_details)?.reason,
    row?.type === 'error' ? row.message : '', failure].map(scalarString).join(' ');
  const inputRejection = () => {
    const output = response?.output;
    const generated = partial || hasUsableAgentReply(value) || extractChatTokenUsage(response)?.outputTokens
      || Array.isArray(output) && output.length > 0;
    return new AgentBudgetError('input', generated ? undefined : {});
  };
  if (filtered || isContentRejection(detail)) {
    throw new CloudAiError('provider_content_rejected', '上游服务拒绝处理此内容', 400);
  }
  // Responses can finish with reasoning items only, or with an incomplete
  // tool call that the normal projection must reject before tool dispatch.
  if (row?.type === 'response.incomplete' || row?.type === 'response.completed' || row?.object === 'response') {
    const output = response?.output;
    if (Array.isArray(output)) {
      const incomplete = row.type === 'response.incomplete' || response?.status === 'incomplete';
      const noReply = output.every(item => {
        const entry = objectValue(item);
        if (entry?.type === 'reasoning') return true;
        return entry?.type === 'message' && Array.isArray(entry.content)
          && entry.content.every(part => !scalarString(objectValue(part)?.text) && !scalarString(objectValue(part)?.refusal));
      });
      if (!partial && incomplete && noReply && isInputLimitRejection(detail)) throw inputRejection();
      // A zero-token empty envelope without an upper-limit reason is still
      // eligible for the existing no-output channel fallback.
      if (incomplete && !partial && output.length === 0 && objectValue(response?.usage)?.output_tokens === 0
        && !objectValue(response?.incomplete_details)?.reason) {
        throw new AgentNoReplyError('Agent channel ended without producing any output');
      }
      if (incomplete && output.some(item => objectValue(item)?.type === 'function_call')) {
        throw new AgentBudgetError('output');
      }
      if (noReply) {
        if (incomplete) throw new AgentBudgetError('output');
        checkAgentOutputLimit(response);
      }
    }
  }
  if (failure || error || row?.type === 'error' || row?.type === 'response.failed' || row?.type === 'response.cancelled') {
    if (!partial && isInputLimitRejection(detail)) throw inputRejection();
  }
}

function reportedAgentFailure(value: unknown, partial = false) {
  const row = objectValue(value);
  if (partial || Array.isArray(row?.choices) && row.choices.length || row?.output_text || Array.isArray(row?.output) && row.output.length) {
    return new AgentUpstreamUnconfirmedError('Agent completion reported a failure after upstream acceptance');
  }
  const code = objectValue(row?.error)?.code;
  const failure = providerFailureMessage(value);
  if (isContentRejection(`${typeof code === 'string' ? code : ''} ${failure}`)) {
    return new CloudAiError('provider_content_rejected', '上游服务拒绝处理此内容', 400);
  }
  return new AgentNoReplyError('Agent channel reported an error without a reply');
}

function isAgentMissingReply(error: unknown) {
  return error instanceof AgentNoReplyError
    || error instanceof AgentUpstreamTimeoutError
    || error instanceof AgentUpstreamHttpError && isAgentAmbiguousUpstreamStatus(error.status);
}

function isAgentUpstreamResultUnknown(error: unknown) {
  return error instanceof AgentUpstreamUnconfirmedError
    || error instanceof AgentUpstreamTimeoutError
    || error instanceof AgentUpstreamHttpError && isAgentAmbiguousUpstreamStatus(error.status);
}

const AGENT_BEFORE_CONNECT_ERRORS = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

function agentProviderFailureDetail(error: unknown) {
  if (error instanceof AgentUpstreamHttpError) {
    if (isAgentAmbiguousUpstreamStatus(error.status)) {
      return `上游返回 HTTP ${error.status} 超时；请求可能已经被处理，为避免重复扣费，服务端未自动重试或切换模型`;
    }
    return error.detail;
  }
  if (error instanceof AgentUpstreamTimeoutError) {
    const seconds = Math.ceil(error.timeoutMs / 1_000);
    return error.phase === 'first_response'
      ? `请求已发出，且可能已被上游受理，但 ${seconds} 秒内未返回首个响应；为避免重复扣费，服务端未自动重试`
      : `上游响应流连续 ${seconds} 秒没有新数据；为避免重复扣费，服务端未自动重试`;
  }
  if (error instanceof CloudAiError) return sanitizeAgentUpstreamDetail(error.message) || error.code;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '上游 Agent 请求超时';
    return sanitizeAgentUpstreamDetail(error.message) || error.name;
  }
  return typeof error === 'string'
    ? sanitizeAgentUpstreamDetail(error)
    : '未知通道错误';
}

export function canFallbackToNextAgentProvider(error: unknown) {
  if (isAgentUpstreamResultUnknown(error)) return false;
  if (error instanceof AgentUpstreamHttpError) {
    return isAgentProviderFallbackStatus(error.status);
  }
  if (error instanceof CloudAiError) {
    return [
      'provider_model_missing',
      'provider_request_failed',
      'provider_invalid_response',
    ].includes(error.code);
  }
  return error instanceof Error;
}

export function canRetrySingleAgentProvider(error: unknown) {
  if (isAgentUpstreamResultUnknown(error)) return false;
  if (error instanceof AgentUpstreamHttpError) {
    return !error.effortRejected && isAgentProviderRetryStatus(error.status)
      && (error.retryAfterMs === undefined || error.retryAfterMs <= AGENT_MAX_RETRY_AFTER_MS);
  }
  const record = objectValue(error);
  const code = objectValue(record?.cause)?.code ?? record?.code;
  return error instanceof Error && typeof code === 'string' && AGENT_BEFORE_CONNECT_ERRORS.has(code);
}

export function canTryAlternativeAgentModel(error: unknown) {
  if (isAgentUpstreamResultUnknown(error)) return false;
  if (error instanceof AgentUpstreamHttpError) {
    return error.status !== 401
      && error.status !== 403
      && isAgentProviderFallbackStatus(error.status);
  }
  if (error instanceof CloudAiError) {
    return [
      'provider_model_missing',
      'provider_request_failed',
      'provider_invalid_response',
    ].includes(error.code);
  }
  return error instanceof Error;
}

function agentRetryAfterMs(value: string | null): number | undefined {
  if (!value?.trim() || value.length > 256) return undefined;
  const normalized = value.trim();
  const delay = /^\d+(?:\.\d+)?$/.test(normalized)
    ? Number(normalized) * 1_000
    : Date.parse(normalized) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function waitForAgentProviderRetry(attempt: number, signal?: AbortSignal, retryAfterMs = 0) {
  const base = [1_000, 2_500, 5_500][Math.min(attempt, 2)] ?? 5_500;
  const delay = Math.max(base + Math.round(Math.random() * Math.max(250, base * 0.2)), retryAfterMs);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, delay);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Task cancelled'));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

async function emitAgentProgress(
  options: AgentExecutionOptions | undefined,
  progress: AgentExecutionProgress,
) {
  await options?.onProgress?.(progress);
}

function linkedAbortController(signal?: AbortSignal) {
  const controller = new AbortController();
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  return controller;
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
) {
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new AgentUpstreamTimeoutError(
        'stream_idle',
        env.AI_UPSTREAM_IDLE_TIMEOUT_MS,
      );
      controller.abort(error);
      reject(error);
    }, env.AI_UPSTREAM_IDLE_TIMEOUT_MS);
    reader.read().then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export const AGENT_STREAM_CLOSE_GRACE_MS = 2_000;

// Give successful SSE responses time to reach EOF. Cancelling immediately after
// [DONE] makes upstream gateways record an otherwise successful request as client_gone.
export async function drainAgentCompletionStreamAfterDone(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  graceMs = AGENT_STREAM_CLOSE_GRACE_MS,
): Promise<'eof' | 'timeout'> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const graceExpired = new Promise<{ kind: 'timeout' }>((resolve) => {
    timeout = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, graceMs));
  });

  try {
    while (true) {
      const next = await Promise.race([
        reader.read().then(
          value => ({ kind: 'read' as const, value }),
          () => ({ kind: 'read-error' as const }),
        ),
        graceExpired,
      ]);
      if (next.kind === 'timeout') {
        await reader.cancel(new Error('Agent stream did not close after [DONE]')).catch(() => undefined);
        return 'timeout';
      }
      if (next.kind === 'read-error') return 'timeout';
      if (next.value.done) return 'eof';
    }
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function requestStreamingCompletion(
  provider: AiProviderChannel,
  model: string,
  body: Record<string, unknown>,
  options: AgentExecutionOptions | undefined,
  attempt: number,
  redactInlineImages = false,
  protocol: ChatProtocol = 'chat_completions',
  reasoningEffort?: ReasoningEffort,
  summaryOnly = false,
) {
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const controller = linkedAbortController(options?.signal);
  const startedAt = Date.now();
  let firstResponseTimeout: ReturnType<typeof setTimeout> | undefined;
  let response: Response;
  let failure: AgentUpstreamHttpError | undefined;
  try {
    await emitAgentProgress(options, {
      stage: 'connecting',
      progress: 12,
      provider: provider.name,
      model,
      attempt,
    });
    const chat = protocol === 'chat_completions';
    const endpoint = providerEndpoint(provider.baseUrl, chat ? '/v1/chat/completions' : '/v1/responses');
    const send = (includeUsage: boolean) => fetch(endpoint, {
      method: 'POST',
      headers: upstreamHeaders(secrets.apiKey, secrets.headers),
      body: JSON.stringify({
        ...body,
        model,
        stream: true,
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      }),
      redirect: 'error',
      signal: controller.signal,
      dispatcher: agentUpstreamDispatcher,
    } as RequestInit & { dispatcher: Agent });
    const sendAndWaitForFirstResponse = async (includeUsage: boolean) => {
      const timeoutError = new AgentUpstreamTimeoutError(
        'first_response',
        env.AI_UPSTREAM_FIRST_RESPONSE_TIMEOUT_MS,
      );
      let didTimeout = false;
      firstResponseTimeout = setTimeout(() => {
        didTimeout = true;
        controller.abort(timeoutError);
      }, env.AI_UPSTREAM_FIRST_RESPONSE_TIMEOUT_MS);
      try {
        return await send(includeUsage);
      } catch (error) {
        if (didTimeout) throw timeoutError;
        if (options?.signal?.aborted) throw error;
        const transportError = objectValue(error);
        const causeCode = objectValue(transportError?.cause)?.code ?? transportError?.code;
        if (typeof causeCode === 'string' && AGENT_BEFORE_CONNECT_ERRORS.has(causeCode)) throw error;
        throw new AgentNoReplyError('Agent request outcome is unknown after transport failure', error);
      } finally {
        if (firstResponseTimeout !== undefined) clearTimeout(firstResponseTimeout);
        firstResponseTimeout = undefined;
      }
    };
    response = await sendAndWaitForFirstResponse(chat);
    // Preserve legacy stream_options negotiation, but dropping include_usage
    // cannot fix a rejection of the required reasoning setting.
    if (chat && (response.status === 400 || response.status === 422)) {
      failure = await agentHttpError(response, redactInlineImages, reasoningEffort);
      if (!failure.effortRejected && !isContentRejection(failure.detail)) {
        // Older OpenAI-compatible gateways only accept max_tokens. Negotiate
        // that field only on an explicit rejection, never after generation.
        if (failure.legacyTokenField && body.max_completion_tokens !== undefined) {
          const { max_completion_tokens, ...rest } = body;
          body = { ...rest, max_tokens: max_completion_tokens };
        }
        controller.signal.throwIfAborted();
        response = await sendAndWaitForFirstResponse(false);
        failure = undefined;
      }
    }
    if (!response.ok) failure ??= await agentHttpError(response, redactInlineImages, reasoningEffort);
  } finally {
    if (firstResponseTimeout !== undefined) clearTimeout(firstResponseTimeout);
  }

  if (failure) {
    await emitAgentProgress(options, {
      stage: 'upstream_error',
      progress: 10,
      provider: provider.name,
      model,
      attempt,
      durationMs: Date.now() - startedAt,
      upstreamStatus: response.status,
      chatProtocol: protocol,
      reasoningEffort,
      effortRejected: failure.effortRejected,
    });
    throw failure;
  }
  if (!response.body) {
    throw new AgentNoReplyError('Agent channel returned an empty body');
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const accumulator = new AgentCompletionResponseAccumulator(contentType, protocol, summaryOnly);
  let firstChunkMs: number | undefined;
  let lastProgressAt = 0;
  let byteCount = 0;
  let result: unknown;
  try {
    while (true) {
      const chunk = await readChunkWithIdleTimeout(reader, controller);
      if (chunk.done) break;
      if (!chunk.value?.byteLength) continue;
      byteCount += chunk.value.byteLength;
      const decoded = decoder.decode(chunk.value, { stream: true });
      accumulator.push(decoded);
      const events = accumulator.drainEvents();
      if (events.length) await options?.onModelEvents?.(events);
      const now = Date.now();
      if (firstChunkMs === undefined) {
        firstChunkMs = now - startedAt;
        await emitAgentProgress(options, {
          stage: 'generating',
          progress: 25,
          provider: provider.name,
          model,
          attempt,
          firstChunkMs,
          upstreamStatus: response.status,
        });
        lastProgressAt = now;
      } else if (now - lastProgressAt >= 5_000) {
        await emitAgentProgress(options, {
          stage: 'generating',
          progress: Math.min(85, 25 + Math.floor((now - startedAt) / 5_000) * 3),
          provider: provider.name,
          model,
          attempt,
          durationMs: now - startedAt,
          firstChunkMs,
          upstreamStatus: response.status,
        });
        lastProgressAt = now;
      }
      if (accumulator.isDone()) {
        await drainAgentCompletionStreamAfterDone(reader);
        break;
      }
    }
    accumulator.push(decoder.decode());
    result = accumulator.finish();
    checkAgentOutputLimit(result);
    const reply = objectValue(result);
    if (!reply || !Object.keys(reply).length || (Array.isArray(reply.choices) && !reply.choices.length && !reply.output_text)) {
      throw new AgentNoReplyError('Agent channel returned no completion');
    }
    const finalEvents = accumulator.drainEvents();
    if (finalEvents.length) await options?.onModelEvents?.(finalEvents);
  } catch (error) {
    controller.abort();
    if (options?.signal?.aborted || error instanceof AgentBudgetError
      || error instanceof CloudAiError && error.code === 'provider_content_rejected') throw error;
    if (byteCount === 0 || error instanceof CloudAiError && error.code === 'provider_invalid_response') {
      throw new AgentNoReplyError('Agent channel returned no usable reply', error);
    }
    if (isAgentUpstreamResultUnknown(error)) throw error;
    // A successful HTTP response establishes that the request reached the
    // gateway, even when the body fails to read or parse before content arrives.
    throw new AgentUpstreamUnconfirmedError('Agent channel response could not be confirmed', error);
  } finally {
    reader.releaseLock();
  }
  // Post-response bookkeeping belongs outside provider retry/fallback. Its
  // failure must never generate a second model response after visible deltas.
  return { result, model, byteCount };
}

export function buildAgentProviderRequestBody(input: {
  messages: unknown[];
  outputLimit?: number | undefined;
  tools?: unknown[] | undefined;
  toolChoice?: unknown;
  reasoningEffort?: ReasoningEffort | undefined;
}) {
  return {
    messages: input.messages,
    ...(input.outputLimit !== undefined && { max_completion_tokens: input.outputLimit }),
    ...(input.reasoningEffort !== undefined && { reasoning_effort: input.reasoningEffort }),
    ...(input.tools?.length
      ? {
          tools: input.tools,
          tool_choice: input.toolChoice ?? 'auto',
        }
      : {}),
  };
}

async function requestAgentCompletionFromProvider(
  provider: AiProviderChannel,
  input: {
    messages: unknown[];
    geminiMessages: () => Promise<unknown[]>;
    overflowRecovery: { attempted: boolean; replace?: (messages: unknown[]) => unknown[] };
    canonicalModelKey: string;
    chatProtocol: ChatProtocol;
    capacity?: ChatCapacity | undefined;
    tools?: unknown[] | undefined;
    toolChoice?: unknown;
    reasoningEffort?: ReasoningEffort | undefined;
    model?: string | undefined;
    usageContext?: string | undefined;
  },
  preferProviderDefault = false,
  options?: AgentExecutionOptions,
  attempt = 1,
) {
  await assertPublicProviderUrl(provider.baseUrl);
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const preferredModel = isDefaultAgentModelSentinel(input.model) ? undefined : input.model;
  const model = await discoverModel(
    provider,
    secrets.apiKey,
    secrets.headers,
    preferredModel,
    preferProviderDefault,
  );
  const inlineImages = usesGeminiImageTransport(model) || usesGeminiImageTransport(input.canonicalModelKey);
  const original = inlineImages ? await input.geminiMessages() : input.messages;
  const messages = input.overflowRecovery.replace?.(original) ?? original;
  const initial = prepareChatContext(messages, input.tools, input.toolChoice, input.capacity);
  let observed = false;
  const send = (plan: typeof initial) => requestStreamingCompletion(
    provider,
    model,
    input.chatProtocol === 'responses'
      ? buildResponsesBody({ ...input, ...plan })
      : buildAgentProviderRequestBody({ ...input, ...plan }),
    { ...options, onModelEvents: async events => {
      if (events.length) observed = true;
      await options?.onModelEvents?.(events);
    } },
    attempt,
    inlineImages,
    input.chatProtocol,
    input.reasoningEffort,
  );
  const { result } = await send(initial).catch(async (error: unknown) => {
    if (!(error instanceof AgentBudgetError) || !error.rejection || observed || input.usageContext !== 'chat'
      || input.overflowRecovery.attempted) throw error;
    options?.signal?.throwIfAborted();
    input.overflowRecovery.attempted = true;
    // The gateway can report the exact remaining allowance. Otherwise reduce
    // history once. Reuse the request, reservation, model, tools and effort.
    const { allowance } = error.rejection;
    if (allowance && initial.outputLimit && allowance < initial.outputLimit) {
      return send({ ...initial, outputLimit: allowance });
    }
    const reduced = prepareChatContext(initial.messages, input.tools, input.toolChoice, input.capacity, true);
    if (reduced.messages !== initial.messages) {
      return send(reduced);
    }
    // No safe tool reduction remains. Isolate the model's handoff from
    // tool execution, visible events and the user's final billing receipt.
    // Never recurse into routing or replay a failed/partial summary.
    const plan = !allowance && rejectedDialoguePlan(initial.messages, input.capacity);
    if (!plan) throw error;
    const summary = { messages: plan.prompt, outputLimit: plan.outputLimit, reasoningEffort: input.reasoningEffort };
    const handoff = await requestStreamingCompletion(
      provider, model, input.chatProtocol === 'responses' ? buildResponsesBody(summary) : buildAgentProviderRequestBody(summary),
      options?.signal ? { signal: options.signal } : undefined, attempt, inlineImages, input.chatProtocol, input.reasoningEffort, true,
    ).catch(() => {
      options?.signal?.throwIfAborted();
      throw error;
    });
    options?.signal?.throwIfAborted();
    const replace = !providerFailureMessage(handoff.result) && plan.replacement(handoff.result);
    if (!replace) throw error;
    input.overflowRecovery.replace = replace;
    const projected = replace(initial.messages);
    const { outputLimit } = prepareChatContext(projected, input.tools, input.toolChoice, input.capacity);
    return send({ messages: projected, outputLimit });
  });
  const providerFailure = providerFailureMessage(result);
  if (providerFailure) {
    throw new CloudAiError(
      'provider_request_failed',
      `Agent upstream failed: ${sanitizeAgentUpstreamDetail(providerFailure, inlineImages)}`,
      502,
    );
  }
  return result;
}

function usesGeminiImageTransport(model: string) {
  return /(?:^|[/:])gemini(?=[-_.]|$)/i.test(model.trim());
}

async function readProviderModels(
  provider: { baseUrl: string },
  apiKey: string,
  customHeaders: Record<string, string>,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(providerEndpoint(provider.baseUrl, '/v1/models'), {
      headers: upstreamHeaders(apiKey, customHeaders),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new CloudAiError(
        'provider_request_failed',
        `Agent 模型列表请求失败（HTTP ${response.status}）`,
        502,
      );
    }
    const value: unknown = await response.json();
    const data = value && typeof value === 'object' && 'data' in value
      ? (value as { data?: unknown }).data
      : value;
    return Array.from(new Set((Array.isArray(data) ? data : [])
      .map((item: unknown) => item && typeof item === 'object' && 'id' in item ? (item as { id?: unknown }).id : item)
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim())));
  } finally {
    clearTimeout(timeout);
  }
}

export async function listWalletAgentModels(prisma: PrismaClient) {
  if (catalogDelegateAvailable(prisma)) {
    await ensureAiCatalogSeeded(prisma);
    const models = await prisma.aiModel.findMany({
      where: {
        modality: 'chat',
        enabled: true,
        visible: true,
        status: 'PUBLISHED',
        pricing: { is: { currentVersionId: { not: null } } },
      },
      orderBy: [{ sortOrder: 'asc' }, { canonicalModelKey: 'asc' }],
      select: { canonicalModelKey: true },
    });
    return {
      models: models.map(model => model.canonicalModelKey),
      defaultModel: models[0]?.canonicalModelKey ?? null,
    };
  }
  const provider = await selectProvider(prisma);
  const secrets = decryptProviderSecrets(provider.encryptedSecrets);
  const models = (await readProviderModels(provider, secrets.apiKey, secrets.headers))
    .filter(isLikelyAgentTextModel);
  const configuredModel = provider.defaultModel?.trim() ?? '';
  return {
    models,
    defaultModel: isLikelyAgentTextModel(configuredModel) ? configuredModel : models[0] || null,
  };
}

export async function reserveCredits(
  prisma: PrismaClient,
  input: {
    userId: string;
    clientRequestId: string;
    credits: bigint | string;
    capability: AiCapability;
    logicalModel: string;
    description: string;
    pricingSnapshot?: PricingSnapshot | undefined;
    canonicalModelId?: string | undefined;
    routeId?: string | null | undefined;
    initialResult?: Prisma.InputJsonObject;
    task?: TaskExecutionIdentity;
  },
) {
  const requestedCredits = creditDecimal(input.credits);
  return prisma.$transaction(async (transaction) => {
    if (input.task) {
      const claimed = await transaction.aiTask.updateMany({
        where: { id: input.task.taskId, userId: input.userId, workerId: input.task.workerId,
          attemptId: input.task.attemptId, ...executionLease(input.task), status: 'RUNNING' },
        data: { stage: 'preparing' },
      });
      if (claimed.count !== 1) throw new CloudAiError('task_ownership_lost', 'Task cancelled or ownership lost', 409);
    }
    const existing = await transaction.aiRequest.findUnique({
      select: { id: true },
      where: {
        userId_clientRequestId: {
          userId: input.userId,
          clientRequestId: input.clientRequestId,
        },
      },
    });
    if (existing) {
      throw new CloudAiError('duplicate_request', '该 Agent 请求已经提交过', 409);
    }
    const billingMemberId = selectedMember(input.userId);
    const billing = billingAccount(transaction, input.userId, billingMemberId);
    const membershipQuota = !billingMemberId && input.capability === 'LLM' && input.pricingSnapshot
      ? await reserveMembershipQuota(transaction, {
        userId: input.userId,
        snapshot: input.pricingSnapshot,
        requestedUnits: 0n,
      })
      : null;
    const reservationSnapshot = input.pricingSnapshot
      ? withMembershipQuota(input.pricingSnapshot, membershipQuota)
      : undefined;
    // LLM quota usage is only known after the provider returns its complete
    // token accounting. Requests with remaining quota are therefore settled
    // after usage instead of requiring wallet balance up front.
    const credits = membershipQuota ? creditDecimal(0) : requestedCredits;
    // A tiny positive balance must not admit unlimited post-billed requests
    // after an earlier completion could not be paid for. Preserve free plans.
    if (input.task && input.capability === 'LLM' && credits.gt(0) && await transaction.aiTask.findFirst({
      where: { userId: input.userId, billingMemberId, status: 'FAILED', stage: 'awaiting_credits' }, select: { id: true },
    })) throw new CloudAiError('insufficient_credits', billingMemberId
      ? '企业额度不足，请联系企业主补充分配并等待原请求结算后再继续。'
      : '积分不足，请充值并等待原请求结算后再继续。', 402);
    const updated = await billing.debit(credits, {
        availableCredits: { decrement: credits },
        reservedCredits: { increment: credits },
      }, true);
    if (updated.count !== 1) {
      throw new CloudAiError('insufficient_credits', '授权钱包余额不足', 402);
    }
    const wallet = await billing.balance();
    const canonicalModelId = reservationSnapshot?.canonicalModelId ?? input.canonicalModelId;
    const routeId = reservationSnapshot?.routeId ?? input.routeId;
    const request = await transaction.aiRequest.create({
      select: { id: true },
      data: {
        userId: input.userId,
        clientRequestId: input.clientRequestId,
        billingMemberId,
        capability: input.capability,
        logicalModel: input.logicalModel,
        ...(canonicalModelId ? {
          canonicalModelId,
          ...(routeId !== undefined ? { routeId } : {}),
          ...(reservationSnapshot ? {
          priceVersionId: reservationSnapshot.priceVersionId,
          pricingSnapshot: toInputJson(reservationSnapshot),
          } : {}),
        } : {}),
        status: 'RESERVED',
        estimatedCredits: credits,
        ...(input.initialResult ? { result: input.initialResult } : {}),
      },
    });
    if (input.task) await transaction.aiTask.update({
      select: { id: true },
      where: { id: input.task.taskId }, data: { aiRequestId: request.id },
    });
    await billing.record({
      data: {
        userId: input.userId,
        requestId: request.id,
        type: 'RESERVE',
        amount: credits.negated(),
        balanceAfter: wallet.availableCredits,
        description: input.description,
      },
    });
    return request.id;
  });
}

export type CreditSettlement = {
  chargedCredits: string;
  releaseDescription?: string;
  logicalModel?: string | undefined;
  billingResult?: ChargeBreakdown | undefined;
  actualRouteId?: string | null | undefined;
  description?: string | undefined;
  result?: Prisma.InputJsonObject;
  breakdown?: Prisma.InputJsonObject;
  resultCondition?: Prisma.AiRequestWhereInput['result'];
  task?: TaskExecutionIdentity;
  completionResult?: Prisma.InputJsonObject;
  attachWalletCharge?: boolean;
};

export async function checkpointTaskCompletion(prisma: PrismaClient, userId: string, requestId: string, settlement: CreditSettlement,
  pendingEvents: PendingTaskEvent[] = []) {
  if (!settlement.task) return;
  const { task, ...snapshot } = settlement;
  await prisma.$transaction(async transaction => {
    const saved = await transaction.aiTask.updateMany({
      where: { id: task.taskId, userId, workerId: task.workerId, attemptId: task.attemptId, ...executionLease(task), aiRequestId: requestId, status: 'RUNNING' },
      data: { completionCheckpoint: toInputJson({ v: 1, requestId, settlement: snapshot }), stage: 'completion_received' },
    });
    if (saved.count !== 1) throw new CloudAiError('task_ownership_lost', 'Task cancelled or ownership lost before completion checkpoint', 409);
    if (pendingEvents.length) await appendTaskEventsInTransaction(transaction, task.taskId, task.attemptId, pendingEvents);
  });
}

export async function resumeTaskCompletion(prisma: PrismaClient, identity: TaskExecutionIdentity) {
  const task = await prisma.aiTask.findFirst({
    select: { userId: true, aiRequestId: true, completionCheckpoint: true },
    where: { id: identity.taskId, workerId: identity.workerId,
    attemptId: identity.attemptId, ...executionLease(identity), status: 'RUNNING' } });
  const checkpoint = objectValue(task?.completionCheckpoint);
  const snapshot = objectValue(checkpoint?.settlement);
  if (!task || checkpoint?.v !== 1 || checkpoint.requestId !== task.aiRequestId || !snapshot
    || typeof snapshot.chargedCredits !== 'string' || !objectValue(snapshot.completionResult)) {
    throw new Error('A valid server-owned completion checkpoint is required for finalization');
  }
  await settleCredits(prisma, task.userId, task.aiRequestId!, { ...snapshot as CreditSettlement, task: identity });
}

export async function settleCredits(
  prisma: PrismaClient,
  userId: string,
  requestId: string,
  settlement?: CreditSettlement,
) {
  return prisma.$transaction(async (transaction) => {
    if (settlement?.task) {
      const task = settlement.task;
      const claimed = await transaction.aiTask.updateMany({
        where: { id: task.taskId, userId, workerId: task.workerId, attemptId: task.attemptId,
          ...executionLease(task), aiRequestId: requestId, status: 'RUNNING' },
        data: { stage: 'settling' },
      });
      if (claimed.count !== 1) throw new CloudAiError('task_ownership_lost', 'Task cancelled or ownership lost', 409);
    }
    const where: Prisma.AiRequestWhereInput = { id: requestId, userId, status: { in: ['RESERVED', 'PROCESSING'] },
      ...(settlement?.resultCondition ? { result: settlement.resultCondition } : {}) };
    const request = await transaction.aiRequest.findFirst({ where, select: {
      billingMemberId: true, estimatedCredits: true, pricingSnapshot: true, canonicalModelId: true, routeId: true,
      priceVersionId: true, capability: true, logicalModel: true,
    } });
    if (!request) {
      if (settlement?.task) throw new CloudAiError('task_settlement_conflict', 'Task request has already reached a terminal state', 409);
      return;
    }
    const billing = billingAccount(transaction, userId, request.billingMemberId);
    const reserved = creditDecimal(request.estimatedCredits);
    const quota = membershipQuotaFromPricingSnapshot(request.pricingSnapshot);
    const actualUnits = quota?.type === 'LLM_TOKENS' && settlement?.billingResult
      ? membershipQuotaSettlementUnits('LLM_TOKENS', settlement.billingResult)
      : 0n;
    const freeUnits = await settleMembershipQuota(
      transaction,
      userId,
      request.pricingSnapshot,
      actualUnits,
    );
    const billingResult = settlement?.billingResult
      ? applyMembershipQuotaCharge(settlement.billingResult, quota, actualUnits, freeUnits)
      : undefined;
    const charged = creditDecimal(billingResult?.totalCredits ?? settlement?.chargedCredits ?? reserved);
    const release = reserved.gt(charged) ? reserved.minus(charged) : creditDecimal(0);
    const extra = charged.gt(reserved) ? charged.minus(reserved) : creditDecimal(0);
    const requestUpdate: Prisma.AiRequestUpdateManyMutationInput = {
      status: 'SUCCEEDED',
      chargedCredits: charged,
      completedAt: new Date(),
      ...(settlement?.logicalModel ? { logicalModel: settlement.logicalModel } : {}),
      ...(settlement?.actualRouteId !== undefined ? { routeId: settlement.actualRouteId } : {}),
      ...(billingResult
        ? { result: toInputJson(billingResult), chargeBreakdown: toInputJson(billingResult) }
        : {}),
      ...(settlement?.result ? { result: settlement.result } : {}),
      ...(settlement?.breakdown ? { chargeBreakdown: settlement.breakdown } : {}),
    };
    const claimed = await transaction.aiRequest.updateMany({
      where,
      data: requestUpdate,
    });
    if (claimed.count !== 1) {
      if (settlement?.task) throw new CloudAiError('task_settlement_conflict', 'Task request changed during settlement', 409);
      return;
    }
    if ((billingResult || settlement?.breakdown) && catalogDelegateAvailable(prisma)) {
      await transaction.aiBillingSettlement.create({
        data: {
          requestId,
          canonicalModelId: request.canonicalModelId,
          routeId: settlement?.actualRouteId ?? request.routeId,
          priceVersionId: request.priceVersionId,
          chargedCredits: charged,
          breakdown: settlement?.breakdown ?? toInputJson(billingResult),
        },
      });
    }
    // Token chats are reserved with zero credits and settled after usage is
    // known. Guard the extra debit atomically so a post-billed request can
    // never drive the wallet negative when its actual charge exceeds the
    // remaining balance.
    let wallet;
    if (extra.gt(0)) {
      const updated = await billing.debit(extra, {
        reservedCredits: { decrement: reserved },
        availableCredits: { decrement: extra },
        lifetimeConsumed: { increment: charged },
      });
      if (updated.count !== 1) {
        if (settlement?.task) throw new SettlementCreditsRequired(extra.toFixed(6), !!request.billingMemberId);
        throw new CloudAiError('insufficient_credits', '授权钱包余额不足', 402);
      }
      wallet = await billing.balance();
    } else {
      wallet = await billing.change({
          reservedCredits: { decrement: reserved },
          ...(release.gt(0) ? { availableCredits: { increment: release } } : {}),
          lifetimeConsumed: { increment: charged },
        });
    }
    await billing.record({
      data: {
        userId,
        requestId,
        type: 'CHARGE',
        amount: charged,
        balanceAfter: wallet.availableCredits,
        description: settlement?.description
          ?? (request.capability === 'VISION' ? '图片分析结算' : 'Agent 请求结算'),
      },
    });
    if (release.gt(0)) {
      await billing.record({
        data: {
          userId,
          requestId,
          type: 'RELEASE',
          amount: release,
          balanceAfter: wallet.availableCredits,
          description: settlement?.releaseDescription ?? 'Chat Token 结算，释放多余预扣额度',
        },
      });
    }
    if (settlement?.task) {
      if (!settlement.completionResult) throw new Error('Task completion result is required before settlement');
      const completion = settlement.completionResult;
      const finalResult = settlement.attachWalletCharge ? {
        ...completion,
        usage: {
          ...(objectValue(completion.usage) ?? objectValue(objectValue(completion.response)?.usage) ?? {}),
          walletCharge: { requestId, model: settlement.logicalModel ?? request.logicalModel, credits: charged.toFixed(6) },
        },
      } : completion;
      const now = new Date();
      await transaction.aiTask.update({
        select: { id: true },
        where: { id: settlement.task.taskId },
        data: { status: 'SUCCEEDED', stage: 'completed', progress: 100,
          result: toInputJson(finalResult), completionCheckpoint: Prisma.DbNull,
          error: Prisma.DbNull, completedAt: now, heartbeatAt: now },
      });
      await appendTaskEventsInTransaction(transaction, settlement.task.taskId, settlement.task.attemptId, [{
        type: 'task.completed', payload: { resultAvailable: true, billingStatus: 'settled',
          endpointRef: `/v1/ai/tasks/${settlement.task.taskId}` },
      }]);
    }
    return charged.toFixed(6);
  });
}

export async function releaseCredits(prisma: PrismaClient, userId: string, requestId: string, failureDiagnostic?: FailureDiagnostic,
  result?: Prisma.InputJsonObject, resultCondition?: Prisma.AiRequestWhereInput['result']) {
  await prisma.$transaction(transaction => releaseCreditsInTransaction(transaction, userId, requestId, failureDiagnostic, result, resultCondition));
}

export async function releaseCreditsInTransaction(transaction: Prisma.TransactionClient, userId: string, requestId: string,
  failureDiagnostic?: FailureDiagnostic, result?: Prisma.InputJsonObject, resultCondition?: Prisma.AiRequestWhereInput['result']) {
    const request = await transaction.aiRequest.findUnique({ where: { id: requestId },
      select: { userId: true, status: true, pricingSnapshot: true, estimatedCredits: true, billingMemberId: true, capability: true } });
    if (!request || request.userId !== userId || (request.status !== 'RESERVED' && request.status !== 'PROCESSING')) return;
    await releaseMembershipQuota(transaction, request.pricingSnapshot);
    const claimed = await transaction.aiRequest.updateMany({
      where: { id: requestId, status: { in: ['RESERVED', 'PROCESSING'] }, ...(resultCondition ? { result: resultCondition } : {}) },
      data: { status: 'FAILED', completedAt: new Date(),
        ...(failureDiagnostic ? { failureDiagnostic: toInputJson(failureDiagnostic) } : {}),
        ...(result ? { result } : {}),
      },
    });
    if (claimed.count !== 1) return;
    const billing = billingAccount(transaction, userId, request.billingMemberId);
    const credits = request.estimatedCredits;
    const wallet = await billing.change({
        availableCredits: { increment: credits },
        reservedCredits: { decrement: credits },
      });
    await billing.record({
      data: {
        userId,
        requestId,
        type: 'RELEASE',
        amount: credits,
        balanceAfter: wallet.availableCredits,
        description: request.capability === 'VISION'
          ? '图片分析失败，释放预扣额度'
          : 'Agent 请求失败，释放预扣额度',
      },
    });
}

export async function releaseRequestCreditsForClientRequest(
  prisma: PrismaClient,
  userId: string,
  clientRequestId: string,
) {
  const request = await prisma.aiRequest.findUnique({
    where: { userId_clientRequestId: { userId, clientRequestId } },
    select: { id: true },
  });
  if (request) await releaseCredits(prisma, userId, request.id);
}

export const releaseAgentCreditsForClientRequest = releaseRequestCreditsForClientRequest;

// The desktop gives a replacement request the next round ID only after
// reconciling the original task. Never infer this relationship from a prompt.
async function previousUnconfirmedChannel(prisma: PrismaClient, userId: string, requestId: string, modelId: string) {
  const match = /^(.+)\.dsh-r(\d+)$/.exec(requestId);
  const round = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(round) || round < 2) return null;
  const previousId = round === 2 ? match[1]! : `${match[1]}.dsh-r${round - 1}`;
  const previous = await prisma.aiTask.findUnique({
    where: { userId_type_requestId: { userId, type: 'AGENT_CHAT', requestId: previousId } },
    select: { status: true, error: true, aiRequest: { select: { canonicalModelId: true, route: { select: { channelId: true } } } } },
  });
  const code = objectValue(previous?.error)?.code;
  if (previous?.status !== 'FAILED' || previous.aiRequest?.canonicalModelId !== modelId
    || code !== 'UPSTREAM_RESULT_UNKNOWN' && code !== 'WORKER_LOST') return null;
  return previous.aiRequest.route?.channelId;
}

export async function executeWalletAgentChat(
  prisma: PrismaClient,
  input: {
    userId: string;
    clientRequestId: string;
    messages: unknown[];
    tools?: unknown[] | undefined;
    toolChoice?: unknown;
    reasoningEffort?: ReasoningEffort | undefined;
    model?: string | undefined;
    usageContext?: string | undefined;
  },
  options?: AgentExecutionOptions,
) {
  let modelEventsObserved = false;
  const executionOptions: AgentExecutionOptions = { ...options, onModelEvents: async events => {
    if (events.length) modelEventsObserved = true;
    await options?.onModelEvents?.(events);
  } };
  const usageContext = options?.searchRanking
    ? 'web_search'
    : resolveAgentUsageContext(input.usageContext, input.clientRequestId);
  await ensureAiCatalogSeeded(prisma);
  const usageBindingKey = usageModelBindingKeyForAgentContext(usageContext);
  const searchBinding = options?.searchRanking
    ? await resolveUsageModelBinding(prisma, 'WEB_SEARCH')
    : null;
  const isTokenSearch = searchBinding?.binding.fixedCredits === null;
  const isFixedLlm = isFixedCanvasLlmUsageContext(usageContext) || (searchBinding !== null && !isTokenSearch);
  const configuredFallbackCredits = searchBinding
    ? searchBinding.binding.fixedCredits?.toFixed(6) ?? '0'
    : usageBindingKey ? await getUsageFixedCredits(prisma, usageBindingKey, '1.000000') : REQUEST_CREDITS;
  const fallbackCredits = await resolveMembershipContextCredits(
    prisma,
    input.userId,
    usageContext,
    configuredFallbackCredits,
  );
  const automaticModelSelection = !usageBindingKey && isDefaultAgentModelSentinel(input.model);
  let resolved:
    | ResolvedCatalogModel
    | Awaited<ReturnType<typeof resolveAutomaticChatModel>>
    | Awaited<ReturnType<typeof resolveUsageModelBinding>> = null;
  if (catalogDelegateAvailable(prisma)) {
    if (searchBinding) {
      resolved = searchBinding;
    } else if (usageBindingKey) {
      resolved = await resolveUsageModelBinding(prisma, usageBindingKey);
    } else if (automaticModelSelection) {
      resolved = await resolveAutomaticChatModel(prisma);
    } else {
      resolved = await resolveCatalogModel(prisma, input.model ?? '', 'chat', { requireEnabled: true });
    }
  }
  const strictCanonicalRoutes = Boolean(
    resolved && (usageBindingKey || resolved.model.routingMode === 'MANAGED'),
  );
  const routedChannels = strictCanonicalRoutes
    ? resolved!.enabledRoutes.flatMap(candidate => candidate.channel ? [candidate.channel] : [])
    : [];
  const allProviders = strictCanonicalRoutes
    ? Array.from(new Map(routedChannels.map(provider => [provider.id, provider])).values())
    : await listProviders(prisma);
  if (allProviders.length === 0) {
    throw new ModelCatalogError(
      'MODEL_ROUTE_NOT_AVAILABLE',
      'No operational upstream route is available for the selected canonical model',
      503,
    );
  }
  const automaticProvider = allProviders[0]!;
  const automaticProviderModel = !resolved && automaticModelSelection
    ? automaticProvider.defaultModel?.trim() || ''
    : '';
  if (automaticModelSelection && !resolved && !isLikelyAgentTextModel(automaticProviderModel)) {
    throw new CloudAiError(
      'provider_model_missing',
      '已启用的首选 Agent 渠道未配置有效的默认文字模型',
      503,
    );
  }
  // Once automatic selection resolves a canonical model, retries stay inside
  // that model's routes. Model discovery is retained only for deployments
  // without the catalog schema during the compatibility window.
  const effectiveAutomaticModelSelection = automaticModelSelection && !resolved;
  const canonicalModel = resolved?.model ?? null;
  const route = resolved?.route ?? null;
  const canonicalModelKey = canonicalModel?.canonicalModelKey ?? (input.model?.trim() || 'unmind-agent');
  const catalogRequestIdentity = resolved && 'requestIdentity' in resolved
    ? resolved.requestIdentity
    : null;
  const explicitCanonicalRequest = catalogRequestIdentity?.matchedBy === 'canonical'
    ? catalogRequestIdentity.requestedModel
    : null;
  const requestedCanonicalModel = canonicalModel && !automaticModelSelection
    ? catalogRequestIdentity?.requestedCanonicalModel ?? canonicalModel.canonicalModelKey
    : null;
  if (explicitCanonicalRequest) {
    assertCanonicalModelIdentity(explicitCanonicalRequest, canonicalModelKey);
  }
  // Recheck the worker's live route set before reserving credits, even for queued or stale clients.
  const settings = usageContext === 'chat' && resolved
    ? chatModelSettings(canonicalModel?.capabilities, strictCanonicalRoutes
      ? resolved.enabledRoutes.filter(candidate => candidate.channelId && candidate.channel).map(candidate => candidate.capabilitiesOverride)
      : allProviders.map(provider => resolved.enabledRoutes.find(candidate => candidate.channelId === provider.id)?.capabilitiesOverride))
    : {};
  if (input.reasoningEffort !== undefined && !settings.supportedReasoningEfforts?.includes(input.reasoningEffort)) {
    throw new CloudAiError('reasoning_effort_unavailable', '所选模型已不支持该推理强度，请重新选择。本次未提交上游请求。', 400);
  }
  const reasoningEffort = input.reasoningEffort ?? settings.defaultReasoningEffort;
  const pricingSnapshot = canonicalModel
    ? await capturePricingSnapshot(prisma, canonicalModel, route?.id ?? null, {
      fallbackCredits: fallbackCredits.toString(),
      ...(isFixedLlm ? { fixedUsageCredits: fallbackCredits.toString() } : {}),
      usageContext,
    }, input.userId)
    : undefined;
  if (isTokenSearch && pricingSnapshot?.pricing.billingType !== 'token') {
    throw new ModelCatalogError('PRICING_NOT_AVAILABLE', 'The search model requires a published token price', 503);
  }
  const credits = pricingSnapshot ? estimateSnapshotCredits(pricingSnapshot) : fallbackCredits;
  const requestId = await reserveCredits(prisma, {
    userId: input.userId,
    clientRequestId: input.clientRequestId,
    credits,
    capability: 'LLM',
    logicalModel: canonicalModelKey,
    description: options?.searchRanking
      ? '联网搜索排序预扣'
      : isFixedLlm ? '文字分析节点按次结算预留'
      : 'Agent 请求预扣',
    pricingSnapshot,
    ...(options?.task ? { task: options.task } : {}),
  });
  try {
    const resolveReferenceImages = createAgentChatReferenceImageResolver(prisma, input.userId, input.messages);
    let geminiMessages: Promise<unknown[]> | undefined;
    const providerInput = {
      ...input,
      reasoningEffort,
      usageContext,
      canonicalModelKey,
      messages: await resolveReferenceImages(),
      // Share the guard across every channel attempt for this single reservation.
      overflowRecovery: { attempted: false },
      geminiMessages: () => (geminiMessages ??= resolveReferenceImages('inline')),
    };
    const providersById = new Map(allProviders.map(provider => [provider.id, provider]));
    const prioritizedRoutes = resolved
      ? [
        ...(resolved.route ? [resolved.route] : []),
        ...resolved.enabledRoutes.filter(candidate => candidate.id !== resolved.route?.id),
      ]
      : [];
    const strictRouteAttempts = strictCanonicalRoutes
      ? prioritizedRoutes.flatMap(candidate => {
        const provider = candidate.channelId ? providersById.get(candidate.channelId) : undefined;
        return provider ? [{ provider, route: candidate }] : [];
      })
      : [];
    const providerAttempts = strictRouteAttempts.length > 0
      ? strictRouteAttempts
      : allProviders.map(provider => ({
        provider,
        route: resolved?.enabledRoutes.find(candidate => candidate.channelId === provider.id) ?? null,
      }));
    if (providerAttempts.length === 0) {
      throw new CloudAiError('provider_unavailable', '当前没有可用的 Agent 渠道', 503);
    }
    const failures: string[] = [];
    const capacities = usageContext === 'chat' && canonicalModel
      ? await resolveChatRouteCapacities(prisma, canonicalModel.capabilities, providerAttempts.map(({ provider, route }) => ({
        channelId: provider.id,
        upstreamModelId: route?.upstreamModelId ?? legacyUpstreamModelForCanonical(canonicalModelKey, 'chat'),
        override: route?.capabilitiesOverride,
        metadata: route?.metadata,
      })))
      : undefined;
    let result: unknown;
    let requestAttempt = 0;
    // Try distinct configured channels first. A transient failure rejoins at
    // the end of the queue, behind any other available channel.
    const pending = providerAttempts.map((attempt, index) => ({
      ...attempt, capacity: capacities?.[index], retries: 0, retryAfterMs: 0,
    }));
    if (options?.task && canonicalModel && pending.length > 1) {
      const previous = await previousUnconfirmedChannel(prisma, input.userId, input.clientRequestId, canonicalModel.id);
      if (previous) {
        const last = pending.findIndex(item => item.provider.id === previous);
        if (last >= 0) {
          pending.push(...pending.splice(0, last + 1));
          pending.sort((a, b) => Number(a.provider.id === previous) - Number(b.provider.id === previous));
        }
      }
    }
    let missingReplySwitched = false;
    let activeRouteId = route?.id ?? null;
    let successfulRouteId = activeRouteId;
    while (pending.length && requestAttempt < AGENT_MAX_MODEL_ATTEMPTS) {
      options?.signal?.throwIfAborted();
      const attempt = pending.shift()!;
      const { provider, route: providerRoute } = attempt;
      let discoveredModels: string[] = [];
      if (effectiveAutomaticModelSelection) {
        try {
          const secrets = decryptProviderSecrets(provider.encryptedSecrets);
          discoveredModels = await readProviderModels(provider, secrets.apiKey, secrets.headers);
        } catch {
          discoveredModels = [];
        }
      }
      if (canonicalModel && providerRoute && providerRoute.canonicalModelId !== canonicalModel.id) {
        throw new ModelCatalogError(
          'MODEL_IDENTITY_MISMATCH',
          'Resolved route does not belong to the requested canonical model',
          409,
        );
      }
      const requestedUpstreamModel = providerRoute?.upstreamModelId
        ?? (canonicalModel ? legacyUpstreamModelForCanonical(canonicalModelKey, 'chat') : input.model);
      const modelCandidates = buildAgentModelCandidates(provider, requestedUpstreamModel, discoveredModels);
      const initialModel = modelCandidates[0];
      const providerAttemptInput = {
        ...providerInput,
        capacity: attempt.capacity,
        ...(initialModel && { model: initialModel }),
        chatProtocol: resolveChatProtocol(canonicalModel?.capabilities, providerRoute?.capabilitiesOverride),
      };
      console.info('[ai_route_attempt]', {
        requestedCanonicalModel: requestedCanonicalModel ?? (automaticModelSelection ? 'automatic' : input.model),
        resolvedCanonicalModel: canonicalModelKey,
        routeId: providerRoute?.id ?? null,
        providerChannelId: provider.id,
        upstreamModel: initialModel ?? null,
        usageContext,
        resolution: null,
        aspectRatio: null,
        fallbackType: requestAttempt === 0 ? 'none' : 'same_canonical_route',
      });
      if (options?.task && providerRoute && activeRouteId !== providerRoute.id) {
        const moved = await prisma.aiRequest.updateMany({
          where: { id: requestId, userId: input.userId, status: { in: ['RESERVED', 'PROCESSING'] } },
          data: { routeId: providerRoute.id },
        });
        if (moved.count !== 1) throw new CloudAiError('request_not_active', '对话请求已结束', 409);
        activeRouteId = providerRoute.id;
      }
      if (requestAttempt) {
        await emitAgentProgress(options, { stage: 'retrying', progress: 10, provider: provider.name,
          model: initialModel ?? '', attempt: requestAttempt + 1 });
        if (attempt.retries) await waitForAgentProviderRetry(attempt.retries - 1, options?.signal, attempt.retryAfterMs);
        options?.signal?.throwIfAborted();
      }
      try {
        requestAttempt += 1;
        result = await requestAgentCompletionFromProvider(
          provider,
          providerAttemptInput,
          false,
          executionOptions,
          requestAttempt,
        );
        successfulRouteId = providerRoute?.id ?? null;
        break;
      } catch (error) {
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('Task cancelled');
        }
        if (error instanceof AgentBudgetError) throw error;
        if (modelEventsObserved) throw new AgentUpstreamUnconfirmedError('Model output was already observed; provider replay is forbidden', error);
        if (error instanceof ReferenceUploadError || error instanceof CloudAiError && error.code === 'provider_content_rejected') throw error;
        if (error instanceof AgentUpstreamHttpError && isContentRejection(error.detail)) {
          throw new CloudAiError('provider_content_rejected', '上游服务拒绝处理此内容', 400);
        }
        const finalError = error;
        const retryable = canRetrySingleAgentProvider(error);
        const missingReply = isAgentMissingReply(error);
        const retryAfterMs = error instanceof AgentUpstreamHttpError ? error.retryAfterMs ?? 0 : 0;
        // Never bypass a backoff or replay an uncertain POST through an alias.
        if (retryable || missingReply || retryAfterMs > 0) {
          for (let i = pending.length - 1; i >= 0; i--) {
            if (pending[i]!.provider.id === provider.id) pending.splice(i, 1);
          }
        }
        if (isAgentUpstreamResultUnknown(error)) {
          if (!missingReply || missingReplySwitched || !pending.length || requestAttempt >= AGENT_MAX_MODEL_ATTEMPTS) throw error;
          missingReplySwitched = true;
          continue;
        }
        if (retryable) pending.push({ ...attempt, retries: attempt.retries + 1, retryAfterMs });
        failures.push(finalError instanceof AgentUpstreamHttpError && finalError.effortRejected
          ? finalError.detail
          : `${provider.name}：${agentProviderFailureDetail(finalError)}`);
        if (requestAttempt >= AGENT_MAX_MODEL_ATTEMPTS || !pending.length || !canFallbackToNextAgentProvider(finalError)) {
          const lastFailure = failures[failures.length - 1] || '未知通道错误';
          throw new CloudAiError(
            'provider_request_failed',
            providerAttempts.length > 1
              ? `Agent 渠道请求失败（已尝试 ${requestAttempt} 次请求）；末次错误：${lastFailure}`
              : `Agent 渠道请求失败：${lastFailure}`,
            502,
            // Keep the public envelope stable. Diagnostics need the final
            // upstream status, without copying its error body into the cause.
            finalError instanceof AgentUpstreamHttpError ? { cause: {
              status: finalError.status,
              ...(finalError.effortRejected && { code: 'REASONING_EFFORT_REJECTED' }),
            } } : undefined,
          );
        }
      }
    }
    if (result === undefined) {
      throw new CloudAiError('provider_request_failed', '全部 Agent 渠道请求失败', 502);
    }
    options?.searchRanking?.validateResult(result);
    const billingSnapshot = pricingSnapshot
      ? { ...pricingSnapshot, routeId: successfulRouteId }
      : undefined;
    const billing = billingSnapshot
      ? calculateSnapshotCharge(billingSnapshot, { usage: extractChatTokenUsage(result) })
      : {
        schemaVersion: 1 as const,
        model: canonicalModelKey,
        modality: 'chat' as const,
        route: null,
        priceVersion: 0,
        billingType: 'fallback',
        quantity: '1',
        baseCharge: creditDecimal(credits).toFixed(6),
        surcharges: [],
        totalCredits: creditDecimal(credits).toFixed(6),
        details: { fallbackReason: 'catalog_unavailable' },
      };
    const usage = billing.details.usage as Record<string, string> | null | undefined;
    const description = options?.searchRanking
      ? `联网搜索排序${isTokenSearch ? ' Token' : '按次'}结算 · ${billing.model}`
      : isFixedLlm ? `文字分析节点按次结算 · ${billing.model}`
      : usage
      ? `Chat Token 结算 · ${billing.model} · 输入 ${usage.normalInputTokens} · 缓存读 ${usage.cachedInputTokens} · 缓存写 ${usage.cacheWriteTokens} · 输出 ${usage.outputTokens}`
      : `Chat 请求结算 · ${billing.model}`;
    const settlement: CreditSettlement = {
      chargedCredits: billing.totalCredits,
      logicalModel: canonicalModelKey,
      billingResult: billing,
      actualRouteId: successfulRouteId,
      description,
      ...(options?.task ? { task: options.task, completionResult: toInputJson(result) as Prisma.InputJsonObject,
        attachWalletCharge: usageContext === 'chat' } : {}),
    };
    await checkpointTaskCompletion(prisma, input.userId, requestId, settlement, await options?.pendingCheckpointEvents?.());
    await emitAgentProgress(options, { stage: 'aggregating', progress: 90 });
    await options?.beforeFinalize?.();
    const settledCredits = await settleCredits(prisma, input.userId, requestId, settlement);
    if (usageContext === 'chat' && result && typeof result === 'object' && !Array.isArray(result)) {
      const reply = result as Record<string, unknown>;
      const nested = reply.response as Record<string, unknown> | undefined;
      const tokens = reply.usage ?? nested?.usage;
      return {
        ...reply,
        usage: {
          ...(tokens && typeof tokens === 'object' ? tokens : {}),
          walletCharge: settledCredits === undefined ? null : { requestId, model: billing.model, credits: settledCredits },
        },
      };
    }
    return result;
  } catch (error) {
    if (!options?.task) await releaseCredits(prisma, input.userId, requestId,
      buildFailureDiagnostic(error, { stage: 'text_request' }));
    if (isAgentUpstreamResultUnknown(error)) {
      // Keep this out of the legacy desktop's automatic resubmission paths.
      throw new CloudAiError('agent_upstream_result_unknown', '渠道可能已受理本次请求，结果尚未确认。本次调用未结算积分。', 502);
    }
    throw error;
  }
}

async function executeBoundInspirationAnalysis(
  prisma: PrismaClient,
  input: {
    itemId: string;
    imageSource: string;
    userTags?: string[] | undefined;
    userNotes?: string[] | undefined;
    existingProfile?: unknown;
  },
  options?: AgentExecutionOptions,
  preResolved?: Awaited<ReturnType<typeof resolveUsageModelBinding>>,
) {
  const prompt = `You are an industrial-design, CMF, and product-visual-analysis expert.
Analyze the attached saved inspiration image. Return one JSON object only; no markdown and no explanation.
Use only visual evidence. Do not infer brands, hidden structures, or invisible materials. The primary result must be tags, not prose.
Allowed tag categories are exactly: 产品类别, 设计领域, 风格, 材质, 色彩, 形态, 场景, 视角.
Do not use generic or subjective labels such as 图片, 照片, 素材, 设计作品, 漂亮, 好看, 高级, 产品, 设计.
Return this exact JSON shape:
{"tags":[{"name":"","category":"产品类别","confidence":0.0}],"description":"","objects":[],"colors":[],"form":{"silhouette":[],"geometry":[],"proportion":[]},"cmf":{"colors":[],"materials":[],"finishes":[]},"style":[],"interaction":[],"scene":[]}
Generate 5-16 concise tags. Confidence must be a number from 0 to 1. Keep uncertain fields empty.
User tags: ${JSON.stringify(input.userTags ?? [])}
User notes: ${JSON.stringify(input.userNotes ?? [])}
Existing profile: ${JSON.stringify(input.existingProfile ?? null)}`;
  await ensureAiCatalogSeeded(prisma);
  const resolved = preResolved ?? await resolveUsageModelBinding(prisma, 'IMAGE_ANALYSIS');
  const routes = [
    ...(resolved.route ? [resolved.route] : []),
    ...resolved.enabledRoutes.filter(route => route.id !== resolved.route?.id),
  ];
  let value: unknown;
  let requestAttempt = 0;
  const failures: string[] = [];
  let successfulRouteId: string | null = null;
  for (const [routeIndex, route] of routes.entries()) {
    if (route.canonicalModelId !== resolved.model.id) {
      throw new ModelCatalogError(
        'MODEL_IDENTITY_MISMATCH',
        'Image-analysis route does not belong to its bound canonical model',
        409,
      );
    }
    const provider = route.channel;
    if (!provider) continue;
    const model = route.upstreamModelId;
    console.info('[ai_route_attempt]', {
      requestedCanonicalModel: resolved.model.canonicalModelKey,
      resolvedCanonicalModel: resolved.model.canonicalModelKey,
      routeId: route.id,
      providerChannelId: provider.id,
      upstreamModel: model,
      usageContext: 'inspiration_analysis',
      resolution: null,
      aspectRatio: null,
      fallbackType: routeIndex === 0 ? 'none' : 'same_canonical_route',
    });
    let finalError: unknown;
    for (let retry = 0; retry < 3; retry += 1) {
      if (retry > 0) {
        await emitAgentProgress(options, {
          stage: 'retrying',
          progress: 10,
          provider: provider.name,
          model,
          attempt: requestAttempt + 1,
        });
        await waitForAgentProviderRetry(retry - 1, options?.signal,
          finalError instanceof AgentUpstreamHttpError ? finalError.retryAfterMs : undefined);
      }
      requestAttempt += 1;
      try {
        const completion = await requestStreamingCompletion(provider, model, {
          response_format: { type: 'json_object' },
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: input.imageSource, detail: 'low' } },
            ],
          }],
        }, options, requestAttempt);
        value = completion.result;
        successfulRouteId = route.id;
        break;
      } catch (error) {
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('Task cancelled');
        }
        finalError = error;
        if (retry >= 2 || !canRetrySingleAgentProvider(error)
          || routes.slice(routeIndex + 1).some(next => next.channel && next.channel.id !== provider.id)) break;
      }
    }
    if (value !== undefined) break;
    failures.push(`${provider.name}：${agentProviderFailureDetail(finalError)}`);
    if (!canFallbackToNextAgentProvider(finalError)) break;
  }
  if (value === undefined) {
    throw new CloudAiError(
      'provider_request_failed',
      `灵感自动分析渠道请求失败：${failures.at(-1) ?? '未知通道错误'}`,
      502,
    );
  }
  const payloads = parseImageAnalysisResponsePayloads(value);
  if (payloads.length === 0) {
    throw new CloudAiError('provider_invalid_response', '灵感自动分析未返回有效 JSON', 502);
  }
  let bestAnalysis: ReturnType<typeof normalizeImageTagAnalysis> | null = null;
  for (const payload of payloads) {
    const analysis = normalizeImageTagAnalysis(payload, input);
    if (!bestAnalysis || analysis.tags.length > bestAnalysis.tags.length) bestAnalysis = analysis;
    if (analysis.tags.length >= MIN_AI_IMAGE_TAGS) {
      return { analysis, resolved, successfulRouteId };
    }
  }
  if (bestAnalysis?.tags.length) return { analysis: bestAnalysis, resolved, successfulRouteId };
  throw new CloudAiError('provider_invalid_response', '灵感自动分析没有返回有效标签', 502);
}

export async function executeFreeInspirationAnalysis(
  prisma: PrismaClient,
  input: {
    itemId: string;
    imageSource: string;
    userTags?: string[] | undefined;
    userNotes?: string[] | undefined;
    existingProfile?: unknown;
  },
  options?: AgentExecutionOptions,
) {
  return (await executeBoundInspirationAnalysis(prisma, input, options)).analysis;
}

export async function executeWalletInspirationAnalysis(
  prisma: PrismaClient,
  input: {
    userId: string;
    clientRequestId: string;
    itemId: string;
    imageSource: string;
    userTags?: string[] | undefined;
    userNotes?: string[] | undefined;
    existingProfile?: unknown;
  },
  options?: AgentExecutionOptions,
) {
  await ensureAiCatalogSeeded(prisma);
  const resolved = await resolveUsageModelBinding(prisma, 'IMAGE_ANALYSIS');
  const configuredCredits = await getUsageFixedCredits(prisma, 'IMAGE_ANALYSIS', '1.000000');
  const credits = await resolveMembershipContextCredits(
    prisma,
    input.userId,
    'inspiration_analysis',
    configuredCredits,
  );
  // Keep the established fixed usage charge, while snapshotting the bound
  // canonical identity and published pricing metadata for audit/recovery.
  const pricingSnapshot = await capturePricingSnapshot(
    prisma,
    resolved.model,
    resolved.route?.id ?? null,
    {
      usageContext: 'inspiration_analysis',
      fixedUsageCredits: creditDecimal(credits).toFixed(6),
    },
    input.userId,
  );
  const requestId = await reserveCredits(prisma, {
    userId: input.userId,
    clientRequestId: input.clientRequestId,
    credits,
    capability: 'VISION',
    logicalModel: resolved.model.canonicalModelKey,
    canonicalModelId: resolved.model.id,
    routeId: resolved.route?.id ?? null,
    pricingSnapshot,
    description: '图片分析预扣',
    ...(options?.task ? { task: options.task } : {}),
  });
  try {
    const result = await executeBoundInspirationAnalysis(prisma, input, options, resolved);
    const settlement: CreditSettlement = {
      chargedCredits: creditDecimal(credits).toFixed(6),
      logicalModel: resolved.model.canonicalModelKey,
      actualRouteId: result.successfulRouteId,
      description: `图片分析结算 · ${resolved.model.canonicalModelKey}`,
      ...(options?.task ? { task: options.task, completionResult: toInputJson(result.analysis) as Prisma.InputJsonObject } : {}),
    };
    await checkpointTaskCompletion(prisma, input.userId, requestId, settlement, await options?.pendingCheckpointEvents?.());
    await emitAgentProgress(options, { stage: 'aggregating', progress: 90 });
    await options?.beforeFinalize?.();
    await settleCredits(prisma, input.userId, requestId, settlement);
    return result.analysis;
  } catch (error) {
    if (!options?.task) await releaseCredits(prisma, input.userId, requestId,
      buildFailureDiagnostic(error, { stage: 'text_request' }));
    throw error;
  }
}
