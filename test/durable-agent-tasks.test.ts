import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { aiRoutes } from '../src/modules/ai/routes.js';
import { cancelUserAiTask, claimNextAiTask, cleanupCompletedAiTasks, createAiTask, failAiTask, requeueFundedSettlements, sanitizeTaskError } from '../src/modules/ai/task-service.js';
import { checkpointTaskCompletion, CloudAiError, executeWalletAgentChat, reserveCredits, settleCredits, SettlementCreditsRequired } from '../src/modules/ai/service.js';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { appendRunningTaskEvents, parseTaskEventCursor, readTaskEventPage } from '../src/modules/ai/task-events.js';
import { MAX_TASK_EVENT_BYTES } from '../src/modules/ai/task-events.js';
import { runClaimedModelTask } from '../src/modules/ai/model-task-runner.js';

const db = new PGlite();
const socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 });
let prisma: PrismaClient;
let app: FastifyInstance;
beforeAll(async () => {
  const root = new URL('../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    await db.exec(await readFile(new URL(`${entry.name}/migration.sql`, root), 'utf8'));
  }
  await socket.start();
  prisma = new PrismaClient({ datasourceUrl: `postgresql://postgres@${socket.getServerConn()}/postgres?sslmode=disable&connection_limit=1` });
  app = Fastify();
  app.decorate('prisma', prisma);
  app.decorate('authenticateAccessToken', async (request, reply) => {
    const owner = request.headers.authorization?.replace('Bearer ', '');
    if (!owner) { await reply.code(401).send(); return; }
    request.user = { sub: owner } as typeof request.user;
  });
  await app.register(aiRoutes, { prefix: '/v1/ai' });
}, 30_000);
afterAll(async () => { await app?.close(); await prisma?.$disconnect(); await socket.stop(); await db.close(); });

async function runningTask(name: string) {
  const user = await prisma.user.create({ data: { id: name, wallet: { create: { availableCredits: 100 } } } });
  const { task } = await createAiTask(prisma, user.id, { type: 'agent_chat', protocolVersion: 2,
    requestId: `request-${name}`, payload: { messages: [{ role: 'user', content: name }] } });
  const claimed = await claimNextAiTask(prisma, 'test-worker');
  expect(claimed?.id).toBe(task.id);
  const identity = { taskId: task.id, workerId: 'test-worker', attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! };
  const requestId = await reserveCredits(prisma, { userId: user.id, clientRequestId: task.requestId,
    capability: 'LLM', logicalModel: 'test-chat', credits: '10', description: 'test reservation', task: identity });
  return { task, user, identity, requestId };
}
const result = { choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] };

describe('durable Agent transport and billing', () => {
  beforeAll(async () => {
    const provider = await prisma.aiProviderChannel.create({ data: { name: 'runtime-stream-provider', kind: 'OPENAI_COMPATIBLE',
      baseUrl: 'https://8.8.8.8', capabilities: ['LLM'], apiKeyLast4: 'test',
      encryptedSecrets: encryptProviderSecrets({ apiKey: 'test-key', headers: {} }) } });
    const model = await prisma.aiModel.create({ data: { canonicalModelKey: 'runtime-stream-test', displayName: 'Runtime stream test',
      modality: 'chat', billingType: 'request', routingMode: 'MANAGED', enabled: true, visible: true, status: 'PUBLISHED' } });
    await prisma.aiModelRoute.create({ data: { canonicalModelId: model.id, provider: 'openai-compatible', channelId: provider.id,
      upstreamModelId: 'upstream-test', enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY' } });
    const price = await prisma.aiPriceVersion.create({ data: { canonicalModelId: model.id, version: 1,
      pricing: { billingType: 'request', creditsPerRequest: '3' } } });
    await prisma.aiModelPricing.create({ data: { canonicalModelId: model.id, currentVersionId: price.id } });
  });

  it('persists an upstream text delta before generation finishes and authorizes tools only after settlement', async () => {
    const owner = 'real-stream-owner';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100 } } } });
    const payload = { model: 'runtime-stream-test', messages: [{ role: 'user', content: 'hello' }] };
    const { task } = await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: 'real-stream-request', payload });
    const claimed = await claimNextAiTask(prisma, 'stream-worker');
    expect(claimed?.id).toBe(task.id);
    const identity = { taskId: task.id, workerId: 'stream-worker', attemptId: claimed!.attemptId! };
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let early!: () => void;
    const earlyDelta = new Promise<void>(resolve => { early = resolve; });
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      streamController = controller;
      controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello' } }] }) + '\n\n'));
    } });
    const upstream = vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', upstream);
    try {
      const execution = executeWalletAgentChat(prisma, { userId: owner, clientRequestId: task.requestId, ...payload }, {
        task: identity, onModelEvents: async events => {
          await appendRunningTaskEvents(prisma, identity, events);
          if (events.some(event => event.type === 'text.delta')) early();
        },
      });
      await Promise.race([earlyDelta, execution.then(() => { throw new Error('Model finalized before the first delta'); })]);
      const during = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(during.status).toBe('RUNNING');
      const partial = await readTaskEventPage(prisma, task.id, 0n);
      expect(partial.some(event => event.type === 'text.delta')).toBe(true);
      expect(partial.some(event => event.type === 'task.completed')).toBe(false);
      streamController.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [
        { index: 0, id: 'inspect-call', function: { name: 'inspect', arguments: '{}' } },
      ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 3 } }) + '\n\ndata: [DONE]\n\n'));
      streamController.close();
      await execution;
      const completed = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(completed.status).toBe('SUCCEEDED');
      expect(completed.result).toMatchObject({ choices: [{ message: { content: 'hello', tool_calls: [{ id: 'inspect-call' }] } }],
        usage: { walletCharge: { credits: '3.000000' } } });
      expect((await readTaskEventPage(prisma, task.id, 0n)).at(-1)?.type).toBe('task.completed');
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('ends an empty-wallet request before contacting a paid provider', async () => {
    const userId = 'empty-wallet';
    await prisma.user.create({ data: { id: userId, wallet: { create: { availableCredits: 0 } } } });
    const { task } = await createAiTask(prisma, userId, { type: 'agent_chat', protocolVersion: 2, requestId: 'empty-wallet-1',
      payload: { model: 'runtime-stream-test', messages: [{ role: 'user', content: 'empty' }] } });
    const claimed = await claimNextAiTask(prisma, 'empty-worker');
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    try {
      expect(await runClaimedModelTask(prisma, claimed!, { taskId: task.id, workerId: 'empty-worker',
        attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! })).toBe('failed');
      expect((await readTaskEventPage(prisma, task.id, 0n)).at(-1)).toMatchObject({
        type: 'task.failed', payload: { error: { code: 'INSUFFICIENT_CREDITS', message: expect.stringContaining('充值') } },
      });
      expect(await prisma.aiRequest.count({ where: { userId } })).toBe(0);
      expect(upstream).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('only translates an actual wallet rejection, not provider 402 text or a foreign error code', () => {
    expect(sanitizeTaskError(new CloudAiError('insufficient_credits', '授权钱包余额不足', 402)))
      .toMatchObject({ code: 'INSUFFICIENT_CREDITS', message: expect.stringContaining('请充值') });
    expect(sanitizeTaskError(new CloudAiError('insufficient_credits', '授权钱包余额不足', 402), true).message).toContain('联系企业主');
    expect(new SettlementCreditsRequired('1.00', true).message).toMatch(/联系企业主.*自动结算原请求/);
    expect(sanitizeTaskError(new CloudAiError('provider_request_failed', 'HTTP 402 insufficient_credits', 502)).code).toBe('UPSTREAM_UNAVAILABLE');
    expect(sanitizeTaskError(Object.assign(new Error('provider balance'), { code: 'insufficient_credits' })).code).toBe('TASK_FAILED');
  });

  it('ends streaming and polling on unpaid completion and settles the same receipt once after a sufficient top-up', async () => {
    const { task, user, identity, requestId } = await runningTask('postpaid-chat');
    await checkpointTaskCompletion(prisma, user.id, requestId, {
      chargedCredits: '105', completionResult: result, attachWalletCharge: true, task: identity,
    });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const headers = { authorization: `Bearer ${user.id}` };
    const url = `/v1/ai/tasks/${task.id}`;
    try {
      const resumed = { ...task, userId: user.id, resume: true as const, leaseToken: identity.leaseToken,
        retryCount: 0, createdAt: new Date() };
      expect(await runClaimedModelTask(prisma, resumed, identity)).toBe('failed');
      expect((await app.inject({ method: 'GET', url, headers })).json()).toMatchObject({
        status: 'failed', stage: 'awaiting_credits', error: { code: 'INSUFFICIENT_CREDITS_PENDING',
          requiredCredits: '95.000000', message: expect.stringContaining('请勿重复提交') },
      });
      const stream = await app.inject({ method: 'GET', url: url + '/events', headers });
      expect(stream.body).toContain('event: task.failed');
      expect(stream.body).toContain('INSUFFICIENT_CREDITS_PENDING');
      expect(await claimNextAiTask(prisma, 'busy-loop')).toBeNull();
      expect(await requeueFundedSettlements(prisma)).toBe(0);
      // There is a positive balance, but the pending settlement already
      // exceeds it. Another paid chat must not create a second unpaid bill.
      const { task: next } = await createAiTask(prisma, user.id, { type: 'agent_chat', protocolVersion: 2,
        requestId: 'postpaid-chat-next', payload: { model: 'runtime-stream-test', messages: [{ role: 'user', content: 'next' }] } });
      const blocked = await claimNextAiTask(prisma, 'next-worker');
      expect(await runClaimedModelTask(prisma, blocked!, { taskId: next.id, workerId: 'next-worker',
        attemptId: blocked!.attemptId!, leaseToken: blocked!.leaseToken! })).toBe('failed');
      expect((await readTaskEventPage(prisma, next.id, 0n)).at(-1)?.payload).toMatchObject({ error: { code: 'INSUFFICIENT_CREDITS' } });
      await cancelUserAiTask(prisma, user.id, task.id);
      await cleanupCompletedAiTasks(prisma, new Date(1));
      const pending = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(pending.completionCheckpoint).toMatchObject({ settlement: { completionResult: result } });
      expect(await prisma.walletLedger.count({ where: { requestId, type: 'CHARGE' } })).toBe(0);
      await prisma.wallet.update({ where: { userId: user.id }, data: { availableCredits: { increment: 5 } } });
      expect(await requeueFundedSettlements(prisma)).toBe(1);
      expect(await requeueFundedSettlements(prisma)).toBe(0);
      await cancelUserAiTask(prisma, user.id, task.id);
      await prisma.aiTask.update({ where: { id: task.id }, data: { heartbeatAt: new Date(0) } });
      const recovered = await claimNextAiTask(prisma, 'funded-worker');
      expect(recovered).toMatchObject({ resume: true, id: task.id });
      expect(await runClaimedModelTask(prisma, recovered!, { taskId: task.id, workerId: 'funded-worker',
        attemptId: recovered!.attemptId!, leaseToken: recovered!.leaseToken! })).toBe('completed');
      expect(await runClaimedModelTask(prisma, resumed, identity)).toBe('completed');
      const final = await app.inject({ method: 'GET', url: url + '/events', headers });
      expect(final.body).toContain('event: task.completed');
      expect(final.body).not.toContain('event: task.failed');
      expect((await app.inject({ method: 'GET', url, headers })).json()).toMatchObject({ status: 'succeeded', result });
      expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } })).availableCredits.toString()).toBe('0');
      expect(await prisma.walletLedger.count({ where: { requestId, type: 'CHARGE' } })).toBe(1);
      expect(upstream).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('commits completion, debit, settlement and terminal event in one transaction', async () => {
    const { task, user, identity, requestId } = await runningTask('atomic-complete');
    await appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: { blockIndex: 0, text: 'done' } }]);
    await settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result,
      breakdown: { totalCredits: '7' }, attachWalletCharge: true });
    const completed = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(completed.status).toBe('SUCCEEDED');
    expect(completed.result).toMatchObject({ ...result, usage: { walletCharge: { credits: '7.000000' } } });
    expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } })).availableCredits.toString()).toBe('93');
    expect(await prisma.aiBillingSettlement.count({ where: { requestId } })).toBe(1);
    const events = await readTaskEventPage(prisma, task.id, 0n);
    expect(events.map(event => event.sequence)).toEqual(['1', '2', '3']);
    expect(events.at(-1)).toMatchObject({ type: 'task.completed', payload: { resultAvailable: true, billingStatus: 'settled' } });
    await cancelUserAiTask(prisma, user.id, task.id);
    await failAiTask(prisma, task.id, 'test-worker', new Error('late failure'));
    expect((await prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('SUCCEEDED');
    expect(await prisma.walletLedger.count({ where: { requestId, type: 'CHARGE' } })).toBe(1);
  });

  it.each(['terminal event failure', 'post-response heartbeat failure'])('recovers %s through the real worker runner without another upstream request', async failure => {
    const owner = failure === 'terminal event failure' ? 'checkpoint-event-owner' : 'checkpoint-progress-owner';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100 } } } });
    const { task } = await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: `request-${owner}`,
      payload: { model: 'runtime-stream-test', messages: [{ role: 'user', content: 'checkpoint this result' }] } });
    const claimed = await claimNextAiTask(prisma, 'checkpoint-worker');
    const identity = { taskId: task.id, workerId: 'checkpoint-worker', attemptId: claimed!.attemptId! };
    if (failure === 'terminal event failure') await db.exec(`ALTER TABLE "AiTaskEvent" ADD CONSTRAINT "reject_checkpoint_completion" CHECK ("taskId" <> '${task.id}' OR "type" <> 'task.completed')`);
    const upstream = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'durable final output' }, finish_reason: 'stop' }] }),
      { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', upstream);
    const buffered: import('../src/modules/ai/task-events.js').PendingTaskEvent[] = [];
    try {
      expect(await runClaimedModelTask(prisma, claimed!, identity, { onModelEvents: async events => { buffered.push(...events); },
        pendingCheckpointEvents: async () => buffered.splice(0), onProgress: progress => {
          if (failure === 'post-response heartbeat failure' && progress.stage === 'aggregating') throw new Error('Simulated heartbeat DB outage');
        } })).toBe('settlement_pending');
      const pending = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(pending.status).toBe('RUNNING');
      expect(pending.stage).toBe('settlement_pending');
      expect(pending.completionCheckpoint).toMatchObject({ v: 1, settlement: { completionResult: { choices: [{ message: { content: 'durable final output' } }] } } });
      expect((await prisma.aiRequest.findUniqueOrThrow({ where: { id: pending.aiRequestId! } })).status).toBe('RESERVED');
      expect(await prisma.walletLedger.count({ where: { requestId: pending.aiRequestId!, type: 'CHARGE' } })).toBe(0);
      expect((await readTaskEventPage(prisma, task.id, 0n)).some(event => event.type === 'text.delta')).toBe(true);
      if (failure === 'terminal event failure') await db.exec('ALTER TABLE "AiTaskEvent" DROP CONSTRAINT "reject_checkpoint_completion"');
      await prisma.aiTask.update({ where: { id: task.id }, data: { heartbeatAt: new Date(0) } });
      const recovered = await claimNextAiTask(prisma, 'recovery-worker');
      expect(recovered?.id).toBe(task.id);
      expect(await runClaimedModelTask(prisma, recovered!, { taskId: task.id, workerId: 'recovery-worker', attemptId: recovered!.attemptId! })).toBe('completed');
      expect(upstream).toHaveBeenCalledTimes(1);
      const completed = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      expect(completed.status).toBe('SUCCEEDED');
      expect(completed.completionCheckpoint).toBeNull();
      expect(completed.result).toMatchObject({ choices: [{ message: { content: 'durable final output' } }] });
      expect(await prisma.walletLedger.count({ where: { requestId: pending.aiRequestId!, type: 'CHARGE' } })).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      if (failure === 'terminal event failure') await db.exec('ALTER TABLE "AiTaskEvent" DROP CONSTRAINT IF EXISTS "reject_checkpoint_completion"');
    }
  });

  it('never switches channels after a successful HTTP response already emitted model events', async () => {
    const owner = 'no-fallback-after-delta';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100 } } } });
    const model = await prisma.aiModel.findUniqueOrThrow({ where: { canonicalModelKey: 'runtime-stream-test' } });
    const channel = await prisma.aiProviderChannel.create({ data: { name: 'unused-fallback-channel', kind: 'OPENAI_COMPATIBLE', baseUrl: 'https://8.8.4.4',
      capabilities: ['LLM'], apiKeyLast4: 'test', encryptedSecrets: encryptProviderSecrets({ apiKey: 'test-key', headers: {} }) } });
    const route = await prisma.aiModelRoute.create({ data: { canonicalModelId: model.id, provider: 'openai-compatible', channelId: channel.id,
      upstreamModelId: 'fallback-model', priority: 2000, enabled: true, upstreamAvailable: true } });
    const { task } = await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: 'no-fallback-request',
      payload: { model: model.canonicalModelKey, messages: [{ role: 'user', content: 'no replay' }] } });
    const claimed = await claimNextAiTask(prisma, 'no-fallback-worker');
    const upstream = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'already visible' }, finish_reason: 'stop' }],
      status: 'failed', error: { message: 'Accepted request had a business failure' } }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', upstream);
    try {
      expect(await runClaimedModelTask(prisma, claimed!, { taskId: task.id, workerId: 'no-fallback-worker', attemptId: claimed!.attemptId! }, {
        onModelEvents: events => appendRunningTaskEvents(prisma, { taskId: task.id, workerId: 'no-fallback-worker', attemptId: claimed!.attemptId! }, events),
      })).toBe('failed');
      expect(upstream).toHaveBeenCalledTimes(1);
      expect((await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } })).error).toMatchObject({ code: 'UPSTREAM_RESULT_UNKNOWN' });
    } finally { vi.unstubAllGlobals(); await prisma.aiModelRoute.update({ where: { id: route.id }, data: { enabled: false } }); }
  });

  it('rolls the debit and completion back when the terminal event cannot be persisted', async () => {
    const { task, user, identity, requestId } = await runningTask('event-write-failure');
    await db.exec(`ALTER TABLE "AiTaskEvent" ADD CONSTRAINT "test_reject_completion" CHECK ("taskId" <> '${task.id}' OR "type" <> 'task.completed')`);
    try {
      await expect(settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result,
        breakdown: { totalCredits: '7' } })).rejects.toThrow();
      expect((await prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('RESERVED');
      expect((await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('RUNNING');
      expect(await prisma.walletLedger.count({ where: { requestId, type: 'CHARGE' } })).toBe(0);
      expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } })).availableCredits.toString()).toBe('90');
    } finally { await db.exec('ALTER TABLE "AiTaskEvent" DROP CONSTRAINT "test_reject_completion"'); }
    await settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result });
  });

  it('lets cancellation win before settlement and releases the reservation exactly once', async () => {
    const { task, user, identity, requestId } = await runningTask('cancel-first');
    await cancelUserAiTask(prisma, user.id, task.id);
    await cancelUserAiTask(prisma, user.id, task.id);
    await expect(settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result })).rejects.toMatchObject({ code: 'task_ownership_lost' });
    await expect(appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: { blockIndex: 0, text: 'late' } }])).rejects.toThrow();
    expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } })).availableCredits.toString()).toBe('100');
    expect(await prisma.walletLedger.count({ where: { requestId, type: 'RELEASE' } })).toBe(1);
    expect((await readTaskEventPage(prisma, task.id, 0n)).at(-1)?.type).toBe('task.cancelled');
  });

  it('fences a stale execution even when the same worker process owns the successor lease', async () => {
    const { task, user, identity, requestId } = await runningTask('lease-fence-owner');
    await prisma.aiTask.update({ where: { id: task.id }, data: { leaseToken: 'successor-lease' } });
    await expect(appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: { blockIndex: 0, text: 'late stale output' } }])).rejects.toThrow('ownership');
    await expect(settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result })).rejects.toMatchObject({ code: 'task_ownership_lost' });
    await settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: { ...identity, leaseToken: 'successor-lease' }, completionResult: result });
    expect((await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('SUCCEEDED');
  });

  it('arbitrates competing cancellation and finalization from independent Prisma clients', async () => {
    const { task, user, identity, requestId } = await runningTask('cancel-finalize-race');
    const other = new PrismaClient({ datasourceUrl: `postgresql://postgres@${socket.getServerConn()}/postgres?sslmode=disable&connection_limit=1` });
    try {
      await Promise.allSettled([
        settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result }),
        cancelUserAiTask(other, user.id, task.id),
      ]);
      const terminal = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
      const request = await prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } });
      const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId: user.id } });
      expect(['SUCCEEDED', 'CANCELLED']).toContain(terminal.status);
      if (terminal.status === 'SUCCEEDED') {
        expect(request.status).toBe('SUCCEEDED');
        expect(wallet.availableCredits.toString()).toBe('93');
        expect(terminal.result).toMatchObject(result);
      } else {
        expect(request.status).toBe('FAILED');
        expect(wallet.availableCredits.toString()).toBe('100');
        expect(terminal.result).toBeNull();
      }
      const terminalEvents = (await readTaskEventPage(prisma, task.id, 0n)).filter(event => event.type === 'task.completed' || event.type === 'task.cancelled');
      expect(terminalEvents).toHaveLength(1);
    } finally { await other.$disconnect(); }
  });

  it('refreshes the request link when cancellation originally read a stale task snapshot', async () => {
    const owner = 'cancel-reserve-read-race';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100 } } } });
    const { task } = await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: 'cancel-reserve-race-request',
      payload: { messages: [{ role: 'user', content: 'reserve race' }] } });
    const claimed = await claimNextAiTask(prisma, 'reserve-worker');
    const identity = { taskId: task.id, workerId: 'reserve-worker', attemptId: claimed!.attemptId! };
    // Inject the snapshot a concurrent READ COMMITTED query may have seen before
    // reserve committed. Subsequent queries use the real database and row lock.
    const stale = { ...claimed! };
    const requestId = await reserveCredits(prisma, { userId: owner, clientRequestId: task.requestId, capability: 'LLM',
      logicalModel: 'test-chat', credits: '10', description: 'racing reserve', task: identity });
    let injected = false;
    const reader = prisma.$extends({ query: { aiTask: { async findFirst({ args, query }) {
      if (!injected && args.where?.id === task.id) { injected = true; return stale; }
      return query(args);
    } } } });
    await cancelUserAiTask(reader as unknown as PrismaClient, owner, task.id);
    expect(injected).toBe(true);
    expect((await prisma.aiRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe('FAILED');
    expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: owner } })).availableCredits.toString()).toBe('100');
    expect(await prisma.walletLedger.count({ where: { requestId, type: 'RELEASE' } })).toBe(1);
  });

  it('returns the same task on matching payloads and 409 on an altered payload', async () => {
    await prisma.user.create({ data: { id: 'idempotency-owner' } });
    const payload = { type: 'agent_chat' as const, protocolVersion: 2 as const, requestId: 'idempotency-request', payload: { messages: [{ role: 'user', content: 'same' }] } };
    const first = await createAiTask(prisma, 'idempotency-owner', payload);
    const again = await createAiTask(prisma, 'idempotency-owner', payload);
    expect(again.task.id).toBe(first.task.id);
    const response = await app.inject({ method: 'POST', url: '/v1/ai/tasks', headers: { authorization: 'Bearer idempotency-owner' },
      payload: { ...payload, payload: { messages: [{ role: 'user', content: 'different' }] } } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toBe('idempotency_conflict');
    await cancelUserAiTask(prisma, 'idempotency-owner', first.task.id);
  });

  it('never releases another request when a new task collides with an existing billing identity', async () => {
    const owner = 'unowned-reservation-owner';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100 } } } });
    const clientRequestId = 'existing-billing-identity';
    const original = await reserveCredits(prisma, { userId: owner, clientRequestId, capability: 'LLM',
      logicalModel: 'test-chat', credits: '10', description: 'another request reservation' });
    const { task } = await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: clientRequestId,
      payload: { messages: [{ role: 'user', content: 'new task' }] } });
    const claimed = await claimNextAiTask(prisma, 'collision-worker');
    expect(claimed?.id).toBe(task.id);
    const identity = { taskId: task.id, workerId: 'collision-worker', attemptId: claimed!.attemptId! };
    await expect(reserveCredits(prisma, { userId: owner, clientRequestId, capability: 'LLM', logicalModel: 'test-chat',
      credits: '10', description: 'colliding reservation', task: identity })).rejects.toMatchObject({ code: 'duplicate_request' });
    await failAiTask(prisma, task.id, 'collision-worker', new Error('duplicate reservation'));
    expect((await prisma.aiRequest.findUniqueOrThrow({ where: { id: original } })).status).toBe('RESERVED');
    expect((await prisma.wallet.findUniqueOrThrow({ where: { userId: owner } })).availableCredits.toString()).toBe('90');
    expect(await prisma.walletLedger.count({ where: { requestId: original, type: 'RELEASE' } })).toBe(0);
  });

  it('replays persisted events only after the owned cursor without invoking upstream work', async () => {
    const { task, user, identity } = await runningTask('replay-owner');
    await appendRunningTaskEvents(prisma, identity, [{ type: 'block.start', payload: { blockIndex: 0, kind: 'text' } },
      { type: 'text.delta', payload: { blockIndex: 0, text: 'one' } }]);
    await failAiTask(prisma, task.id, 'test-worker', Object.assign(new Error('Unknown upstream outcome'), { code: 'agent_upstream_result_unknown' }));
    const url = `/v1/ai/tasks/${task.id}/events`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer another-owner' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${user.id}`, 'last-event-id': 'another-task:1' } })).statusCode).toBe(400);
    const response = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${user.id}`, 'last-event-id': `${task.id}:2` } });
    expect(response.statusCode).toBe(200);
    const events = response.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(events.map(event => event.sequence)).toEqual(['3', '4']);
    expect(events.at(-1)).toMatchObject({ type: 'task.failed', payload: { upstreamOutcome: 'unknown', error: { code: 'UPSTREAM_RESULT_UNKNOWN' } } });
    expect(await prisma.aiTask.count({ where: { userId: user.id } })).toBe(1);
    expect(() => parseTaskEventCursor(task.id, `${task.id}:9223372036854775808`)).toThrow();
  });

  it('tails durable events after a notification connection is unavailable without cancelling the task', async () => {
    const { task, user, identity, requestId } = await runningTask('notification-fallback-owner');
    // The API listener uses setup-env's unavailable localhost database; this Prisma client uses PGlite.
    const stream = app.inject({ method: 'GET', url: `/v1/ai/tasks/${task.id}/events`,
      headers: { authorization: `Bearer ${user.id}`, 'last-event-id': `${task.id}:1` } });
    const response = Promise.resolve(stream);
    await new Promise(resolve => setTimeout(resolve, 30));
    await appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: { blockIndex: 0, text: 'recovered' } }]);
    await settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result });
    const received = await response;
    expect(received.statusCode).toBe(200);
    const events = received.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(events.map(event => event.type)).toEqual(['text.delta', 'task.completed']);
    expect((await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('SUCCEEDED');
  });

  it('bounds queued and active tasks per account before accepting more payloads', async () => {
    const owner = 'admission-quota-owner';
    await prisma.user.create({ data: { id: owner } });
    const accepted = [];
    for (let index = 0; index < 8; index += 1) accepted.push((await createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2,
      requestId: `quota-request-${index}`, payload: { messages: [{ role: 'user', content: 'queued' }] } })).task);
    await expect(createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2, requestId: 'quota-request-extra',
      payload: { messages: [{ role: 'user', content: 'overflow' }] } })).rejects.toMatchObject({ code: 'task_capacity_exceeded', statusCode: 429 });
    expect(await prisma.aiTask.count({ where: { userId: owner } })).toBe(8);
    for (const task of accepted) await cancelUserAiTask(prisma, owner, task.id);
  });

  it('caps model event storage while still allowing a terminal failure event', async () => {
    const { task, identity } = await runningTask('event-cap-owner');
    await prisma.aiTask.update({ where: { id: task.id }, data: { eventBytes: MAX_TASK_EVENT_BYTES } });
    await expect(appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: { blockIndex: 0, text: 'overflow' } }])).rejects.toThrow('capacity');
    await failAiTask(prisma, task.id, identity.workerId, new Error('event capacity exceeded'));
    expect((await readTaskEventPage(prisma, task.id, 0n)).at(-1)?.type).toBe('task.failed');
  });

  it('expires old event/result payloads while retaining the original idempotency tombstone', async () => {
    const { task, user, identity, requestId } = await runningTask('retention-owner');
    await settleCredits(prisma, user.id, requestId, { chargedCredits: '7', task: identity, completionResult: result });
    await prisma.aiTask.update({ where: { id: task.id }, data: { completedAt: new Date('2026-01-01') } });
    await cleanupCompletedAiTasks(prisma, new Date('2026-02-01'));
    const archived = await prisma.aiTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.result).toBeNull();
    expect(archived.payload).toEqual({});
    expect(await prisma.aiTaskEvent.count({ where: { taskId: task.id } })).toBe(0);
    const reused = await createAiTask(prisma, user.id, { type: 'agent_chat', protocolVersion: 2, requestId: task.requestId,
      payload: { messages: [{ role: 'user', content: 'retention-owner' }] } });
    expect(reused.task.id).toBe(task.id);
    expect(reused.created).toBe(false);
    expect((await app.inject({ method: 'GET', url: `/v1/ai/tasks/${task.id}/events`, headers: { authorization: `Bearer ${user.id}` } })).statusCode).toBe(410);
    expect(await prisma.walletLedger.count({ where: { requestId, type: 'CHARGE' } })).toBe(1);
  });
});
