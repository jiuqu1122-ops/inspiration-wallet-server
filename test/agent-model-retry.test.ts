import { readFile, readdir } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { json } from 'node:stream/consumers';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { readFailureDiagnostic } from '../src/modules/ai/failure-diagnostic.js';
import { runClaimedModelTask } from '../src/modules/ai/model-task-runner.js';
import { claimNextAiTask, createAiTask } from '../src/modules/ai/task-service.js';
import { executeWalletAgentChat } from '../src/modules/ai/service.js';

// Only the URL guard is bypassed for this loopback fixture. Model POSTs use the
// real HTTP client, response parser, retry loop and wallet transactions.
vi.mock(import('../src/modules/providers/url.js'), async importOriginal => ({
  ...await importOriginal(),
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
  const call = { path: request.url ?? '', body: await json(request) as Record<string, unknown>, at: Date.now() };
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
    modality: 'chat', billingType: 'request', routingMode: 'MANAGED', enabled: true, visible: true, status: 'PUBLISHED',
    capabilities: { supportedReasoningEfforts: ['high', 'ultra'] } } });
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
  it('keeps the selected effort on Responses when the upstream accepts only a subset of advertised levels', async () => {
    const input = await fixture('responses-effort');
    const levels = ['high', 'xhigh', 'max', 'ultra'] as const;
    await prisma.aiModel.update({ where: { canonicalModelKey: input.model },
      data: { capabilities: { chatProtocol: 'responses', supportedReasoningEfforts: [...levels] } } });
    respond = (response, call) => {
      const reasoning = call.body.reasoning as { effort?: string } | undefined;
      if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(reasoning?.effort ?? '')) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { type: 'invalid_request_error',
          message: `Invalid value: '${reasoning?.effort}'. Supported values are: none, minimal, low, medium, high, xhigh, max.` } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: ' + JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_test', status: 'completed', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'finished' }] }],
      } }) + '\n\n');
    };
    for (const reasoningEffort of levels) {
      const request = executeWalletAgentChat(prisma, {
        ...input, clientRequestId: input.clientRequestId + '-' + reasoningEffort, reasoningEffort,
      });
      if (reasoningEffort === 'ultra') {
        await expect(request).rejects.toThrow('HTTP 400[REASONING_EFFORT_REJECTED]');
      } else {
        await expect(request).resolves.toMatchObject({ choices: [{ message: { content: 'finished' } }] });
      }
    }
    expect(calls).toHaveLength(levels.length);
    expect(calls).toMatchObject(levels.map(effort => ({ path: '/route-0/v1/responses',
      body: { model: 'same-selected-model', stream: true, reasoning: { effort } } })));
    expect(await billing(input.userId)).toEqual({ charged: 3, released: 1, requests: 4, settled: 3 });
  });

  it('rechecks a queued effort against revocation before reserving and still accepts other enabled efforts', async () => {
    const input = await fixture('revoked-after-admission');
    const { task } = await createAiTask(prisma, input.userId, {
      type: 'agent_chat', protocolVersion: 2, requestId: input.clientRequestId,
      payload: { model: input.model, messages: input.messages, usageContext: 'chat', reasoningEffort: 'ultra' },
    });
    await prisma.aiModel.update({ where: { canonicalModelKey: input.model },
      data: { capabilities: { supportedReasoningEfforts: ['high'] } } });
    respond = response => succeed(response);
    const workerId = 'revocation-worker';
    const claimed = await claimNextAiTask(prisma, workerId);
    expect(claimed?.id).toBe(task.id);
    expect(await runClaimedModelTask(prisma, claimed!, { taskId: task.id, workerId,
      attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! })).toBe('failed');
    expect((await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } })).error)
      .toMatchObject({ code: 'REASONING_EFFORT_UNAVAILABLE' });
    expect(calls).toHaveLength(0);
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 0, requests: 0, settled: 0 });
    await executeWalletAgentChat(prisma, { ...input, clientRequestId: 'still-enabled', reasoningEffort: 'high' });
    expect(calls.map(call => call.body.reasoning_effort)).toEqual(['high']);
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
  });

  it('releases a failed v2 task once and sends a safe refusal through the durable event and snapshot', async () => {
    const input = await fixture('private-channel');
    const submission = { type: 'agent_chat', protocolVersion: 2, requestId: input.clientRequestId,
      payload: { model: input.model, messages: input.messages, usageContext: 'chat', reasoningEffort: 'ultra' } } as const;
    const { task } = await createAiTask(prisma, input.userId, submission);
    const workerId = 'reasoning-test-worker';
    const claimed = await claimNextAiTask(prisma, workerId);
    expect(claimed?.id).toBe(task.id);
    respond = response => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'unsupported_value', param: 'reasoning_effort', message: 'private text' } }));
    };
    expect(await runClaimedModelTask(prisma, claimed!, { taskId: task.id, workerId,
      attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! })).toBe('failed');
    expect((await createAiTask(prisma, input.userId, submission)).created).toBe(false);
    expect(calls).toHaveLength(1);
    const snapshot = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id },
      select: { error: true, events: { where: { type: 'task.failed' } }, aiRequest: { select: { failureDiagnostic: true } } } });
    expect(snapshot.error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(snapshot.error).toHaveProperty('message', expect.stringContaining('HTTP 400[REASONING_EFFORT_REJECTED]'));
    expect(JSON.stringify(snapshot.error)).not.toMatch(/private-channel|private text/);
    expect(snapshot.events.map(event => event.payload)).toEqual([{
      error: snapshot.error, upstreamOutcome: 'failed', billingStatus: 'released',
    }]);
    expect(readFailureDiagnostic(snapshot.aiRequest?.failureDiagnostic)).toMatchObject({
      httpStatus: 400, code: 'PROVIDER_REASONING_EFFORT_REJECTED',
    });
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 1, requests: 1, settled: 0 });
  });

  it.each([400, 422, 502])('moves a confirmed effort rejection (%i) to the next configured route without changing effort', async status => {
    const input = await fixture('refused-effort-' + status, 2); fastBackoff();
    respond = (response, call) => {
      if (call.path.includes('/route-1/')) return succeed(response);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'unsupported_value', param: 'reasoning_effort', message: 'private text' } }));
    };
    await executeWalletAgentChat(prisma, { ...input, reasoningEffort: 'ultra' });
    expect(calls.map(call => call.path)).toEqual(['/route-0/v1/chat/completions', '/route-1/v1/chat/completions']);
    for (const call of calls) expect(call.body).toMatchObject({
      model: 'same-selected-model', reasoning_effort: 'ultra', stream_options: { include_usage: true },
    });
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
  });

  it('preserves an upstream 400 in the released order despite the Wallet 502 envelope', async () => {
    const input = await fixture('effort-diagnostic');
    respond = response => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: "Unsupported value for 'reasoning.effort': private text" } }));
    };
    const completion = executeWalletAgentChat(prisma, { ...input, reasoningEffort: 'high' });
    await expect(completion).rejects.toMatchObject({ code: 'provider_request_failed', statusCode: 502 });
    await expect(completion).rejects.toThrow(/HTTP 400.*推理强度/);
    expect(calls).toHaveLength(1);
    const request = await prisma.aiRequest.findFirstOrThrow({ where: { userId: input.userId } });
    expect(readFailureDiagnostic(request.failureDiagnostic)).toMatchObject({
      httpStatus: 400, code: 'PROVIDER_REASONING_EFFORT_REJECTED', causeCode: 'REASONING_EFFORT_REJECTED',
    });
    expect(JSON.stringify(request.failureDiagnostic)).not.toContain('private text');
    expect(await billing(input.userId)).toEqual({ charged: 0, released: 1, requests: 1, settled: 0 });
  });

  it.each(['tools', undefined])('does not misclassify a transient 502 with param %s or lose the effort', async param => {
    const input = await fixture('generic-502-' + param, 2); fastBackoff();
    respond = response => {
      if (calls.length > 1) return succeed(response);
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { param, message: 'invalid schema, reasoning_effort unchanged' } }));
    };
    await executeWalletAgentChat(prisma, { ...input, reasoningEffort: 'ultra' });
    expect(calls.map(call => call.path)).toEqual(['/route-0/v1/chat/completions', '/route-1/v1/chat/completions']);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
  });

  it('preserves the actual HTTP status for other errors without blaming the effort', async () => {
    const input = await fixture('auth-error');
    respond = response => refuse(response, 403);
    await expect(executeWalletAgentChat(prisma, { ...input, reasoningEffort: 'ultra' })).rejects.toMatchObject({
      code: 'provider_request_failed', statusCode: 502,
    });
    const request = await prisma.aiRequest.findFirstOrThrow({ where: { userId: input.userId } });
    expect(readFailureDiagnostic(request.failureDiagnostic)).toMatchObject({ httpStatus: 403, code: 'PROVIDER_AUTH_FAILED' });
    expect(calls).toHaveLength(1);
  });

  it('keeps legacy stream_options negotiation even when an effort is selected', async () => {
    const input = await fixture('stream-options');
    respond = response => {
      if (calls.length > 1) return succeed(response);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { param: 'stream_options', message: 'unknown parameter' } }));
    };
    await executeWalletAgentChat(prisma, { ...input, reasoningEffort: 'ultra' });
    expect(calls.map(call => call.body.reasoning_effort)).toEqual(['ultra', 'ultra']);
    expect(calls[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(calls[1]!.body).not.toHaveProperty('stream_options');
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
  });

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
    expect(calls.map(call => call.path.split('/')[1])).toEqual(['route-0', 'route-1', 'route-2', 'route-1', 'route-2', 'route-1']);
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

  it.each([504, 524])('switches once to a distinct channel for HTTP %s without output', async status => {
    const input = await fixture(`unknown-${status}`, 3);
    respond = response => refuse(response, status);
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    expect(calls.map(call => call.path)).toEqual(['/route-0/v1/chat/completions', '/route-1/v1/chat/completions']);
    expect((await billing(input.userId)).settled).toBe(0);
  });

  it('tries one different channel on a connection reset before headers', async () => {
    const input = await fixture('accepted-without-headers', 2);
    respond = response => response.destroy();
    await expect(executeWalletAgentChat(prisma, input)).rejects.toMatchObject({ code: 'agent_upstream_result_unknown' });
    expect(calls.map(call => call.path)).toEqual(['/route-0/v1/chat/completions', '/route-1/v1/chat/completions']);
    expect((await billing(input.userId)).settled).toBe(0);
  });

  it('starts a reconciled retry on a different channel than the last unconfirmed route', async () => {
    const input = await fixture('reconciled', 3);
    const workerId = 'reconciliation-worker';
    const run = async (requestId: string) => {
      const { task } = await createAiTask(prisma, input.userId, { type: 'agent_chat', protocolVersion: 2,
        requestId, payload: { model: input.model, messages: input.messages, usageContext: 'chat' } });
      const claimed = await claimNextAiTask(prisma, workerId);
      expect(claimed?.id).toBe(task.id);
      return runClaimedModelTask(prisma, claimed!, { taskId: task.id, workerId,
        attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! });
    };
    const root = 'dsh-turn-a1-b2';
    respond = response => refuse(response, 504);
    expect(await run(root)).toBe('failed');
    expect(calls.map(c => c.path.split('/')[1])).toEqual(['route-0', 'route-1']);
    const request = await prisma.aiRequest.findFirstOrThrow({ where: { userId: input.userId }, include: { route: true } });
    expect(request.route?.priority).toBe(1);
    respond = response => succeed(response);
    expect(await run(root + '.dsh-r2')).toBe('completed');
    expect(calls[2]?.path).toContain('/route-2/');
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 1, requests: 2, settled: 1 });
  });

  it.each(['', '{}', '{"choices":[]}', '{"error":{"message":"server overloaded"}}'])('switches on an empty reply %s and charges only the successful route', async body => {
    const input = await fixture('missing-reply-' + body.length, 2);
    respond = response => calls.length === 1 ? response.end(body) : succeed(response);
    await expect(executeWalletAgentChat(prisma, input)).resolves.toMatchObject({ choices: [{ message: { content: 'finished' } }] });
    expect(calls.map(call => call.path)).toEqual(['/route-0/v1/chat/completions', '/route-1/v1/chat/completions']);
    expect(await billing(input.userId)).toEqual({ charged: 1, released: 0, requests: 1, settled: 1 });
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
