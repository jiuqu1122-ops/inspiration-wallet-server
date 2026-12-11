import { describe, expect, it, vi } from 'vitest';
import {
  drainAgentCompletionStreamAfterDone,
  AgentUpstreamTimeoutError,
  buildAgentModelCandidates,
  buildSingleProviderAgentRetryModels,
  AgentCompletionResponseAccumulator,
  AgentCompletionSseParser,
  isAgentAmbiguousUpstreamStatus,
  isAgentProtocolFallbackStatus,
  isAgentProviderFallbackStatus,
  isAgentProviderRetryStatus,
  canFallbackToNextAgentProvider,
  canRetrySingleAgentProvider,
  canTryAlternativeAgentModel,
  isDefaultAgentModelSentinel,
  isLikelyAgentTextModel,
  usageModelBindingKeyForAgentContext,
  listInspirationProviders,
  looksLikeAgentSsePayload,
  getAgentRequestCredits,
  parseAgentCompletionResponseText,
  parseImageAnalysisResponsePayloads,
  providerSupportsInspirationAnalysis,
  resolveConfiguredAgentModel,
  sanitizeAgentUpstreamDetail,
} from '../src/modules/ai/service.js';
import {
  isFixedCanvasLlmUsageContext,
  resolveAgentUsageContext,
} from '../src/modules/ai/usage-context.js';

describe('Agent usage context billing policy', () => {
  it.each(['canvas_text_agent', 'prompt_optimization', 'workflow'])(
    'treats %s as fixed-price canvas LLM usage',
    usageContext => {
      expect(isFixedCanvasLlmUsageContext(usageContext)).toBe(true);
    },
  );

  it('keeps ordinary chat outside fixed-price canvas LLM usage', () => {
    expect(isFixedCanvasLlmUsageContext('chat')).toBe(false);
  });

  it('infers fixed canvas contexts for legacy requests without a context', () => {
    expect(resolveAgentUsageContext(undefined, 'canvas_text_agent_legacy')).toBe('canvas_text_agent');
    expect(resolveAgentUsageContext(undefined, 'workflow-planner-api-legacy')).toBe('workflow');
    expect(resolveAgentUsageContext(undefined, 'workflow-planner-model-fallback-legacy')).toBe('workflow');
  });

  it('lets a known internal request id correct a stale explicit chat context', () => {
    expect(resolveAgentUsageContext('chat', 'workflow-planner-api-legacy')).toBe('workflow');
  });

  it('does not infer fixed billing for an ordinary chat request id', () => {
    expect(resolveAgentUsageContext(undefined, 'chat-request-legacy')).toBe('chat');
  });
});

describe('Agent provider fallback policy', () => {
  it('binds every fixed Canvas LLM context to CANVAS_TEXT', () => {
    expect(usageModelBindingKeyForAgentContext('canvas_text_agent')).toBe('CANVAS_TEXT');
    expect(usageModelBindingKeyForAgentContext('prompt_optimization')).toBe('CANVAS_TEXT');
    expect(usageModelBindingKeyForAgentContext('workflow')).toBe('CANVAS_TEXT');
    expect(usageModelBindingKeyForAgentContext('chat')).toBeNull();
  });

  it('keeps USELG LLM and Vision capabilities independent', () => {
    expect(providerSupportsInspirationAnalysis({
      capabilities: ['VISION'],
    })).toBe(true);
    expect(providerSupportsInspirationAnalysis({
      capabilities: ['LLM', 'VISION'],
    })).toBe(true);
    expect(providerSupportsInspirationAnalysis({
      capabilities: ['LLM'],
    })).toBe(false);
  });

  it('never falls back from Vision requests to an Agent-only channel', async () => {
    const findMany = vi.fn(async () => []);
    await expect(listInspirationProviders({ aiProviderChannel: { findMany } } as never)).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledOnce();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'ACTIVE', capabilities: { has: 'VISION' } },
    }));
  });

  it('charges ten server-side credits for each Agent request', () => {
    expect(getAgentRequestCredits()).toBe(10n);
  });

  it('uses the configured channel model for default model sentinels', () => {
    expect(isDefaultAgentModelSentinel(undefined)).toBe(true);
    expect(isDefaultAgentModelSentinel('unmind-agent')).toBe(true);
    expect(isDefaultAgentModelSentinel('recommended')).toBe(true);
    expect(isDefaultAgentModelSentinel('gpt-5.6-sol')).toBe(false);
  });

  it('keeps an explicitly selected model on every provider channel', () => {
    const primary = { defaultModel: 'primary-default' };
    const fallback = { defaultModel: 'fallback-default' };

    expect(resolveConfiguredAgentModel(primary, 'selected-model')).toBe('selected-model');
    expect(resolveConfiguredAgentModel(fallback, 'selected-model', true)).toBe('selected-model');
    expect(resolveConfiguredAgentModel({ defaultModel: null }, 'selected-model', true)).toBe('selected-model');
  });

  it('falls back for gateway failures and protocol-specific channel errors', () => {
    expect(isAgentProviderFallbackStatus(524)).toBe(false);
    expect(isAgentProviderFallbackStatus(504)).toBe(false);
    expect(isAgentProviderFallbackStatus(502)).toBe(true);
    expect(isAgentProviderFallbackStatus(429)).toBe(true);
    expect(isAgentProtocolFallbackStatus(404)).toBe(true);
    expect(isAgentProviderFallbackStatus(409)).toBe(false);
  });

  it('retries transient gateway errors without retrying protocol failures', () => {
    expect(isAgentProviderRetryStatus(504)).toBe(false);
    expect(isAgentProviderRetryStatus(524)).toBe(false);
    expect(isAgentProviderRetryStatus(503)).toBe(true);
    expect(isAgentProviderRetryStatus(429)).toBe(true);
    expect(isAgentProviderRetryStatus(400)).toBe(false);
    expect(isAgentProviderRetryStatus(401)).toBe(false);
  });

  it('treats HTTP 504 and 524 as ambiguous accepted-request timeouts', () => {
    expect(isAgentAmbiguousUpstreamStatus(504)).toBe(true);
    expect(isAgentAmbiguousUpstreamStatus(524)).toBe(true);
    expect(isAgentAmbiguousUpstreamStatus(503)).toBe(false);
  });

  it('never retries or fails over after an ambiguous upstream timeout', () => {
    for (const phase of ['first_response', 'stream_idle'] as const) {
      const error = new AgentUpstreamTimeoutError(phase, 300_000);
      expect(canRetrySingleAgentProvider(error)).toBe(false);
      expect(canTryAlternativeAgentModel(error)).toBe(false);
      expect(canFallbackToNextAgentProvider(error)).toBe(false);
    }
  });

  it('retries only confirmed before-connect transport failures', () => {
    expect(canRetrySingleAgentProvider(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'EAI_AGAIN' }) }))).toBe(true);
    expect(canRetrySingleAgentProvider(Object.assign(new Error(), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(canRetrySingleAgentProvider(new TypeError('unconfirmed transport'))).toBe(false);
    expect(canRetrySingleAgentProvider(Object.assign(new Error(), { code: 'ECONNRESET' }))).toBe(false);
  });

  it('does not switch models after the user explicitly selected one', () => {
    expect(buildAgentModelCandidates(
      { defaultModel: 'claude-sonnet-4-5' },
      'gemini-2.5-pro',
      [
        'gemini-3-pro-image-preview',
        'text-embedding-3-large',
        'gemini-2.5-flash',
        'claude-sonnet-4-5',
      ],
    )).toEqual(['gemini-2.5-pro']);
  });

  it('sorts discovered automatic models by numeric version and preserves equal-version order', () => {
    expect(buildAgentModelCandidates(
      { defaultModel: null },
      'auto',
      [
        'gpt-5.5',
        'gpt-image-2',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.4',
      ],
    )).toEqual([
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.4',
    ]);
  });

  it('uses the configured channel default for automatic requests without leaking to discovered GPT models', () => {
    expect(buildAgentModelCandidates(
      { defaultModel: 'grok-4.6' },
      'default',
      ['gpt-6-astra', 'gpt-5.6-terra', 'grok-4.6'],
    )).toEqual(['grok-4.6']);
  });

  it('retries only the configured model instead of unrelated models exposed by the same channel', () => {
    expect(buildSingleProviderAgentRetryModels(
      { defaultModel: 'gpt-5.6-sol' },
      'unmind-agent',
      ['gpt-5.6-sol', 'gpt-5.4', 'gemini-2.5-pro', 'gpt-image-2'],
      'gpt-5.6-sol',
      true,
    )).toEqual(['gpt-5.6-sol']);
  });

  it('filters non-Agent models discovered on a mixed-capability channel', () => {
    expect(isLikelyAgentTextModel('gpt-5.4')).toBe(true);
    expect(isLikelyAgentTextModel('qwen3-vl-plus')).toBe(true);
    expect(isLikelyAgentTextModel('gpt-image-2')).toBe(false);
    expect(isLikelyAgentTextModel('Xais Nano Pro_2K')).toBe(false);
    expect(isLikelyAgentTextModel('seedance-1.5-pro')).toBe(false);
    expect(isLikelyAgentTextModel('text-embedding-3-large')).toBe(false);
  });

  it('redacts credentials from upstream error details', () => {
    const detail = sanitizeAgentUpstreamDetail(
      'authorization=sk-secretvalue123456 token=eyJabc.def.ghi request timed out',
    );
    expect(detail).not.toContain('secretvalue');
    expect(detail).not.toContain('eyJabc');
    expect(detail).toContain('[REDACTED]');
  });

  it('redacts an inline image echoed by the upstream channel', () => {
    expect(sanitizeAgentUpstreamDetail('invalid image data:image/png;base64,c2VjcmV0LXJlZi1waWN0dXJl', true)).toBe(
      'invalid image [IMAGE DATA REDACTED]',
    );
  });

  it('aggregates streamed text into a regular chat completion', () => {
    const result = parseAgentCompletionResponseText([
      'data: {"id":"chat-1","model":"gpt-test","choices":[{"index":0,"delta":{"role":"assistant","content":"hello "},"finish_reason":null}]}',
      '',
      'data: {"id":"chat-1","model":"gpt-test","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
    ].join('\n')) as Record<string, unknown>;

    expect(result).toMatchObject({
      id: 'chat-1',
      model: 'gpt-test',
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'hello world' },
        finish_reason: 'stop',
      }],
    });
  });

  it('emits real deltas before completion and preserves stable tool slots across drifting indices', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'think', content: '你' } }] }) + '\n\n');
    const early = parser.drainEvents();
    expect(early.filter(event => event.type === 'text.delta').map(event => event.payload.text)).toEqual(['你', 'think']);
    expect(early.some(event => event.type === 'model.finish')).toBe(false);
    const events = [];
    for (const call of [
      { index: 0, id: 'tool-a', function: { name: 'inspect', arguments: '{"a":' } },
      { index: 1, id: 'tool-b', function: { name: 'read', arguments: '{"b":' } },
      { index: 9, id: 'tool-a', function: { arguments: 'true}' } },
      { index: 1, function: { arguments: 'false}' } },
    ]) {
      parser.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }) + '\n\n');
      events.push(...parser.drainEvents());
    }
    parser.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 3 } }) + '\n\ndata: [DONE]\n\n');
    parser.finish();
    events.push(...parser.drainEvents());
    const tools = events.filter(event => event.type === 'tool_call.delta');
    expect(tools.map(event => event.payload.blockIndex)).toEqual([2, 3, 2, 3]);
    expect(tools.map(event => event.payload.argumentsDelta)).toEqual(['{"a":', '{"b":', 'true}', 'false}']);
    expect(events.filter(event => event.type === 'model.finish')).toHaveLength(1);
    expect(events.filter(event => event.type === 'block.end')).toHaveLength(4);
  });

  it('never treats a trailing SSE business error as a successful partial completion', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] }) + '\n\n');
    expect(() => parser.push('data: ' + JSON.stringify({ error: { message: 'accepted stream failed' } }) + '\n\n')).toThrow('after upstream acceptance');
  });

  it('aggregates streamed tool call fragments', () => {
    const result = parseAgentCompletionResponseText([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"create_","arguments":"{\\"name\\":"}}]},"finish_reason":null}]}',
      '',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"node","arguments":"\\"concept\\"}"}}]},"finish_reason":"tool_calls"}]}',
      '',
      'data: [DONE]',
    ].join('\n')) as { choices: Array<Record<string, unknown>> };

    expect(result.choices[0]).toMatchObject({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'create_node', arguments: '{"name":"concept"}' },
        }],
      },
      finish_reason: 'tool_calls',
    });
  });

  it('parses SSE events split across arbitrary network chunks', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: {"choices":[{"index":0,"delta":{"content":"hel');
    parser.push('lo "},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,');
    parser.push('"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n');
    parser.push('data: [DONE]\n\n');
    expect(parser.finish()).toMatchObject({
      choices: [{ message: { content: 'hello world' }, finish_reason: 'stop' }],
    });
  });

  it('preserves structured object tool arguments in the final receipt and projected deltas', () => {
    const parser = new AgentCompletionSseParser();
    const args = { command: 'Write-Output "local fixture"', description: 'Check the generated HTML without changing it' };
    parser.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'object-call', function: { name: 'run_command', arguments: args } }],
    }, finish_reason: 'tool_calls' }], usage: { completion_tokens: 154 } }) + '\n\ndata: [DONE]\n\n');
    expect(parser.finish()).toMatchObject({ choices: [{ message: { tool_calls: [{
      id: 'object-call', function: { name: 'run_command', arguments: JSON.stringify(args) },
    }] }, finish_reason: 'tool_calls' }], usage: { completion_tokens: 154 } });
    expect(parser.drainEvents().filter(event => event.type === 'tool_call.delta')
      .map(event => event.payload.argumentsDelta).join('')).toBe(JSON.stringify(args));
  });

  it('does not concatenate repeated object snapshots or their identical string echoes', () => {
    const parser = new AgentCompletionSseParser();
    const args = { command: 'Write-Output "fixture"', description: 'Read-only check' };
    const push = (argumentsValue: unknown) => parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
      tool_calls: [{ index: 0, id: 'snapshot-call', function: { name: 'run_command', arguments: argumentsValue } }],
    } }] }) + '\n\n');
    push(args);
    push(args);
    push('');
    push(JSON.stringify(args));
    parser.push('data: [DONE]\n\n');
    expect(parser.finish()).toMatchObject({ choices: [{ message: { tool_calls: [{
      function: { name: 'run_command', arguments: JSON.stringify(args) },
    }] } }] });
    expect(parser.drainEvents().filter(event => event.type === 'tool_call.delta')
      .map(event => event.payload.argumentsDelta).join('')).toBe(JSON.stringify(args));
  });

  it('allows a structured snapshot to finish the exact argument prefix already projected', () => {
    const parser = new AgentCompletionSseParser();
    const args = { command: 'Write-Output "fixture"', description: 'Read-only check' };
    for (const argumentsValue of ['{"command":', args]) {
      parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
        tool_calls: [{ index: 0, id: 'prefix-call', function: { name: 'run_command', arguments: argumentsValue } }],
      } }] }) + '\n\n');
    }
    parser.push('data: [DONE]\n\n');
    expect(parser.finish()).toMatchObject({ choices: [{ message: { tool_calls: [{
      function: { arguments: JSON.stringify(args) },
    }] } }] });
    expect(parser.drainEvents().filter(event => event.type === 'tool_call.delta')
      .map(event => event.payload.argumentsDelta)).toEqual(['{"command":', JSON.stringify(args).slice(11)]);
  });

  it.each(['different text fragment', { command: 'different command' }])(
    'rejects conflicting data after a complete structured argument snapshot: %j', (continuation) => {
      const parser = new AgentCompletionSseParser();
      const push = (args: unknown) => parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
        tool_calls: [{ index: 0, id: 'conflict-call', function: { name: 'run_command', arguments: args } }],
      } }] }) + '\n\n');
      push({ command: 'Write-Output "fixture"' });
      expect(() => push(continuation)).toThrow('structured tool arguments');
    },
  );

  it('rejects a structured snapshot which changes an already projected argument prefix', () => {
    const parser = new AgentCompletionSseParser();
    const push = (args: unknown) => parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
      tool_calls: [{ index: 0, id: 'changed-prefix', function: { name: 'run_command', arguments: args } }],
    } }] }) + '\n\n');
    push('{"command":"first');
    expect(() => push({ command: 'second' })).toThrow('structured tool arguments');
  });

  it.each([undefined, null, [], ['not', 'an', 'object'], 42, true])(
    'does not manufacture object arguments for an unsupported wire value: %j', (args) => {
      const parser = new AgentCompletionSseParser();
      parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
        tool_calls: [{ index: 0, id: 'invalid-value', function: { name: 'run_command', arguments: args } }],
      }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
      expect(parser.finish()).toMatchObject({ choices: [{ message: { tool_calls: [{
        function: { arguments: '' },
      }] } }] });
    },
  );

  it('keeps explicitly empty object arguments distinct from missing or invalid values', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: ' + JSON.stringify({ choices: [{ delta: {
      tool_calls: [{ index: 0, id: 'empty-object', function: { name: 'load_workspace_dependencies', arguments: {} } }],
    }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
    expect(parser.finish()).toMatchObject({ choices: [{ message: { tool_calls: [{
      function: { arguments: '{}' },
    }] } }] });
  });

  it('normalizes structured JSON reply arguments before projection without changing other provider fields', () => {
    const accumulator = new AgentCompletionResponseAccumulator('application/json');
    const args = { file_path: 'fixture.html', content: '<svg></svg>', options: { z: 2, a: 1 }, values: [null, 3] };
    const response = { id: 'json-object', model: 'fixture', extra: { untouched: true }, choices: [{
      index: 0, message: { role: 'assistant', content: '', annotations: ['preserve'], tool_calls: [{
        id: 'write-call', type: 'function', function: { name: 'write', arguments: args },
      }] }, finish_reason: 'tool_calls',
    }] };
    accumulator.push(JSON.stringify(response));
    expect(accumulator.finish()).toEqual({ ...response, choices: [{ ...response.choices[0], message: {
      ...response.choices[0]!.message, tool_calls: [{ id: 'write-call', type: 'function',
        function: { name: 'write', arguments: JSON.stringify(args) } }],
    } }] });
    expect(accumulator.drainEvents().filter(event => event.type === 'tool_call.delta')
      .map(event => event.payload.argumentsDelta).join('')).toBe(JSON.stringify(args));
    expect(response.choices[0]!.message.tool_calls[0]!.function.arguments).toEqual(args);
  });

  it('counts distinct tool IDs across drifting, omitted and interleaved stream indices', () => {
    const parser = new AgentCompletionSseParser();
    const push = (index: number | undefined, id: string | undefined, args: string, name?: string) => {
      const tool = { index, id, function: { name, arguments: args } };
      parser.push('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [tool] } }] }) + '\n\n');
    };
    push(0, 'other', '{"other":', 'inspect');
    push(1, 'sample', '{"sample":"', 'inspect');
    for (let index = 2; index < 90; index += 1) push(index, 'sample', 'x');
    push(89, undefined, 'y');
    push(undefined, 'other', 'true}');
    push(undefined, 'sample', '"}');
    for (let i = 2; i < 259; i += 1) push(i, 'independent-' + i, '{}', 'inspect');
    parser.push('data: [DONE]\n\n');
    const result = parser.finish() as { choices: { message: { tool_calls: { id: string; function: { arguments: string } }[] } }[] };
    const calls = result.choices[0].message.tool_calls;
    expect(calls).toHaveLength(259);
    expect(calls[0]).toMatchObject({ id: 'other', function: { arguments: '{"other":true}' } });
    expect(calls[1]).toMatchObject({ id: 'sample', function: { arguments: JSON.stringify({ sample: 'x'.repeat(88) + 'y' }) } });
    expect(new Set(calls.map(call => call.id)).size).toBe(calls.length);
  });

  it('parses multiple SSE events delivered in one network chunk', () => {
    const parser = new AgentCompletionSseParser();
    parser.push([
      'data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":null}]}',
      '',
      'data: {"choices":[{"index":0,"delta":{"content":"b"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'));
    expect(parser.finish()).toMatchObject({
      choices: [{ message: { content: 'ab' }, finish_reason: 'stop' }],
    });
  });

  it('marks a stream complete as soon as DONE arrives without a trailing separator', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]');
    expect(parser.isDone()).toBe(true);
    expect(parser.finish()).toMatchObject({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    });
  });

  it('drains a completed SSE response through EOF without cancelling it', async () => {
    const encoder = new TextEncoder();
    let cancelCount = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoder.encode(
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ));
      },
      cancel() {
        cancelCount += 1;
      },
    });
    const reader = stream.getReader();
    const first = await reader.read();
    const accumulator = new AgentCompletionResponseAccumulator('text/event-stream');
    accumulator.push(new TextDecoder().decode(first.value));

    expect(accumulator.isDone()).toBe(true);
    const draining = drainAgentCompletionStreamAfterDone(reader, 50);
    streamController?.close();
    await expect(draining).resolves.toBe('eof');
    expect(cancelCount).toBe(0);
    expect(accumulator.finish()).toMatchObject({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    });
  });

  it('cancels a completed SSE response only after the close grace expires', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      let cancelReason: unknown;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ));
        },
        cancel(reason) {
          cancelReason = reason;
        },
      });
      const reader = stream.getReader();
      const first = await reader.read();
      const accumulator = new AgentCompletionResponseAccumulator('text/event-stream');
      accumulator.push(new TextDecoder().decode(first.value));

      expect(accumulator.isDone()).toBe(true);
      const draining = drainAgentCompletionStreamAfterDone(reader, 50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(draining).resolves.toBe('timeout');
      expect(cancelReason).toBeInstanceOf(Error);
      expect(accumulator.finish()).toMatchObject({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('detects SSE payloads when an upstream sends the wrong content type', () => {
    expect(looksLikeAgentSsePayload('data: {"choices":[]}\n\n')).toBe(true);
    expect(looksLikeAgentSsePayload(': keep-alive\n\n')).toBe(true);
    expect(looksLikeAgentSsePayload('{"data":{"value":"ok"}}')).toBe(false);

    const accumulator = new AgentCompletionResponseAccumulator('application/json');
    accumulator.push('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
    accumulator.push('data: [DONE]');
    expect(accumulator.isDone()).toBe(true);
    expect(accumulator.finish()).toMatchObject({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    });
  });

  it('does not parse tool arguments until all SSE fragments are aggregated', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"canvas_","arguments":"{\\"x\\":"}}]},"finish_reason":null}]}\n\n');
    parser.push('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"add","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    const result = parser.finish() as { choices: Array<{ message: { tool_calls: unknown[] } }> };
    expect(result.choices[0]?.message.tool_calls).toEqual([{
      id: 'call_a',
      type: 'function',
      function: { name: 'canvas_add', arguments: '{"x":1}' },
    }]);
  });

  it('rejects an interrupted stream without DONE or a finish reason', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n');
    expect(() => parser.finish()).toThrow('ended unexpectedly');
  });

  it('keeps non-streaming JSON responses compatible', () => {
    const value = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };
    expect(parseAgentCompletionResponseText(JSON.stringify(value))).toEqual(value);

    const accumulator = new AgentCompletionResponseAccumulator('application/json');
    accumulator.push('{"choices":[{"message":{"content":');
    accumulator.push('"ok"},"finish_reason":"stop"}]}');
    expect(accumulator.isDone()).toBe(false);
    expect(accumulator.finish()).toEqual(value);
  });
});

describe('image analysis response compatibility', () => {
  it('recovers JSON from reasoning_content when content is empty', () => {
    const payloads = parseImageAnalysisResponsePayloads({
      choices: [{
        message: {
          content: '',
          reasoning_content: 'analysis complete\n```json\n{"tags":[{"name":"桌面音响","category":"产品类别","confidence":0.9}]}\n```',
        },
      }],
    });

    expect(payloads).toContainEqual({
      tags: [{ name: '桌面音响', category: '产品类别', confidence: 0.9 }],
    });
  });

  it('accepts object content and JSON surrounded by explanatory text', () => {
    expect(parseImageAnalysisResponsePayloads({
      choices: [{ message: { content: { tags: [{ name: '金属', category: '材质', confidence: 0.8 }] } } }],
    })).toContainEqual({ tags: [{ name: '金属', category: '材质', confidence: 0.8 }] });

    expect(parseImageAnalysisResponsePayloads({
      choices: [{ text: 'Result follows: {"colors":["黑色"],"style":["工业风"]} done.' }],
    })).toContainEqual({ colors: ['黑色'], style: ['工业风'] });
  });

  it('preserves streamed reasoning_content for the analysis fallback parser', () => {
    const parser = new AgentCompletionSseParser();
    parser.push('data: {"choices":[{"index":0,"delta":{"reasoning_content":"{\\"colors\\":[\\"银色\\"],"},"finish_reason":null}]}\n\n');
    parser.push('data: {"choices":[{"index":0,"delta":{"reasoning_content":"\\"style\\":[\\"极简主义\\"]}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    const payloads = parseImageAnalysisResponsePayloads(parser.finish());
    expect(payloads).toContainEqual({ colors: ['银色'], style: ['极简主义'] });
  });
});
