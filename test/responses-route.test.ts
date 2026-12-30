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
  it.each(['responses', 'chat_completions'] as const)('honors the actual model window instead of the desktop history reserve (%s)', async protocol => {
    const fx = fixture(protocol, () => protocol === 'responses' ? stream(completed) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 272000 });
    Object.assign(fx.model.routes[1]!.capabilitiesOverride, { maxOutputTokens: 8192 });
    await executeWalletAgentChat(fx.prisma, { ...input, messages: [{ role: 'user', content: '中文内容'.repeat(2700) }] });
    const body = fx.calls[0]!.body;
    const limit = protocol === 'responses' ? body.max_output_tokens : body.max_completion_tokens;
    expect(limit).toBeGreaterThan(260000);
    expect(limit).toBeLessThan(261201);
    expect(body).not.toHaveProperty('outputLimit');
    expect(body).not.toHaveProperty('capacity');
  });
  it('does not invent a maximum from a window, and uses the native maximum even with an unknown window', async () => {
    const windowOnly = fixture('chat_completions', chat);
    Object.assign(windowOnly.model.capabilities, { contextWindowTokens: 272000 });
    await executeWalletAgentChat(windowOnly.prisma, input);
    expect(windowOnly.calls[0]!.body).not.toHaveProperty('max_completion_tokens');
    const outputOnly = fixture('responses', () => stream(completed));
    Object.assign(outputOnly.model.capabilities, { maxOutputTokens: 131072 });
    await executeWalletAgentChat(outputOnly.prisma, input);
    expect(outputOnly.calls[0]!.body.max_output_tokens).toBe(131072);
  });
  it('uses each route’s settings when falling back and never rewrites effort', async () => {
    const fx = fixture('responses', n => n === 1 ? new Response(null, { status: 504 }) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 128000 });
    Object.assign(fx.model.routes[0]!, { metadata: { raw: { id: 'upstream-primary', max_output_tokens: 96000 } } });
    Object.assign(fx.model.routes[1]!.capabilitiesOverride, { maxOutputTokens: 8192 });
    await executeWalletAgentChat(fx.prisma, { ...input, reasoningEffort: 'ultra' });
    expect(fx.calls).toMatchObject([
      { body: { max_output_tokens: 96000, reasoning: { effort: 'ultra' } } },
      { body: { max_completion_tokens: 8192, reasoning_effort: 'ultra' } },
    ]);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it('negotiates a legacy output parameter only when the gateway explicitly rejects the modern field', async () => {
    const fx = fixture('chat_completions', i => i === 1
      ? Response.json({ error: { param: 'max_completion_tokens', code: 'unsupported_parameter' } }, { status: 400 }) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 128000 });
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls[1]!.body).toMatchObject({ max_tokens: 128000 });
    expect(fx.calls[1]!.body).not.toHaveProperty('max_completion_tokens');
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it('compacts history before sending, without editing the current prompt, tool pairing or original messages', async () => {
    const fx = fixture('chat_completions', chat);
    Object.assign(fx.model.capabilities, { contextWindowTokens: 8000, maxOutputTokens: 6000 });
    const messages = [{ role: 'system', content: 'rules' }, ...input.messages.slice(0, 2),
      { role: 'tool', tool_call_id: 'call_1', content: 'head' + '旧'.repeat(9000) + 'tail' },
      { role: 'user', content: 'keep this input' }];
    const original = structuredClone(messages);
    await executeWalletAgentChat(fx.prisma, { ...input, messages });
    expect(fx.calls).toHaveLength(1);
    expect(fx.calls[0]!.body).toMatchObject({ tools: input.tools, max_completion_tokens: 6000,
      messages: [original[0], original[1], original[2], { role: 'tool', tool_call_id: 'call_1',
        content: expect.stringMatching(/^head.*已压缩.*tail$/s) }, original[4]] });
    expect(messages).toEqual(original);
  });
  const originalPair = [{ role: 'user', content: '首轮要求' + '保留原文'.repeat(600) + '更正为蓝色' },
    { role: 'assistant', content: '已选择蓝色' }];
  const overflow = () => Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
  it.each(['chat_completions', 'responses'] as const)('uses an isolated model handoff for a rejected text history (%s)', async protocol => {
    const handoff = '摘要保留更正为蓝色';
    const fx = fixture(protocol, i => {
      if (i === 1) return overflow();
      if (i === 2) return protocol === 'responses' ? stream({ ...completed, response: { ...completed.response,
        output: [{ type: 'message', content: [{ type: 'output_text', text: handoff }] }] } })
        : Response.json({ choices: [{ message: { role: 'assistant', content: handoff }, finish_reason: 'stop' }] });
      return protocol === 'responses' ? stream(completed) : chat();
    });
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 96000 });
    const messages = [{ role: 'system', content: 'rules' }, ...originalPair,
      { role: 'user', content: 'recent question' }, { role: 'assistant', content: 'recent answer' }, ...input.messages];
    const copy = structuredClone(messages);
    const events: unknown[] = [];
    const result = await executeWalletAgentChat(fx.prisma, { ...input, messages, reasoningEffort: 'high' },
      { onModelEvents: async batch => { events.push(...batch); } });
    expect(fx.calls).toHaveLength(3);
    const [initial, summary, retry] = fx.calls;
    expect(summary!.url).toBe(initial!.url);
    expect(retry!.url).toBe(initial!.url);
    expect(summary!.body).not.toHaveProperty('tools');
    expect(JSON.stringify(summary!.body)).toContain(originalPair[0]!.content);
    expect(JSON.stringify(summary!.body)).not.toMatch(/recent question|Inspect this output|call_1/);
    expect(JSON.stringify(retry!.body)).toContain(handoff);
    expect(JSON.stringify(retry!.body)).not.toContain(originalPair[0]!.content);
    for (const expected of ['recent question', 'recent answer', 'Inspect this output.', 'call_1', 'rules']) {
      expect(JSON.stringify(retry!.body)).toContain(expected);
    }
    expect(retry!.body.tools).toEqual(initial!.body.tools);
    expect(JSON.stringify([events, result])).not.toContain(handoff);
    expect(messages).toEqual(copy);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledOnce();
  });
  it('reprices the restored output space and reuses only the verified handoff on failover', async () => {
    const fx = fixture('chat_completions', i => i === 1 ? overflow() : i === 3 ? new Response(null, { status: 503 })
      : i === 4 ? stream(completed) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 8000, maxOutputTokens: 6000 });
    const messages = [{ role: 'user', content: '旧'.repeat(5000) }, { role: 'assistant', content: '旧答复' },
      { role: 'user', content: '新'.repeat(3100) }];
    await executeWalletAgentChat(fx.prisma, { ...input, tools: [], messages });
    expect(fx.calls).toHaveLength(4);
    expect(fx.calls[2]!.body.max_completion_tokens).toBeGreaterThan(4500);
    for (const request of fx.calls.slice(2)) {
      expect(JSON.stringify(request.body)).toContain('此前对话摘要');
      expect(JSON.stringify(request.body)).toContain(messages[2]!.content);
      expect(JSON.stringify(request.body)).not.toContain('旧答复');
    }
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it.each(['length', 'expanded', 'tool', 'rejected', 'cancelled', 'missing-stop', 'legacy-tool'] as const)(
    'does not retry the task with a failed or invalid summary (%s)', async kind => {
      const controller = new AbortController();
      const fx = fixture('chat_completions', i => {
        if (i === 1 || kind === 'rejected') return overflow();
        if (kind === 'cancelled') controller.abort(new Error('fixture cancel'));
        if (kind === 'missing-stop' || kind === 'legacy-tool') {
          const choice = kind === 'missing-stop' ? { delta: { content: 'half' } }
            : { delta: { content: 'half', function_call: { name: 'read_image' } }, finish_reason: 'stop' };
          return new Response('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({ choices: [{ message: { role: 'assistant', content: kind === 'expanded' ? '大'.repeat(3000) : '摘要',
          ...(kind === 'tool' && { tool_calls: input.messages[1]!.tool_calls }) }, finish_reason: kind === 'length' ? 'length' : 'stop' }] });
      });
      Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 96000 });
      await expect(executeWalletAgentChat(fx.prisma, { ...input, messages: [...originalPair, ...input.messages] },
        { signal: controller.signal })).rejects.toBeDefined();
      expect(fx.calls).toHaveLength(2);
      expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
    });
  const previousToolTurn = [
    { role: 'user', content: 'old' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_old', type: 'function',
      function: { name: 'read_image', arguments: '{"file_path":"old.png"}' } }] },
    { role: 'tool', tool_call_id: 'call_old', content: 'tool detail '.repeat(1000) },
    { role: 'assistant', content: 'history '.repeat(700) },
  ];
  it.each(['chat_completions', 'responses'] as const)('recovers a rejected context once in the same wallet request (%s)', async protocol => {
    const fx = fixture(protocol, i => i === 1
      ? Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 })
      : protocol === 'responses' ? stream(completed) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 96000 });
    await executeWalletAgentChat(fx.prisma, { ...input, messages: [
      ...previousToolTurn, ...input.messages,
    ] });
    expect(fx.calls).toHaveLength(2);
    expect(fx.calls[1]!.url).toEqual(fx.calls[0]!.url);
    const reduced = JSON.stringify(fx.calls[1]!.body);
    expect(reduced.length).toBeLessThan(JSON.stringify(fx.calls[0]!.body).length);
    expect(reduced).toContain('history '.repeat(700));
    expect(reduced).toContain('call_old');
    expect(reduced).toContain('Inspect this output.');
    expect(reduced).toContain('call_1');
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
    expect(fx.settle).toHaveBeenCalledOnce();
  });
  it.each(['input', 'output'] as const)('never loops or repurchases a consumed generation on %s errors', async kind => {
    const fx = fixture('chat_completions', () => kind === 'input'
      ? stream({ type: 'error', error: { code: 'context_length_exceeded' } })
      : Response.json({ choices: [{ message: { content: '' }, finish_reason: 'length' }],
        usage: { completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } } }));
    await expect(executeWalletAgentChat(fx.prisma, { ...input, messages: [
      ...previousToolTurn, ...input.messages,
    ] })).rejects.toMatchObject({ code: 'agent_' + kind + '_limit' });
    expect(fx.calls).toHaveLength(kind === 'input' ? 2 : 1);
    expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
  });
  it.each([
    ['This model’s maximum context length is 272000 tokens. You requested 273000 tokens (10900 in the messages, 262100 in the completion)', 261100],
    ['max_tokens must be <= 64000', 64000],
  ] as const)('uses the explicit provider allowance on a rejected request: %s', async (message, available) => {
    const fx = fixture('chat_completions', n => n === 1 ? Response.json({ error: { message } }, { status: 400 }) : chat());
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 272000 });
    await executeWalletAgentChat(fx.prisma, input);
    expect(fx.calls).toHaveLength(2);
    expect(fx.calls[1]!.body).toEqual({ ...fx.calls[0]!.body, max_completion_tokens: available });
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it('passes through a large successful answer beyond 32768 tokens and settles once', async () => {
    const answer = '完整回答'.repeat(14000);
    const fx = fixture('chat_completions', () => Response.json({
      choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10900, completion_tokens: 56000 },
    }));
    Object.assign(fx.model.capabilities, { contextWindowTokens: 272000, maxOutputTokens: 272000 });
    const result = await executeWalletAgentChat(fx.prisma, input);
    expect(JSON.stringify(result)).toContain(answer);
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'CHARGE']);
  });
  it('does not retry an overflow after the stream already yielded content', async () => {
    const fx = fixture('responses', () => stream(delta, { type: 'response.failed', response: {
      error: { code: 'context_length_exceeded', message: 'input too long' },
    } }));
    await expect(executeWalletAgentChat(fx.prisma, { ...input, messages: [
      ...previousToolTurn, ...input.messages,
    ] })).rejects.toBeDefined();
    expect(fx.calls).toHaveLength(1);
    expect(fx.ledger).toEqual(['RESERVE', 'RELEASE']);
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
