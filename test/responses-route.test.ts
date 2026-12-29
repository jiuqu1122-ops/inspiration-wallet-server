import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { executeWalletAgentChat } from '../src/modules/ai/service.js';
import { sanitizeTaskError } from '../src/modules/ai/task-service.js';
import { buildFailureDiagnostic } from '../src/modules/ai/failure-diagnostic.js';
import type { ChatProtocol } from '../src/modules/ai/reasoning-effort.js';
import { creditDecimal } from '../src/modules/wallets/credit-amount.js';

vi.mock('../src/modules/ai/catalog-seed.js', () => ({ ensureAiCatalogSeeded: vi.fn(async () => true) }));
afterEach(() => { vi.unstubAllGlobals(); });

const encryptedSecrets = encryptProviderSecrets({ apiKey: 'fixture-only', headers: {} });
const input = {
  userId: 'user', clientRequestId: 'wallet-protocol', model: 'selected-model', usageContext: 'chat',
  messages: [
    { role: 'user', content: 'Inspect this output.' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function',
      function: { name: 'read_image', arguments: '{"file_path":"layout.png"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'image inspected' },
  ],
  tools: [{ type: 'function', function: { name: 'read_image', parameters: { type: 'object' } } }],
};

// Exercise the actual catalog selection, protocol conversion, streaming and billing.
// The transaction holds only this test's single request and fetch never touches a socket.
function fixture(protocol: ChatProtocol, reply: (index: number) => Response) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return reply(calls.length);
  }));
  const routes = ['primary', 'backup'].map((name, priority) => ({
    id: name, canonicalModelId: 'canonical', channelId: name, upstreamModelId: 'upstream-' + name,
    provider: 'OPENAI_COMPATIBLE', priority, enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY',
    // Route overrides take precedence over the model-wide protocol. Only a
    // confirmed refusal may move the request to the other configured route.
    capabilitiesOverride: priority ? {} : { chatProtocol: protocol },
    channel: { id: name, name, baseUrl: 'https://1.1.1.1/' + name, encryptedSecrets,
      kind: 'OPENAI_COMPATIBLE', capabilities: ['LLM'], status: 'ACTIVE' },
  }));
  const model = {
    id: 'canonical', canonicalModelKey: input.model, displayName: 'fixture', modality: 'chat', billingType: 'request',
    status: 'PUBLISHED', enabled: true, visible: true, routingMode: 'MANAGED', defaultRouteId: 'primary', routes,
    capabilities: { chatProtocol: protocol === 'responses' ? 'chat_completions' : 'responses',
      supportedReasoningEfforts: ['none', 'high', 'max', 'ultra'], defaultReasoningEffort: 'high' },
  };
  let request: Record<string, unknown> | null = null;
  const ledger: string[] = [];
  const wallet = { availableCredits: creditDecimal(100) };
  const tx = {
    aiRequest: {
      findUnique: async () => request,
      findFirst: async () => request,
      create: async ({ data }: { data: Record<string, unknown> }) =>
        (request = { ...data, id: 'request', chargedCredits: creditDecimal(0) }),
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        if (!request || request.status !== 'RESERVED') return { count: 0 };
        Object.assign(request, data);
        return { count: 1 };
      },
    },
    wallet: { updateMany: async () => ({ count: 1 }), findUniqueOrThrow: async () => wallet, update: async () => wallet },
    walletLedger: { create: async ({ data }: { data: { type: string } }) => ledger.push(data.type) },
    aiBillingSettlement: { create: vi.fn(async () => ({})) },
  };
  const prisma = {
    aiPricingConfig: { findUnique: async () => null }, userMembership: { findFirst: async () => null },
    aiModel: { findUnique: async () => model },
    aiModelPricing: { findUnique: async () => ({ currentVersion: {
      id: 'price', version: 1, publishedAt: new Date(0), pricing: { billingType: 'request', creditsPerRequest: '3' },
    } }) },
    $transaction: async (run: (args: typeof tx) => unknown) => run(tx),
  } as unknown as PrismaClient;
  return { calls, prisma, ledger, model, getRequest: () => request, settle: tx.aiBillingSettlement.create };
}

const stream = (...events: unknown[]) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  { headers: { 'content-type': 'text/event-stream' } });
const completed = {
  type: 'response.completed', response: { id: 'resp_A', status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Checked' }] }],
    usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18, output_tokens_details: { reasoning_tokens: 2 } },
  },
};
const delta = { type: 'response.output_text.delta', delta: 'Check' };
const chat = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'Checked' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } });

describe('wallet chat over configured provider protocols', () => {
  it.each(['responses', 'chat_completions'] as const)('sets a bounded output ceiling for %s with no model-name checks', async protocol => {
    const fx = fixture(protocol, () => protocol === 'responses' ? stream(completed) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000 });
    if (protocol === 'responses') Object.assign(fx.model.routes[0]!.capabilitiesOverride, { maxOutputTokens: 16000 });
    await executeWalletAgentChat(fx.prisma, input);
    const body = fx.calls[0]!.body;
    if (protocol === 'responses') expect(body).toMatchObject({ max_output_tokens: 16000 });
    else expect(body).toMatchObject({ max_completion_tokens: 32768 });
    expect(body).not.toHaveProperty('outputLimit');
  });
  it('negotiates a legacy output parameter only when the gateway explicitly rejects the modern field', async () => {
    const fx = fixture('chat_completions', i => i === 1
      ? Response.json({ error: { param: 'max_completion_tokens', code: 'unsupported_parameter' } }, { status: 400 }) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000 });
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls[1]!.body).toMatchObject({ max_tokens: 32768 });
    expect(fx.calls[1]!.body).not.toHaveProperty('max_completion_tokens');
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it.each(['json', 'reasoning-stream', 'responses', 'incomplete-tool', 'reasoning-stop'] as const)(
    'releases the hold and never repurchases an exhausted turn (%s)', async kind => {
      const usage = { prompt_tokens: 10900, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } };
      const fx = fixture(kind === 'responses' ? 'responses' : 'chat_completions', () => {
        if (kind === 'responses') return stream({ type: 'response.incomplete', response: { status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning' }],
          usage: { input_tokens: 10900, output_tokens: 8192, output_tokens_details: { reasoning_tokens: 8192 } } } });
        if (kind === 'reasoning-stream') return stream(
          { choices: [{ index: 0, delta: { reasoning_content: 'internal' } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }, { choices: [], usage });
        const message = kind === 'incomplete-tool' ? { tool_calls: [{ id: 'partial', function: { name: 'read_image', arguments: '{' } }] } : { content: '' };
        return Response.json({ choices: [{ message, finish_reason: kind === 'reasoning-stop' ? 'stop' : 'length' }], usage });
      });
      const error = await executeWalletAgentChat(fx.prisma, input, { onModelEvents: async () => {} }).catch(e => e);
      expect(error).toMatchObject({ code: 'agent_output_limit' });
      expect(sanitizeTaskError(error).code).toBe('AGENT_OUTPUT_LIMIT');
      expect(buildFailureDiagnostic(error, { stage: 'text_request' }).code).toBe('AGENT_OUTPUT_LIMIT');
      expect(fx.calls).toHaveLength(1);
      expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
      expect(fx.settle).not.toHaveBeenCalled();
    });
  it.each(['string-output', 'string-reasoning', 'empty-message'] as const)(
    'recognizes all-reasoning usage in gateway variants (%s)', async kind => {
      const fx = fixture(kind === 'empty-message' ? 'responses' : 'chat_completions', () =>
        kind === 'empty-message' ? stream({ type: 'response.completed', response: {
          status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [] }],
          usage: { input_tokens: 10900, output_tokens: 8192, output_tokens_details: { reasoning_tokens: '8192' } },
        } }) : Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: {
          prompt_tokens: 10900, completion_tokens: kind === 'string-output' ? '8192' : 8192,
          completion_tokens_details: { reasoning_tokens: kind === 'string-reasoning' ? '8192' : 8192 },
        } }));
      await expect(executeWalletAgentChat(fx.prisma, input)).rejects.toMatchObject({ code: 'agent_output_limit' });
      expect(fx.calls).toHaveLength(1);
      expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
    });
  it.each(['text', 'refusal', 'tool'] as const)('keeps a usable %s even if reasoning usage is misreported', async kind => {
    const output = kind === 'tool' ? { type: 'function_call', call_id: 'call_a', name: 'read_image', arguments: '{}' }
      : { type: 'message', content: [kind === 'text' ? { type: 'output_text', text: 'ok' } : { type: 'refusal', refusal: 'No' }] };
    const fx = fixture('responses', () => stream({ type: 'response.completed', response: {
      status: 'completed', output: [{ type: 'reasoning' }, output],
      usage: { input_tokens: 10900, output_tokens: 8192, output_tokens_details: { reasoning_tokens: 8192 } },
    } }));
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it.each(['输入token过长', '输入 Token 数超过限制', 'Input exceeds model context window', 'context_length_exceeded'])(
    'keeps an explicit input rejection distinct from output exhaustion (%s)', async reason => {
      const incomplete = reason === 'context_length_exceeded';
      const fx = fixture(incomplete ? 'responses' : 'chat_completions', () => incomplete
        ? stream({ type: 'response.incomplete', response: { status: 'incomplete', output: [],
          incomplete_details: { reason }, usage: { input_tokens: 10900, output_tokens: 0 } } })
        : Response.json({ error: { message: reason } }, { status: 400 }));
      await expect(executeWalletAgentChat(fx.prisma, input)).rejects.toMatchObject({ code: 'agent_input_limit' });
      expect(fx.calls).toHaveLength(1);
      expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
    });
  it.each(['400', '422', 'stream', 'responses'])('does not replay an explicit input rejection (%s)', async kind => {
    const failure = { code: 'context_length_exceeded', message: 'private-input' };
    const fx = fixture(kind === 'responses' ? 'responses' : 'chat_completions', () => {
      if (kind === 'stream') return stream({ type: 'error', error: failure });
      if (kind === 'responses') return stream({ type: 'response.failed', response: { error: failure } });
      return Response.json({ error: kind === '400' ? { message: 'prompt is too long: 129000 tokens > 128000 maximum' } : failure },
        { status: Number(kind) });
    });
    const error = await executeWalletAgentChat(fx.prisma, input).catch(e => e);
    expect(error).toMatchObject({ code: 'agent_input_limit' });
    expect(sanitizeTaskError(error).code).toBe('AGENT_INPUT_LIMIT');
    expect(error.message).not.toContain('private-input');
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
  });
  it.each(['responses', 'chat_completions'] as const)('submits the admitted history and effort over %s and charges once', async protocol => {
    const fx = fixture(protocol, () => protocol === 'responses' ? stream(delta, completed) : chat());
    const reasoningEffort = protocol === 'responses' ? 'ultra' : 'none';
    await expect(executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort })).resolves.toMatchObject({
      choices: [{ message: { content: 'Checked' } }],
      usage: { prompt_tokens: 13, completion_tokens: 5, walletCharge: { credits: '3.000000', model: input.model } },
    });
    expect(fx.calls).toHaveLength(1);
    const { url, body } = fx.calls[0]!;
    expect(url).toBe('https://1.1.1.1/primary/v1/' + (protocol === 'responses' ? 'responses' : 'chat/completions'));
    expect(body).toMatchObject({ stream: true, model: 'upstream-primary', tool_choice: 'auto' });
    if (protocol === 'responses') {
      expect(body).toMatchObject({ store: false, reasoning: { effort: 'ultra' },
        tools: [{ type: 'function', name: 'read_image', strict: false }],
        input: [input.messages[0], { type: 'function_call', name: 'read_image', call_id: 'call_1' },
          { type: 'function_call_output', call_id: 'call_1', output: 'image inspected' }] });
      for (const field of ['messages', 'reasoning_effort', 'stream_options', 'previous_response_id']) expect(body).not.toHaveProperty(field);
    } else {
      expect(body).toMatchObject({ messages: input.messages, tools: input.tools,
        reasoning_effort: 'none', stream_options: { include_usage: true } });
      for (const field of ['input', 'reasoning', 'store']) expect(body).not.toHaveProperty(field);
    }
    await expect(executeWalletAgentChat(fx.prisma, input)).rejects.toMatchObject({ code: 'duplicate_request' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledTimes(1);
    expect(fx.getRequest()).toMatchObject({ status: 'SUCCEEDED', routeId: 'primary', chargedCredits: creditDecimal(3) });
  });

  it('rebuilds the same admitted request on an explicitly configured backup only after a confirmed refusal', async () => {
    const fx = fixture('responses', n => n === 1 ? Response.json({ error: 'rejected' }, { status: 401 }) : chat());
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls).toMatchObject([
      { url: 'https://1.1.1.1/primary/v1/responses', body: { reasoning: { effort: 'high' }, model: 'upstream-primary' } },
      { url: 'https://1.1.1.1/backup/v1/chat/completions', body: { reasoning_effort: 'high', model: 'upstream-backup', messages: input.messages } },
    ]);
    expect(fx.calls[1]!.body).not.toHaveProperty('input');
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledTimes(1);
    expect(fx.getRequest()).toMatchObject({ status: 'SUCCEEDED', routeId: 'backup', logicalModel: input.model });
  });

  it('stops after both routes reject the requested value, even when max is in the allowed list', async () => {
    const fx = fixture('chat_completions', () => Response.json({ error: {
      type: 'invalid_request_error',
      message: "Invalid value: 'ultra'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
    } }, { status: 400 }));
    await expect(executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort: 'ultra' })).rejects.toMatchObject({
      code: 'provider_request_failed', message: expect.stringContaining('HTTP 400[REASONING_EFFORT_REJECTED]'),
    });
    expect(fx.calls).toMatchObject([
      { url: 'https://1.1.1.1/primary/v1/chat/completions', body: { reasoning_effort: 'ultra' } },
      { url: 'https://1.1.1.1/backup/v1/responses', body: { reasoning: { effort: 'ultra' } } },
    ]);
    expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
    expect(fx.settle).not.toHaveBeenCalled();
  });

  it.each(['max', 'ultra'] as const)('passes %s unchanged to a route accepting it', async reasoningEffort => {
    const fx = fixture('chat_completions', chat);
    await executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort });
    expect(fx.calls).toHaveLength(1);
    expect(fx.calls[0]!.body.reasoning_effort).toBe(reasoningEffort);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });

  it.each([
    ['ultra', "Unsupported value: 'ultra' is not supported with this model. Supported values are: 'low', 'medium', 'high', and 'xhigh'."],
    ['high', "Invalid value: 'high'. Supported values are: 'low' and 'medium'."],
  ] as const)('recognizes a rejected %s by its allowed values when the gateway omitted param', async (reasoningEffort, message) => {
    const fx = fixture('chat_completions', n => n === 1
      ? Response.json({ error: { type: 'invalid_request_error', message } }, { status: 400 })
      : stream(delta, completed));
    const progress = vi.fn();
    await executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort }, { onProgress: progress });
    expect(fx.calls).toMatchObject([
      { url: 'https://1.1.1.1/primary/v1/chat/completions', body: { reasoning_effort: reasoningEffort } },
      { url: 'https://1.1.1.1/backup/v1/responses', body: { reasoning: { effort: reasoningEffort } } },
    ]);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ upstreamStatus: 400, effortRejected: true }));
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledTimes(1);
  });

  it.each([
    { message: "Invalid tool schema for 'ultra'. Supported values are: 'high' and 'xhigh'." },
    { message: "Invalid value: 'other'. Supported values are: 'high', 'xhigh', 'ultra'." },
    { message: "Unsupported value: 'ultra'. Supported values are: 'draft' and 'standard'." },
    { message: "Unsupported value: 'ultra'. Supported values are: 'high' and 'xhigh'.", param: 'tools[0].name' },
    { message: "Invalid value: 'ultra'. Supported values are: 'high', 'xhigh', 'ultra'." },
  ])('does not attribute a mere mention of the chosen value to reasoning', async error => {
    const fx = fixture('chat_completions', n => n === 1
      ? Response.json({ error: { type: 'invalid_request_error', ...error } }, { status: 400 })
      : chat());
    await executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort: 'ultra' });
    expect(fx.calls).toHaveLength(2);
    expect(fx.calls[1]!.url).toBe(fx.calls[0]!.url);
    expect(fx.calls[1]!.body).not.toHaveProperty('stream_options');
    expect(fx.calls[1]!.body.reasoning_effort).toBe('ultra');
  });

  it('retains the exact reasoning setting and tool history across a Responses refusal and Chat fallback', async () => {
    const fx = fixture('responses', n => n === 1
      ? Response.json({ error: { param: 'reasoning.effort', code: 'unsupported_value', message: 'private detail' } }, { status: 502 })
      : chat());
    const progress = vi.fn();
    await executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort: 'ultra' }, { onProgress: progress });
    expect(fx.calls).toMatchObject([
      { url: 'https://1.1.1.1/primary/v1/responses', body: { reasoning: { effort: 'ultra' } } },
      { url: 'https://1.1.1.1/backup/v1/chat/completions', body: { reasoning_effort: 'ultra', messages: input.messages, tools: input.tools } },
    ]);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'upstream_error', upstreamStatus: 502, chatProtocol: 'responses', reasoningEffort: 'ultra', effortRejected: true,
    }));
    expect(JSON.stringify(progress.mock.calls)).not.toContain('private detail');
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledTimes(1);
    expect(fx.getRequest()).toMatchObject({ routeId: 'backup', logicalModel: input.model });
  });

  it('moves a Responses timeout before output to the compatible Chat route and settles once', async () => {
    const fx = fixture('responses', n => n === 1 ? new Response(null, { status: 504 }) : chat());
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls.map(item => item.url)).toEqual(['https://1.1.1.1/primary/v1/responses', 'https://1.1.1.1/backup/v1/chat/completions']);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledTimes(1);
    expect(fx.getRequest()).toMatchObject({ routeId: 'backup', logicalModel: input.model });
  });

  it.each([
    ['responses', 'lost final frame', () => stream(delta)],
    ['responses', 'failure after output', () => stream(delta, { type: 'response.failed' })],
    ['responses', 'incorrect Chat envelope', chat],
    ['chat_completions', 'lost final frame', () => stream({ choices: [{ index: 0, delta: { content: 'Check' } }] })],
  ] as const)('does not replay or switch from %s after %s', async (protocol, _reason, failed) => {
    const fx = fixture(protocol, n => n === 1 ? failed() : chat());
    await expect(executeWalletAgentChat(fx.prisma, input)).rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    await expect(executeWalletAgentChat(fx.prisma, input)).rejects.toMatchObject({ code: 'duplicate_request' });
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
    expect(fx.settle).not.toHaveBeenCalled();
    expect(fx.getRequest()).toMatchObject({ status: 'FAILED', routeId: 'primary', chargedCredits: creditDecimal(0) });
  });
});
