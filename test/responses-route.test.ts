import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { executeWalletAgentChat } from '../src/modules/ai/service.js';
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
      supportedReasoningEfforts: ['none', 'high', 'ultra'], defaultReasoningEffort: 'high' },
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
  return { calls, prisma, ledger, getRequest: () => request, settle: tx.aiBillingSettlement.create };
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

  it.each([
    ['responses', 'lost final frame', () => stream(delta)],
    ['responses', 'failure after output', () => stream(delta, { type: 'response.failed' })],
    ['responses', 'incorrect Chat envelope', chat],
    ['responses', 'ambiguous timeout', () => new Response(null, { status: 504 })],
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
