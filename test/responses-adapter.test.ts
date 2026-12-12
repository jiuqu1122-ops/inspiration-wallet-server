import { describe, expect, it } from 'vitest';
import { buildResponsesBody } from '../src/modules/ai/responses-adapter.js';
import { AgentCompletionResponseAccumulator, buildAgentProviderRequestBody } from '../src/modules/ai/service.js';
import { extractChatTokenUsage } from '../src/modules/ai/chat-pricing.js';
import { resolveChatProtocol } from '../src/modules/ai/reasoning-effort.js';

const message = { type: 'message', content: [{ type: 'output_text', text: '已核对' }] };
const fn = { type: 'function_call', id: 'fc_internal', call_id: 'call_1', name: 'inspect', arguments: '{"key":"文"}' };
const response = {
  id: 'resp_A', object: 'response', model: 'fixture', status: 'completed', output: [message, fn],
  usage: { input_tokens: 17, output_tokens: 9, total_tokens: 26, input_tokens_details: { cached_tokens: 8 },
    output_tokens_details: { reasoning_tokens: 3 } },
};
const stream = (value: unknown) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';

describe('configured Responses upstream with stateless wallet history', () => {
  it('keeps protocol independent from model names and effort', () => {
    expect(resolveChatProtocol(null, {})).toBe('chat_completions');
    expect(resolveChatProtocol({ chatProtocol: 'responses' }, {})).toBe('responses');
    expect(resolveChatProtocol({ chatProtocol: 'responses' }, { chatProtocol: 'chat_completions' })).toBe('chat_completions');
    const messages = [{ role: 'user', content: 'test' }];
    expect(buildResponsesBody({ messages })).toEqual({ input: messages, store: false });
    expect(buildResponsesBody({ messages, reasoningEffort: 'none' })).toHaveProperty('reasoning.effort', 'none');
    expect(buildAgentProviderRequestBody({ messages, reasoningEffort: 'xhigh' })).toEqual({ messages, reasoning_effort: 'xhigh' });
  });

  it('converts multimodal messages, forced function choice and the next round without leaking internal IDs', () => {
    const body = buildResponsesBody({
      messages: [
        { role: 'system', content: 'host' },
        { role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==', detail: 'high' } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: fn.call_id, type: 'function', function: fn }] },
        { role: 'tool', tool_call_id: fn.call_id, content: 'verified' },
      ],
      tools: [{ type: 'function', function: { name: fn.name, parameters: { type: 'object' } } }],
      toolChoice: { type: 'function', function: { name: fn.name } }, reasoningEffort: 'ultra',
    });
    expect(body).toMatchObject({
      store: false, reasoning: { effort: 'ultra' },
      input: [
        { role: 'system', content: 'host' },
        { role: 'user', content: [{ type: 'input_text', text: 'check' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'high' }] },
        { type: 'function_call', call_id: fn.call_id, name: fn.name, arguments: fn.arguments },
        { type: 'function_call_output', call_id: fn.call_id, output: 'verified' },
      ],
      tools: [{ type: 'function', name: fn.name, strict: false, parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: fn.name },
    });
    expect(JSON.stringify(body)).not.toMatch(/fc_internal|reasoning_effort|stream_options|tool_calls/);
  });

  it('emits text and arguments once across fragmented deltas, done snapshots and final usage', () => {
    const a = new AgentCompletionResponseAccumulator('', 'responses');
    const wire = [
      { type: 'response.created', response: { id: response.id } },
      { type: 'response.output_text.delta', delta: '已核对' },
      { type: 'response.output_item.added', output_index: 1, item: { ...fn, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"key":' },
      { type: 'response.function_call_arguments.done', output_index: 1, arguments: fn.arguments },
      { type: 'response.output_item.done', output_index: 1, item: fn },
      { type: 'response.completed', response },
    ].map(stream).join('') + 'data: [DONE]\r\n\r\n';
    for (let i = 0; i < wire.length; i += 3) a.push(wire.slice(i, i + 3));
    expect(a.isDone()).toBe(true);
    const result = a.finish();
    expect(result).toMatchObject({ choices: [{ finish_reason: 'tool_calls', message: {
      content: '已核对', tool_calls: [{ id: 'call_1', function: { name: fn.name, arguments: fn.arguments } }],
    } }] });
    expect(extractChatTokenUsage(result)).toMatchObject({ inputTokens: 17n, outputTokens: 9n, cachedInputTokens: 8n });
    const events = a.drainEvents();
    expect(events.filter(e => e.type === 'tool_call.delta').map(e => e.payload.argumentsDelta).join('')).toBe(fn.arguments);
    for (const type of ['text.delta', 'model.finish', 'usage']) expect(events.filter(e => e.type === type)).toHaveLength(1);
    const b = new AgentCompletionResponseAccumulator('application/json', 'responses');
    b.push(JSON.stringify(response));
    expect(b.finish()).toEqual(result);
  });

  it('does not acknowledge a dropped stream, changed prefix, duplicate call or unfinished tool', () => {
    for (const tail of ['data: [DONE]\n\n', '', stream({ type: 'response.failed' }),
      stream({ type: 'response.completed', response: { ...response, output: [message, fn, fn] } }),
      stream({ type: 'response.incomplete', response: { ...response, status: 'incomplete' } }),
      stream({ type: 'response.completed', response: { ...response, output: [fn] } })]) {
      const a = new AgentCompletionResponseAccumulator('text/event-stream', 'responses');
      expect(() => {
        a.push(stream({ type: 'response.output_text.delta', delta: '已' }) + tail);
        a.finish();
      }).toThrow();
    }
  });
});
