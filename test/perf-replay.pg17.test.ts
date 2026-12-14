import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { isolatedPg17 } from './isolated-pg17.js';
import { env } from '../src/config/env.js';
import { aiRoutes } from '../src/modules/ai/routes.js';
import * as tasks from '../src/modules/ai/task-service.js';
import { appendRunningTaskEvents } from '../src/modules/ai/task-events.js';
import { executeWalletAgentChat } from '../src/modules/ai/service.js';
import { executeWalletImageGeneration } from '../src/modules/ai/image-service.js';
import { encryptProviderSecrets } from '../src/lib/provider-secrets.js';
import { claimVideoTask, processVideoTask, recoverVideoSettlement } from '../src/modules/ai/video-worker.js';
import { listPublishedInspirationShares } from '../src/modules/inspiration-space/service.js';

import { ensureAiCatalogSeeded } from '../src/modules/ai/catalog-seed.js';
vi.mock('../src/modules/ai/image-result-store.js', async original => ({
  ...await original<typeof import('../src/modules/ai/image-result-store.js')>(),
  createImageResultFromResponse: async () => 'https://persisted.example/direct-result.png',
}));
vi.mock('../src/modules/storage/service.js', () => {
  const objects = new Set<string>();
  return { storageService: { providerName: 'tencent-cos', rewriteStoredUrls: (x: unknown) => x,
    uploadMedia: async ({ namespace, filename }: { namespace: string; filename: string }) => {
      const key = namespace + '/' + filename;
      objects.add(key);
      return key;
    }, exists: async (key: string) => objects.has(key),
    getDownloadUrl: () => 'https://cos.example.test/out',
  } };
});

it.skipIf(!process.env.PERF_POSTGRES_URL || !process.env.PERF_REPLAY)('controlled PG17 replay', async () => {
  const db = await isolatedPg17();
  const { prisma, sql } = db;
  const app = Fastify();
  const originalUrl = env.DATABASE_URL;
  const http = globalThis.fetch;
  const out = (name: string, value: unknown) => process.stdout.write('MEASURE ' + name + ' ' + JSON.stringify(value)+'\n');
  const now = () => performance.now();
  const rss = () => Math.round(process.resourceUsage().maxRSS / 1024);
  let queries = 0;
  let capture = false;
  const selects: { query: string; params: string }[] = [];
  prisma.$on('query', e => {
    queries++;
    if (capture && e.query.trimStart().startsWith('SELECT') && !e.query.includes('FOR UPDATE')) {
      selects.push({ query: e.query, params: e.params });
    }
  });
  // Replay only read-only SQL from these synthetic fixtures in pg text format.
  // Never print SQL, inputs or row contents.
  async function wire(name: string) {
    capture = false;
    const shapes = [];
    for (const e of selects.splice(0)) {
      const socket = (sql as unknown as { connection: { stream: { bytesRead: number } } }).connection.stream;
      const before = socket.bytesRead;
      const res = await sql.query(e.query, JSON.parse(e.params));
      shapes.push({ cols: res.fields.length, rows: res.rowCount, bytes: socket.bytesRead - before });
    }
    out(name, shapes);
  }
  async function stats() {
    const { rows: [r] } = await sql.query(`SELECT sum(calls) AS n, sum(shared_blks_hit) AS hit,
      sum(shared_blks_read) AS rd, sum(total_exec_time) AS ms FROM pg_stat_statements
      WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND query NOT LIKE '%pg_stat_statements%'`);
    return { calls: +r.n, hit: +r.hit, read: +r.rd, ms: +r.ms };
  }
  async function measure(name: string, fn: () => Promise<unknown>) {
    const start = await stats();
    const t = now(), q = queries;
    await fn();
    const elapsed = now() - t;
    const end = await stats();
    out(name, { wallMs: +elapsed.toFixed(2), queries: queries-q, statements: end.calls-start.calls,
      hit: end.hit-start.hit, read: end.read-start.read, pgMs: +(end.ms-start.ms).toFixed(2), peakMiB: rss() });
  }
  try {
    await sql.query('CREATE EXTENSION pg_stat_statements');
    out('environment', { node: process.version, pg: db.version });
    const evictions = async () => (await sql.query('SELECT dealloc FROM pg_stat_statements_info')).rows[0].dealloc;
    const initialEvictions = await evictions();
    env.DATABASE_URL = db.url;
    app.decorate('prisma', prisma);
    app.decorate('authenticateAccessToken', async req => {
      req.user = { sub: req.headers.authorization!.slice(7) } as typeof req.user;
    });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    const host = await app.listen({ host: '127.0.0.1', port: 0 });
    const owner = 'perf-owner';
    await prisma.user.create({ data: { id: owner, wallet: { create: { availableCredits: 100000 } } } });
    const headers = { authorization: 'Bearer ' + owner };
    const channel = async (name: string, kind: 'NEW_API' | 'MINIMAX' | 'OPENAI_COMPATIBLE', cap: string, ip: string) =>
      prisma.aiProviderChannel.create({ data: { name, kind, baseUrl: 'https://' + ip, capabilities: [cap],
        apiKeyLast4: 'test', encryptedSecrets: encryptProviderSecrets({ apiKey: 'test-key', headers: {} }) } });
    await channel('native-video-test', 'MINIMAX', 'VIDEO_MINIMAX', '8.8.4.4');
    await ensureAiCatalogSeeded(prisma);
    for (const image of [true, false]) {
      const provider = image ? await channel('image', 'NEW_API', 'IMAGE', '9.9.9.9')
        : await channel('chat', 'OPENAI_COMPATIBLE', 'LLM', '8.8.8.8');
      const billingType = image ? 'image_resolution' : 'request';
      const model = await prisma.aiModel.create({ data: {
        canonicalModelKey: image ? 'image-2-5-fixture' : 'runtime-stream-test', displayName: 'Fixture',
        modality: image ? 'image' : 'chat', billingType, routingMode: 'MANAGED', enabled: true, visible: true,
        status: 'PUBLISHED', ...(image ? { capabilities: { supportedResolutions: ['2k'],
          supportedAspectRatios: ['16:9'], supportedQualities: ['high', 'max'], qualityParameter: 'quality',
          outputMode: 'single_asset', maxOutputImages: 1, billingMode: 'per_request' } } : {}),
      } });
      const route = await prisma.aiModelRoute.create({ data: {
        canonicalModelId: model.id, channelId: provider.id, enabled: true, upstreamAvailable: true,
        healthStatus: 'HEALTHY', ...(image ? { provider: 'NEW_API', upstreamModelId: 'gpt-image-2.5',
          adapterKey: 'GENERIC_OPENAI_IMAGE', executionMode: 'TASK', executionConfig: { profile: 'GENERIC_TASK',
            submitEndpoint: '/v1/images/generations', statusEndpointTemplate: '/tasks/{taskId}' } }
          : { provider: 'openai-compatible', upstreamModelId: 'upstream-test' }),
      } });
      await prisma.aiModel.update({ where: { id: model.id }, data: { defaultRouteId: route.id } });
      const price = await prisma.aiPriceVersion.create({ data: { canonicalModelId: model.id, version: 1,
        pricing: image ? { billingType, creditsPerImageByResolution: { '2k': '25' } }
          : { billingType, creditsPerRequest: '3' } } });
      await prisma.aiModelPricing.create({ data: { canonicalModelId: model.id, currentVersionId: price.id } });
    }
    let videos = 0;
    vi.stubGlobal('fetch', async (resource: string | URL, init?: RequestInit) => {
      const url = new URL(String(resource));
      if (url.hostname === '8.8.8.8') {
        const body = new ReadableStream({ async start(controller) {
          for (let i=0; i<6; i++) {
            await sleep(100);
            const chunk = { choices: [{ delta: { content: 'x' }, ...(i === 5 ? { finish_reason: 'stop' } : {}) }] };
            controller.enqueue(Buffer.from('data: '+JSON.stringify(chunk)+'\n\n'));
          }
          controller.enqueue(Buffer.from('data: [DONE]\n\n'));
          controller.close();
        } });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      await sleep(30);
      if (url.hostname === '9.9.9.9') return Response.json({ data: [{
        b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nYQAAAAASUVORK5CYII=',
      }] });
      if (url.hostname === '1.1.1.1') return new Response(
        Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'),
        { headers: { 'content-type': 'video/mp4' } });
      if (url.hostname !== '8.8.4.4') throw new Error('Unexpected upstream');
      if (init?.method === 'POST') return Response.json({ task_id: 'v-' + (++videos) });
      return Response.json({ task: { id: url.pathname.split('/').at(-1), status: 'succeeded',
        content: { url: 'https://1.1.1.1/out.mp4' } } });
    });
    const times: Record<string, number[]> = { first: [], gap: [], image: [], video: [] };
    async function agent(n: number) {
      const t = now();
      const payload = { model: 'runtime-stream-test', messages: [{ role: 'user' as const, content: 'x'.repeat(64*1024) }] };
      const { task } = await tasks.createAiTask(prisma, owner, { type: 'agent_chat', protocolVersion: 2,
        requestId: 'agent-replay-' + n, payload });
      const claimed = await tasks.claimNextAiTask(prisma, 'worker');
      expect(claimed?.id).toBe(task.id);
      const identity = { taskId: task.id, workerId: 'worker', attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! };
      const read = (async () => {
        const res = await http(host + '/v1/ai/tasks/' + task.id + '/events', { headers, signal: AbortSignal.timeout(8000) });
        expect(res.status).toBe(200);
        let buf = '', previous = 0, count = 0;
        for await (const part of res.body!) {
          buf += Buffer.from(part).toString();
          const events = buf.split('\n\n');
          buf = events.pop()!;
          for (const event of events) if (event.includes('event: text.delta')) {
            const at = now();
            times[previous ? 'gap' : 'first']!.push(at - (previous || t));
            previous = at;
            count++;
          }
        }
        expect(count).toBe(6);
      })();
      await Promise.all([read, executeWalletAgentChat(prisma, { userId: owner, clientRequestId: task.requestId, ...payload },
        { task: identity, onModelEvents: async events => { await appendRunningTaskEvents(prisma, identity, events); } })]);
    }
    async function image(n: number) {
      const t = now();
      const result = await executeWalletImageGeneration(prisma, { userId: owner, clientRequestId: 'image-replay-' + n,
        model: 'image-2-5-fixture', prompt: 'fixture', inputImages: [], aspectRatio: '16:9', resolution: '2k',
        quality: 'max', outputFormat: 'jpg', count: 1 });
      expect(result.chargedCredits).toBe('25.000000');
      times.image!.push(now()-t);
    }
    async function video(n: number) {
      const t = now();
      const clientRequestId = 'video-replay-' + n;
      const res = await app.inject({ method: 'POST', url: '/v1/ai/videos', headers,
        payload: { clientRequestId, count: 1, model: 'minimax-h3', provider: 'minimax',
          prompt: 'fixture', resolution: '2K', duration: 5, aspectRatio: '16:9' } });
      expect(res.statusCode, res.json().error).toBe(200);
      for (let i=0; i<2; i++) {
        // Advance the test worker's due horizon only. No production interval changes.
        const task = await claimVideoTask(prisma, i ? new Date(Date.now()+60000) : new Date());
        expect(task).not.toBeNull();
        await processVideoTask(prisma, task!);
      }
      const lookup = await app.inject({ url: '/v1/ai/videos/by-request/' + clientRequestId, headers });
      expect(lookup.json().status).toBe('succeeded');
      times.video!.push(now()-t);
    }
    await measure('mixed', async () => {
      for (let i=0; i<5; i++) {
        const all = await Promise.allSettled([agent(i), image(i), video(i)]);
        for (const r of all) if (r.status === 'rejected') throw r.reason;
      }
    });
    for (const [key, values] of Object.entries(times)) {
      const sorted = values.sort((a,b) => a-b);
      out(key, { count: values.length, median: +sorted[Math.floor(values.length/2)]!.toFixed(2),
        max: +sorted.at(-1)!.toFixed(2) });
    }
    out('balance', await prisma.wallet.findFirst({ select: { availableCredits: true, reservedCredits: true, lifetimeConsumed: true } }));
    out('ledger', await prisma.walletLedger.groupBy({ by: ['type'], _count: true, _sum: { amount: true } }));
    const legacy = await prisma.aiTask.create({ data: {
      id: 'legacy-replay-001', userId: owner, type: 'AGENT_CHAT', requestId: 'legacy-request-001',
      protocolVersion: 1, status: 'SUCCEEDED', result: { message: 'done' }, payload: { internal: true },
      createdAt: new Date(1), updatedAt: new Date(2), startedAt: new Date(3), completedAt: new Date(4),
    } });
    const legacyPath = '/v1/ai/tasks/' + legacy.id;
    const byId = await app.inject({ url: legacyPath, headers });
    const byRequest = await app.inject({ url: '/v1/ai/tasks/by-request/agent_chat/' + legacy.requestId, headers });
    const unsupported = await app.inject({ url: legacyPath + '/events', headers });
    expect(byId.statusCode).toBe(200);
    expect(byId.json()).toEqual(tasks.serializeAiTask(legacy));
    expect(byRequest.json()).toEqual(byId.json());
    expect(unsupported.statusCode).toBe(409);
    const { createHash } = await import('node:crypto');
    out('legacy', { code: byId.statusCode, stream: unsupported.statusCode,
      digest: createHash('sha256').update(byId.body).digest('hex') });
    await prisma.aiTask.create({ data: { id: 'claim', userId: owner, type: 'AGENT_CHAT', requestId: 'claim',
      payload: { p: 'p'.repeat(262144) } } });
    capture = true;
    await measure('claim', () => tasks.claimNextAiTask(prisma, 'claim-owner'));
    await sql.query(`UPDATE "AiTask" SET status='QUEUED',"startedAt"=null,"workerId"=null,
      "heartbeatAt"=null,"leaseToken"=null,"attemptId"=null,stage='queued' WHERE id='claim'`);
    await wire('claimSelects');
    await sql.query(`INSERT INTO "AiTask" (id,"userId",type,status,payload,result,error,"completionCheckpoint",
      "requestId","protocolVersion","updatedAt","completedAt")
      SELECT 'big-'||i,'perf-owner','AGENT_CHAT','SUCCEEDED',jsonb_build_object('p', repeat('p',262144)),
        jsonb_build_object('r',repeat('r',262144)),jsonb_build_object('e',repeat('e',65536)),
        jsonb_build_object('c',repeat('c',458752)), 'big-'||i,2,now(),timestamp '2020-01-01'
      FROM generate_series(1,32) i`);
    type Read = typeof tasks.findUserAiTask;
    const mod = tasks as unknown as Record<string, Read>;
    const status = 'findTaskStreamStatus' in mod ? mod.findTaskStreamStatus! : tasks.findUserAiTask;
    const start = 'findTaskStreamStart' in mod ? mod.findTaskStreamStart! : tasks.findUserAiTask;
    capture = true;
    await start(prisma,owner,'big-1');
    await status(prisma,owner,'big-1');
    await tasks.findUserAiTask(prisma,owner,'big-1');
    await wire('start/status/snapshot');
    await measure('status64', async () => {
      for (let i=0; i<16; i++) await Promise.all([1,2,3,4].map(j=>status(prisma, owner, 'big-'+j)));
    });
    capture = true;
    await sql.query(`CREATE TEMP TABLE originals AS SELECT * FROM "AiTask" WHERE id LIKE 'big-%'`);
    await measure('archive32', () => tasks.cleanupCompletedAiTasks(prisma, new Date('2021-01-01')));
    // Restore just this fixture after the timed operation to measure the original result set.
    await sql.query(`DELETE FROM "AiTask" WHERE id LIKE 'big-%'; INSERT INTO "AiTask" SELECT * FROM originals`);
    await wire('archiveCandidate');
    await sql.query(`INSERT INTO "InspirationShare" (id,kind,status,title,"authorName","fileName","jsonPayload","updatedAt","publishedAt")
      SELECT 's'||i,'WORKFLOW','PUBLISHED','w','user','w',jsonb_build_object('nodes',repeat('n',262144)),now(),now()
      FROM generate_series(1,24) i`);
    capture = true;
    await measure('share24',()=>listPublishedInspirationShares(prisma, { limit: 24 }));
    await wire('share');
    await sql.query(`INSERT INTO "AiRequest" (id,"userId","clientRequestId",capability,"logicalModel",status,"chargedCredits","videoDispatch","createdAt")
      SELECT 'r'||i,'perf-owner','r'||i, (CASE WHEN i%20=0 THEN 'VIDEO' ELSE 'LLM' END)::"AiCapability",
        'fixture','SUCCEEDED',1,CASE WHEN i%20=0 AND i%200<>0 THEN 'opaque' END,
        timestamp '2024-01-01'+i*interval '1s' FROM generate_series(1,20000) i;
      INSERT INTO "AiVideoTask" (id,"requestId","outputIndex",status,"updatedAt")
      SELECT (CASE WHEN i%200=0 THEN 'video-legacy-' ELSE 'regular-' END)||i,'r'||i,0,'SUCCEEDED',now()
      FROM generate_series(20,20000,20) i;
      ANALYZE "AiRequest"; ANALYZE "AiVideoTask"`);
    for (const failures of [0,400]) {
      if (failures) await sql.query(`UPDATE "AiVideoTask" SET status='FAILED'
        WHERE id IN (SELECT id FROM "AiVideoTask" WHERE id LIKE 'regular-%' ORDER BY id LIMIT 400);
        ANALYZE "AiRequest"; ANALYZE "AiVideoTask"`);
      for (let j=0; j<8; j++) await recoverVideoSettlement(prisma);
      await measure('video30-' + failures, async () => {
        for (let j=0; j<30; j++) await recoverVideoSettlement(prisma);
      });
    }
    expect(await evictions()).toEqual(initialEvictions);
  } finally {
    vi.unstubAllGlobals();
    env.DATABASE_URL = originalUrl;
    await app.close();
    await db.close();
  }
}, 90000);
