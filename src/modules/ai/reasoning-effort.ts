import { z } from 'zod';

// These are literal upstream values. Omission means the provider chooses. "none" is an explicit selection.
export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export const reasoningEffortSchema = z.enum(reasoningEfforts);
export type ReasoningEffort = typeof reasoningEfforts[number];
export const chatProtocolSchema = z.enum(['chat_completions', 'responses']);
export type ChatProtocol = z.infer<typeof chatProtocolSchema>;
const effortList = z.array(reasoningEffortSchema).max(reasoningEfforts.length);
type Settings = { supportedReasoningEfforts?: ReasoningEffort[]; defaultReasoningEffort?: ReasoningEffort };

export function normalizeReasoningSettings(source: Record<string, unknown>): Settings {
  const settings: Settings = {};
  if (source.supportedReasoningEfforts !== undefined) {
    const parsed = effortList.safeParse(source.supportedReasoningEfforts);
    if (!parsed.success) throw new Error('推理强度列表包含无效档位');
    settings.supportedReasoningEfforts = reasoningEfforts.filter(value => parsed.data.includes(value));
  }
  if (source.defaultReasoningEffort !== undefined) {
    const selected = reasoningEffortSchema.safeParse(source.defaultReasoningEffort);
    if (!selected.success || !settings.supportedReasoningEfforts?.includes(selected.data)) {
      throw new Error('默认推理强度必须是已勾选的档位');
    }
    settings.defaultReasoningEffort = selected.data;
  }
  return settings;
}

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

export function resolveChatProtocol(capabilities: unknown, override: unknown): ChatProtocol {
  return chatProtocolSchema.safeParse(record(override).chatProtocol).data
    ?? chatProtocolSchema.safeParse(record(capabilities).chatProtocol).data ?? 'chat_completions';
}

/** Only an explicit canonical allowlist enables the control. A fallback route can narrow it, never expand it. */
export function chatModelSettings(capabilities: unknown, overrides: unknown[]): Settings & { supportsVision?: boolean } {
  if (!overrides.length) return {};
  const common = record(capabilities);
  const routes = overrides.map(record);
  const allowed = effortList.safeParse(common.supportedReasoningEfforts);
  const restrictions = routes.filter(route => route.supportedReasoningEfforts !== undefined)
    .map(route => effortList.safeParse(route.supportedReasoningEfforts).data ?? []);
  const enabled = reasoningEfforts.filter(value => allowed.data?.includes(value) && restrictions.every(list => list.includes(value)));
  const selected = enabled.find(value => value === common.defaultReasoningEffort);
  const vision = routes.map(route => common.supportsVision === false ? false : route.supportsVision ?? common.supportsVision);
  const supportsVision = vision.includes(false) ? false : vision.every(value => value === true) ? true : undefined;
  return {
    ...(enabled.length && { supportedReasoningEfforts: enabled }),
    ...(selected && { defaultReasoningEffort: selected }),
    ...(supportsVision !== undefined && { supportsVision }),
  };
}
