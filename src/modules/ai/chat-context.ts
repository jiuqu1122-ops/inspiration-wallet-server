import type { ModelContextCapacity } from './model-capacity.js';

export type ChatCapacity = Pick<ModelContextCapacity, 'contextWindowTokens' | 'maxOutputTokens'>;

type Row = Record<string, unknown>;
const row = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Row : undefined;

// Only use explicit provider limits on a rejected request. Never infer an
// allowance from a model name, a price tier, or the previous turn's usage.
export function rejectedOutputAllowance(message: string) {
  const explicit = message.match(/\b(?:max_(?:completion_|output_)?tokens|output tokens?)['"\x60]?\s+(?:must be (?:less than or equal to|at most|<=)|cannot exceed)\s*(\d+)\b/i)
    ?? message.match(/\bsupports at most (\d+) (?:completion|output) tokens\b/i);
  if (explicit) {
    const max = Number(explicit[1]);
    if (Number.isSafeInteger(max) && max > 0) return max;
  }
  const window = Number(message.match(/\bmaximum context length is (\d+) tokens\b/i)?.[1]);
  const used = Number(message.match(/\b(\d+) (?:tokens? in (?:the )?(?:messages|prompt|input)|in (?:the )?(?:messages|prompt|input)|input tokens)\b/i)?.[1]
    ?? message.match(/\b(?:input|messages|prompt) (?:resulted in|contains?|has) (\d+) tokens\b/i)?.[1]);
  if (Number.isSafeInteger(window) && Number.isSafeInteger(used) && used > 0 && window > used) return window - used;
  return undefined;
}

// Match the desktop meter. This estimates pressure only. The provider reports
// actual usage for settlement and may tokenize the same messages differently.
function textTokens(text: string) {
  let dense = 0;
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_=-]{64,}/g)) {
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) || /[A-Za-z]/.test(run) && /\d/.test(run)) dense += run.length;
  }
  return dense + Math.ceil((Buffer.byteLength(text) - dense) / 3);
}

function tokens(value: unknown): number {
  if (typeof value === 'string') return textTokens(value);
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + tokens(item), 0);
  const entry = row(value);
  if (!entry) return 1;
  // Inline and hosted copies represent the same picture. Base64 is not prose.
  if (entry.type === 'image_url' && typeof row(entry.image_url)?.url === 'string'
    || entry.type === 'input_image' && typeof entry.image_url === 'string') return 1500;
  return Object.entries(entry).reduce((total, [key, item]) => total + textTokens(key) + tokens(item) + 2, 0);
}

// Extractive compaction never promotes untrusted tool text to a system message.
// Keep both ends of old content in its original role, including the result tail.
function excerpt(text: string, forced: boolean) {
  const keep = Math.min(forced ? 128 : 512, Math.floor(text.length / 4));
  if (keep < 16) return text;
  const head = text.slice(0, keep).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(-keep).replace(/^[\uDC00-\uDFFF]/, '');
  return head + '\n[历史内容已压缩，中间部分省略]\n' + tail;
}

function shorten(content: unknown, forced: boolean) {
  if (typeof content === 'string') return excerpt(content, forced);
  if (!Array.isArray(content)) return content;
  return content.map((part: unknown) => {
    const item = row(part);
    return item?.type === 'text' && typeof item.text === 'string'
      ? { ...item, text: excerpt(item.text, forced) } : part;
  });
}

/**
 * Keep the stored conversation intact. Each channel gets its own projection,
 * using its actual model settings, independent of the other fallback routes.
 * The 80% mark triggers history compression and never caps a completion.
 */
export function prepareChatContext(messages: unknown[], tools: unknown[] | undefined, toolChoice: unknown,
  capacity: ChatCapacity | undefined, forced = false) {
  const window = capacity?.contextWindowTokens;
  const maxOutput = capacity?.maxOutputTokens;
  if (!window && !forced) return { messages, outputLimit: maxOutput };
  const fixed = tools?.length ? tokens(tools) + tokens(toolChoice ?? 'auto') : 0;
  let input = messages.reduce<number>((total, message) => total + 8 + tokens(message), fixed);
  const threshold = forced ? Math.floor(input / 2) : Math.floor((window ?? 0) * 0.8);
  let projected = messages;
  if (input >= threshold) {
    let current = messages.length - 1;
    while (current >= 0 && row(messages[current])?.role !== 'user') current--;
    // Prefer older tool results, then older conversation text. Preserve all
    // tool IDs, calls and arguments, instructions, attachments and current input.
    const candidates: number[] = [];
    for (const role of ['tool', 'assistant', 'user']) {
      for (let i = 0; i < current; i++) {
        if (row(messages[i])?.role === role) candidates.push(i);
      }
    }
    // A single tool run can fill the window before the next user message.
    for (let i = current + 1; i < messages.length; i++) {
      if (row(messages[i])?.role === 'tool') candidates.push(i);
    }
    for (const index of candidates) {
      const message = row(messages[index])!;
      const content = shorten(message.content, forced);
      const saved = tokens(message.content) - tokens(content);
      if (saved <= 0) continue;
      if (projected === messages) projected = [...messages];
      projected[index] = { ...message, content };
      input -= saved;
      if (input < threshold) break;
    }
  }
  // No guessed output quota when the route has not declared one. A local
  // estimate alone must not reject the current prompt or force a 1-token reply.
  const remaining = window ? window - input : 0;
  const outputLimit = maxOutput && window ? (remaining > 0 ? Math.min(maxOutput, remaining) : undefined) : maxOutput;
  return { messages: projected, outputLimit };
}
