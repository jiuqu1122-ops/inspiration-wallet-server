import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { aiRoutes } from '../src/modules/ai/routes.js';
import { claimNextAiTask } from '../src/modules/ai/task-service.js';
import { runClaimedModelTask } from '../src/modules/ai/model-task-runner.js';

const db = new PGlite();
const socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 });
let prisma: PrismaClient;
let app: FastifyInstance;
const modelKey = 'legacy-compat-model';
const payload = { model: modelKey, messages: [{ role: 'user', content: 'legacy request' }] };
const legacyResult = { choices: [{ message: { role: 'assistant', content: 'historical answer' } }] };

beforeAll(async () => {
  const root = new URL('../prisma/migrations/', import.meta.url);
  const migrations = (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of migrations) {
    if (entry.name === '20261210000000_agent_runtime_transport') {
      // These records exist under the production schema BEFORE the new migration.
      await db.exec(`INSERT INTO "User" ("id", "updatedAt") VALUES ('upgrade-owner', CURRENT_TIMESTAMP);
        INSERT INTO "Wallet" ("userId", "availableCredits", "updatedAt") VALUES ('upgrade-owner', 100, CURRENT_TIMESTAMP);`);
      await db.query(`INSERT INTO "AiTask" ("id", "userId", "type", "requestId", "payload", "updatedAt")
        VALUES ('upgrade-queued', 'upgrade-owner', 'AGENT_CHAT', 'upgrade-queued-request', $1::jsonb, CURRENT_TIMESTAMP)`, [JSON.stringify(payload)]);
      await db.query(`INSERT INTO "AiTask" ("id", "userId", "type", "status", "stage", "progress", "requestId", "payload", "result", "completedAt", "updatedAt")
        VALUES ('upgrade-completed', 'upgrade-owner', 'AGENT_CHAT', 'SUCCEEDED', 'completed', 100,
        'upgrade-completed-request', $1::jsonb, $2::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, [JSON.stringify(payload), JSON.stringify(legacyResult)]);
    }
    await db.exec(await readFile(new URL(`${entry.name}/migration.sql`, root), 'utf8'));
  }
  await socket.start();
  prisma = new PrismaClient({ datasourceUrl: `postgresql://postgres@${socket.getServerConn()}/postgres?sslmode=disable&connection_limit=1` });
  const provider = await prisma.aiProviderChannel.create({ data: { name: 'legacy-compat-provider', kind: 'OPENAI_COMPATIBLE',
    baseUrl: 'https://8.8.8.8', capabilities: ['LLM'], apiKeyLast4: 'test',
    encryptedSecrets: encryptProviderSecrets({ apiKey: 'local-test-key', headers: {} }) } });
  const model = await prisma.aiModel.create({ data: { canonicalModelKey: modelKey, displayName: 'Legacy compatibility fixture',
    modality: 'chat', billingType: 'request', routingMode: 'MANAGED', enabled: true, visible: true, status: 'PUBLISHED' } });
  await prisma.aiModelRoute.create({ data: { canonicalModelId: model.id, provider: 'openai-compatible', channelId: provider.id,
    upstreamModelId: 'legacy-upstream', enabled: true, upstreamAvailable: true, healthStatus: 'HEALTHY' } });
  const price = await prisma.aiPriceVersion.create({ data: { canonicalModelId: model.id, version: 1,
    pricing: { billingType: 'request', creditsPerRequest: '3' } } });
  await prisma.aiModelPricing.create({ data: { canonicalModelId: model.id, currentVersionId: price.id } });
  app = Fastify();
  app.decorate('prisma', prisma);
  app.decorate('authenticateAccessToken', async (request, reply) => {
    const owner = request.headers.authorization?.replace('Bearer ', '');
    if (!owner) { await reply.code(401).send(); return; }
    request.user = { sub: owner } as typeof request.user;
  });
  await app.register(aiRoutes, { prefix: '/v1/ai' });
}, 30_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await app?.close(); await prisma?.$disconnect(); await socket.stop(); await db.close(); });

const headers = { authorization: 'Bearer upgrade-owner' };
const snapshot = (id: string) => app.inject({ method: 'GET', url: `/v1/ai/tasks/${id}`, headers });
function upstream() {
  const request = vi.fn(async () => new Response(JSON.stringify({ model: 'legacy-upstream',
    choices: [{ message: { role: 'assistant', content: 'compatible answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 2 } }), { headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', request);
  return request;
}
async function execute(id: string) {
  const task = await claimNextAiTask(prisma, 'compat-worker');
  expect(task?.id).toBe(id);
  return runClaimedModelTask(prisma, task!, { taskId: id, workerId: 'compat-worker',
    attemptId: task!.attemptId!, leaseToken: task!.leaseToken! });
}

describe('old desktop task protocol after the additive transport migration', () => {
  it('preserves historical results and processes a task queued before migration', async () => {
    const history = await snapshot('upgrade-completed');
    expect(history.statusCode).toBe(200);
    expect(history.json()).toMatchObject({ taskId: 'upgrade-completed', protocolVersion: 1,
      status: 'succeeded', result: legacyResult });
    const queued = await prisma.aiTask.findUniqueOrThrow({ where: { id: 'upgrade-queued' } });
    expect(queued).toMatchObject({ protocolVersion: 1, payloadHash: null, attemptId: null });
    const post = upstream();
    expect(await execute(queued.id)).toBe('completed');
    expect(post).toHaveBeenCalledOnce();
    expect((await snapshot(queued.id)).json()).toMatchObject({ status: 'succeeded', progress: 100,
      result: { choices: [{ message: { content: 'compatible answer' } }], usage: { walletCharge: { credits: '3.000000' } } } });
    expect(await prisma.aiTaskEvent.count({ where: { taskId: queued.id } })).toBe(0);
  });

  it('accepts an unchanged old POST, polls its result and reuses its request without another debit', async () => {
    const input = { type: 'agent_chat', requestId: 'legacy-post-request', payload };
    const accepted = await app.inject({ method: 'POST', url: '/v1/ai/tasks', headers, payload: input });
    expect(accepted.statusCode).toBe(202);
    const id = accepted.json().taskId as string;
    expect((await snapshot(id)).json()).toMatchObject({ status: 'queued', protocolVersion: 1 });
    const post = upstream();
    expect(await execute(id)).toBe('completed');
    const repeated = await app.inject({ method: 'POST', url: '/v1/ai/tasks', headers, payload: input });
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json()).toMatchObject({ taskId: id, status: 'succeeded', protocolVersion: 1 });
    expect(post).toHaveBeenCalledOnce();
    const requests = await prisma.aiRequest.findMany({ where: { userId: 'upgrade-owner', clientRequestId: input.requestId } });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.chargedCredits.toFixed(6)).toBe('3.000000');
    expect(await prisma.walletLedger.count({ where: { userId: 'upgrade-owner', requestId: requests[0]!.id, type: 'CHARGE' } })).toBe(1);
    const events = await app.inject({ method: 'GET', url: `/v1/ai/tasks/${id}/events`, headers });
    expect(events.statusCode).toBe(409);
    expect((await snapshot(id)).json()).toMatchObject({ status: 'succeeded', result: { choices: [{ message: { content: 'compatible answer' } }] } });
  });

  it.each(['agent_chat', 'inspiration_analysis'] as const)('keeps old %s cancellation and owner isolation without a provider request', async type => {
    const input = { type, requestId: `legacy-cancel-${type}`, payload: type === 'agent_chat' ? payload
      : { itemId: 'legacy-item', imageSource: 'data:image/png;base64,dGVzdA==' } };
    const accepted = await app.inject({ method: 'POST', url: '/v1/ai/tasks', headers, payload: input });
    expect(accepted.statusCode).toBe(202);
    const id = accepted.json().taskId as string;
    expect((await app.inject({ method: 'GET', url: `/v1/ai/tasks/${id}`, headers: { authorization: 'Bearer other-account' } })).statusCode).toBe(404);
    const cancelled = await app.inject({ method: 'DELETE', url: `/v1/ai/tasks/${id}`, headers });
    expect(cancelled.statusCode).toBe(200);
    expect((await snapshot(id)).json()).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
    expect(await prisma.aiRequest.count({ where: { userId: 'upgrade-owner', clientRequestId: input.requestId } })).toBe(0);
    expect(await prisma.aiTaskEvent.count({ where: { taskId: id } })).toBe(0);
  });
});
