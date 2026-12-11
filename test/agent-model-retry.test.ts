import { readFile, readdir } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { executeWalletAgentChat } from '../src/modules/ai/service.js';

// Only the URL guard is bypassed for this loopback fixture. Model POSTs use the
// real HTTP client, response parser, retry loop and wallet transactions.
vi.mock('../src/modules/providers/url.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/providers/url.js')>(),
  assertPublicProviderUrl: async (value: string) => {
    if (new URL(value).hostname !== '127.0.0.1') throw new Error('Only the local HTTP fixture is permitted');
  },
}));

const db = new PGlite();
const socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 });
let prisma: PrismaClient;
let baseUrl: string;
type Call = { path: string; body: Record<string, unknown>; at: number };
let calls: Call[] = [];
let respond: (response: ServerResponse, call: Call) => void;
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const call = { path: request.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>, at: Date.now() };
  calls.push(call);
  respond(response, call);
});

beforeAll(async () => {
  const root = new URL('../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    await db.exec(await readFile(new URL(`${entry.name}/migration.sql`, root), 'utf8'));
  }
  await socket.start();
  prisma = new PrismaClient({ datasourceUrl: `postgresql://postgres@${socket.getServerConn()}/postgres?sslmode=disable&connection_limit=1` });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind');
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 30_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await prisma?.$disconnect(); await socket.stop(); await db.close();
});

async function fixture(name: string, routes = 1, channelUrl = baseUrl) {
  calls = [];
  await prisma.user.create({ data: { id: name, wallet: { create: { availableCredits: 100 } } } });
  const model = await prisma.aiModel.create({ data: { canonicalModelKey: `retry-${name}`, displayName: name,
    modality: 'chat', billingType: 'request', routingMode: 'MANAGED', enabled: true, visible: true, status: 'PUBLISHED' } });
  for (let index = 0; index < routes; index += 1) {
    const provider = await prisma.aiProviderChannel.create({ data: { name: `${name}-${index}`, kind: 'OPENAI_COMPATIBLE',
      baseUrl: `${channelUrl}/route-${index}`, capabilities: ['LLM'], apiKeyLast4: 'test',
      encryptedSecrets: encryptProviderSecrets({ apiKey: 'local-stub-key', headers: {} }) } });
    await prisma.aiModelRoute.create({ data: { canonicalModelId: model.id, provider: 'openai-compatible', channelId: provider.id,
      upstreamModelId: 'same-selected-model', priority: index, enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY' } });
  }
  const price = await prisma.aiPriceVersion.create({ data: { canonicalModelId: model.id, version: 1,
    pricing: { billingType: 'request', creditsPerRequest: '3' } } });
  await prisma.aiModelPricing.create({ data: { canonicalModelId: model.id, currentVersionId: price.id } });
  return { userId: name, clientRequestId: `request-${name}`, model: model.canonicalModelKey,
    messages: [{ role: 'user', content: 'local retry fixture' }] as unknown[] };
}

function fastBackoff() {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const schedule = globalThis.setTimeout;
  // Compress only the three production retry sleeps, preserving real sockets,
  // response deadlines, cancellation and Retry-After waits.
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
    schedule(callback, [1_000, 2_500, 5_500].includes(Number(delay)) ? 1 : delay, ...args));
}
function refuse(response: ServerResponse, status: number, retryAfter?: string) {
  response.writeHead(status, { 'content-type': 'application/json', ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }) });
  response.end(JSON.stringify({ error: { message: 'local fixture refusal' } }));
}
function succeed(response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'finished' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2 } }));
}
async function billing(userId: string) {
  return {
    charged: await prisma.walletLedger.count({ where: { userId, type: 'CHARGE' } }),
    released: await prisma.walletLedger.count({ where: { userId, type: 'RELEASE' } }),
    requests: await prisma.aiRequest.count({ where: { userId } }),
    settled: await prisma.aiBillingSettlement.count({ where: { request: { userId } } }),
  };
}

describe('wallet model retry through a real local HTTP upstream', () => {
  it('allows five extra attempts for 503 and settles no failed response', async () => {
    const input = await fixture('six-transient', 2); fastBackoff();
    respond = response => refuse(response, 503);
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'provider_request_failed' });
    expect(calls).toHaveLength(6);
    expect(new Set(calls.map(call => call.body.model))).toEqual(new Set(['same-selected-model']));
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 1, requests: 1, settled: 0 });
  });

  it('counts canonical route fallback against the same six-attempt ceiling', async () => {
    const input = await fixture('six-routes', 7);
    respond = response => refuse(response, 401);
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'provider_request_failed' });
    expect(calls).toHaveLength(6);
    expect(new Set(calls.map(call => call.path)).size).toBe(6);
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 1, requests: 1, settled: 0 });
  });

  it('shares the budget between a route fallback and subsequent transient retries', async () => {
    const input = await fixture('mixed-route-retry', 3); fastBackoff();
    respond = response => refuse(response, calls.length === 1 ? 401 : 503);
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'provider_request_failed' });
    expect(calls).toHaveLength(6);
    expect(calls[0]!.path).toContain('/route-0/');
    expect(calls.slice(1).every(call => call.path.includes('/route-1/'))).toBe(true);
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 1, requests: 1, settled: 0 });
  });

  it('retries 429 to success, retains completed tool history and charges once', async () => {
    const input = await fixture('rate-limit-success'); fastBackoff();
    input.messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'completed-write', type: 'function', function: { name: 'write', arguments: '{"path":"already-made.html"}' } }] },
      { role: 'tool', tool_call_id: 'completed-write', content: 'already written; do not repeat' });
    respond = response => calls.length < 6 ? refuse(response, 429) : succeed(response);
    await expect(executeWalletAgentChat(prisma, input)).resolves.toMatchObject({ choices: [{ message: { content: 'finished' } }] });
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.body.model).toBe('same-selected-model');
      expect(call.body.messages).toEqual(input.messages);
    }
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
  });

  it.each([504, 524])('does not replay an ambiguous HTTP %s result', async status => {
    const input = await fixture(`unknown-${status}`, 2);
    respond = response => refuse(response, status);
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    expect(calls).toHaveLength(1);
    expect((await billing(input.userId)).settled).toBe(0);
  });

  it('does not replay a POST accepted before a connection reset without response headers', async () => {
    const input = await fixture('accepted-without-headers', 2);
    respond = response => response.destroy();
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    expect(calls).toHaveLength(1);
    expect((await billing(input.userId)).settled).toBe(0);
  });

  it('does not replay an accepted partial stream or switch its canonical route', async () => {
    const input = await fixture('accepted-stream', 2); const events: unknown[] = [];
    respond = response => {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.flushHeaders();
      response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'already started' } }] }) + '\n\n');
      setTimeout(() => response.destroy(), 30);
    };
    await expect(executeWalletAgentChat(prisma, input, { onModelEvents: async values => { events.push(...values); } }))
      .rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    expect(events.length).toBeGreaterThan(0); expect(calls).toHaveLength(1);
    expect((await billing(input.userId)).settled).toBe(0);
  });

  it('stops cancellation before the next retry POST', async () => {
    const input = await fixture('cancel-backoff'); const controller = new AbortController();
    respond = response => refuse(response, 429, '2');
    await expect(executeWalletAgentChat(prisma, input, { signal: controller.signal,
      onProgress: async progress => { if (progress.stage === 'retrying') setTimeout(() => controller.abort(new Error('fixture cancelled')), 20); },
    })).rejects.toThrow('fixture cancelled');
    expect(calls).toHaveLength(1); expect((await billing(input.userId)).settled).toBe(0);
  });

  it('honors Retry-After without truncating a longer-than-budget wait', async () => {
    const input = await fixture('long-retry-after');
    respond = response => refuse(response, 429, '120');
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'provider_request_failed' });
    expect(calls).toHaveLength(1); expect((await billing(input.userId)).settled).toBe(0);
  });

  it('respects an ordinary Retry-After before sending a successful retry', async () => {
    const input = await fixture('retry-after-wait'); fastBackoff();
    respond = response => calls.length === 1 ? refuse(response, 429, '2') : succeed(response);
    await executeWalletAgentChat(prisma, input);
    expect(calls).toHaveLength(2); expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1_900);
    expect((await billing(input.userId)).charged).toBe(1);
  });

  it('retries confirmed connection refusal up to the shared ceiling', async () => {
    const closed = createServer(); await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
    const address = closed.address(); if (!address || typeof address === 'string') throw new Error('No port');
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const input = await fixture('connection-refused', 1, `http://127.0.0.1:${address.port}`); fastBackoff();
    const attempts: number[] = [];
    await expect(executeWalletAgentChat(prisma, input, { onProgress: async event => {
      if (event.stage === 'connecting') attempts.push(event.attempt!);
    } })).rejects.toMatchObject({ code: 'provider_request_failed' });
    expect(attempts).toEqual([1, 2, 3, 4, 5, 6]); expect(calls).toHaveLength(0);
    expect((await billing(input.userId)).settled).toBe(0);
  });
});
