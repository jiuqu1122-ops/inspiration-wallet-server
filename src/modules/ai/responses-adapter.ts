import type { ReasoningEffort } from './reasoning-effort.js';

type Row = Record<string, unknown>;

function fail(): never {
  // Never put request content, arguments or raw provider output in diagnostics.
  throw new Error('Invalid or incomplete Responses protocol payload');
}
function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : fail();
}
function string(value: unknown) {
  return typeof value === 'string' ? value : fail();
}
function args(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(row(value));
}

function inputItems(value: unknown): Row[] {
  const message = row(value);
  const { role, content } = message;
  if (role === 'tool') return [{
    type: 'function_call_output', call_id: string(message.tool_call_id), output: string(content),
  }];
  if (role !== 'user' && role !== 'system' && role !== 'developer' && role !== 'assistant') fail();
  const items: Row[] = [];
  if (content != null && content !== '') {
    items.push({ role, content: Array.isArray(content) ? content.map(part => {
      const block = row(part);
      if (block.type === 'text') return { type: 'input_text', text: string(block.text) };
      if (block.type === 'image_url' && role === 'user') {
        const image = row(block.image_url);
        return { type: 'input_image', image_url: string(image.url), detail: image.detail ?? 'auto' };
      }
      return fail();
    }) : string(content) });
  }
  if (role === 'assistant' && Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      const call = row(raw);
      const fn = row(call.function);
      items.push({ type: 'function_call', call_id: string(call.id), name: string(fn.name), arguments: args(fn.arguments) });
    }
  }
  if (!items.length) fail();
  return items;
}

// Stateless continuation. Only the wallet's admitted history crosses the boundary.
// Do not forward request IDs, previous_response_id, provider-managed tools or custom headers.
export function buildResponsesBody(input: {
  messages: unknown[];
  outputLimit?: number | undefined;
  tools?: unknown[] | undefined;
  toolChoice?: unknown;
  reasoningEffort?: ReasoningEffort | undefined;
}) {
  const choice = input.toolChoice ?? 'auto';
  return {
    input: input.messages.flatMap(inputItems),
    store: false,
    ...(input.outputLimit !== undefined && { max_output_tokens: input.outputLimit }),
    ...(input.reasoningEffort !== undefined && { reasoning: { effort: input.reasoningEffort } }),
    ...(input.tools?.length && {
      tools: input.tools.map(raw => {
        const tool = row(raw);
        if (tool.type !== 'function') fail();
        const fn = row(tool.function);
        // Chat function schemas are non-strict unless explicitly opted in.
        return { type: 'function', name: string(fn.name), description: fn.description,
          parameters: fn.parameters, strict: fn.strict === true };
      }),
      tool_choice: typeof choice === 'string' ? choice : { type: 'function', name: string(row(row(choice).function).name) },
    }),
  };
}

function projectUsage(raw: unknown) {
  const usage = row(raw);
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    prompt_tokens_details: usage.input_tokens_details,
    completion_tokens_details: usage.output_tokens_details,
  };
}

type Output = { content: string; refusal: string };
function messageOutput(item: Row): Output {
  const result = { content: '', refusal: '' };
  if (!Array.isArray(item.content)) fail();
  for (const part of item.content.map(row)) {
    if (part.type === 'output_text') result.content += string(part.text);
    else if (part.type === 'refusal') result.refusal += string(part.refusal);
    else fail();
  }
  return result;
}

// The same Chat projection feeds the stream, final receipt, tool loop and pricing.
// Item IDs (fc_...) are transport identifiers. Only call_id pairs a call with its output.
export class ResponsesProjection {
  private text: Output = { content: '', refusal: '' };
  private readonly functions = new Map<number, { id: string; name: string; arguments: string }>();
  private responseId = '';
  done = false;

  private functionDelta(index: number, item: Row, snapshot: boolean) {
    if (!Number.isSafeInteger(index) || index < 0) fail();
    const current = this.functions.get(index) ?? { id: '', name: '', arguments: '' };
    const id = item.call_id == null ? current.id : string(item.call_id);
    const name = item.name == null ? current.name : string(item.name);
    if ((current.id && id !== current.id) || (current.name && name !== current.name)) fail();
    const value = args(item.arguments ?? '');
    if (snapshot && !value.startsWith(current.arguments)) fail();
    const fragment = snapshot ? value.slice(current.arguments.length) : value;
    this.functions.set(index, { id, name, arguments: current.arguments + fragment });
    return { index, type: 'function', id, function: { name, arguments: fragment } };
  }

  accept(raw: unknown): Row | undefined {
    if (this.done) fail();
    const event = row(raw);
    const kind = event.type;
    if (event.error || kind === 'error' || kind === 'response.failed' || kind === 'response.cancelled') fail();
    const delta = (fields: Row) => ({ choices: [{ index: 0, delta: fields }] });
    if (kind === 'response.output_text.delta' || kind === 'response.refusal.delta') {
      const key = kind === 'response.refusal.delta' ? 'refusal' : 'content';
      const text = string(event.delta);
      this.text[key] += text;
      return delta({ [key]: text });
    }
    if (kind === 'response.output_item.added' || kind === 'response.output_item.done') {
      const item = row(event.item);
      if (item.type === 'function_call') {
        return delta({ tool_calls: [this.functionDelta(event.output_index as number, item, true)] });
      }
      return;
    }
    if (kind === 'response.function_call_arguments.delta' || kind === 'response.function_call_arguments.done') {
      const snapshot = kind === 'response.function_call_arguments.done';
      return delta({ tool_calls: [this.functionDelta(event.output_index as number,
        { arguments: snapshot ? event.arguments : string(event.delta) }, snapshot)] });
    }
    const response = event.response == null ? event : row(event.response);
    if (event.response || event.object === 'response') {
      if (response.id) {
        if (this.responseId && response.id !== this.responseId) fail();
        this.responseId = string(response.id);
      }
    }
    if (kind !== 'response.completed' && kind !== 'response.incomplete' && event.object !== 'response') return;
    const incomplete = response.status === 'incomplete' || kind === 'response.incomplete';
    if (response.error || !Array.isArray(response.output)
      || (!incomplete && response.status !== 'completed' && !(kind === 'response.completed' && !response.status))) fail();
    const final = { content: '', refusal: '' };
    const toolCalls = [];
    const ids = new Set<string>();
    for (const [index, item] of response.output.map(row).entries()) {
      if (item.type === 'message') {
        const text = messageOutput(item);
        final.content += text.content;
        final.refusal += text.refusal;
      } else if (item.type === 'function_call') {
        if (incomplete || (item.status && item.status !== 'completed') || !item.call_id || !item.name
          || ids.has(string(item.call_id)) || item.arguments == null) fail();
        ids.add(string(item.call_id));
        toolCalls.push(this.functionDelta(index, item, true));
      } else if (item.type !== 'reasoning') fail();
    }
    if (this.functions.size !== toolCalls.length || !final.content.startsWith(this.text.content)
      || !final.refusal.startsWith(this.text.refusal) || (!final.content && !final.refusal && !toolCalls.length && !incomplete)) fail();
    this.done = true;
    return {
      id: response.id, model: response.model, created: response.created_at, service_tier: response.service_tier,
      ...(response.usage != null && { usage: projectUsage(response.usage) }),
      choices: [{ index: 0, delta: {
        role: 'assistant', content: final.content.slice(this.text.content.length),
        refusal: final.refusal.slice(this.text.refusal.length), tool_calls: toolCalls,
      }, finish_reason: incomplete ? 'length' : toolCalls.length ? 'tool_calls' : 'stop' }],
    };
  }
}
