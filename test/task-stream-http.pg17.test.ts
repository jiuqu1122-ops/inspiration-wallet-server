import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { aiRoutes } from '../src/modules/ai/routes.js';
import { appendRunningTaskEvents, appendTaskEventsInTransaction } from '../src/modules/ai/task-events.js';
import { TaskEventNotifications } from '../src/modules/ai/task-event-notifications.js';
import { isolatedPg17 } from './isolated-pg17.js';

describe.skipIf(!process.env.PERF_POSTGRES_URL)('PG17 live SSE over HTTP', () => {
  const app = Fastify();
  const original = env.DATABASE_URL;
  let db: Awaited<ReturnType<typeof isolatedPg17>>;
  let host: string;
  const userId = 'http-user';
  let resume: (() => void) | undefined;
  let pages = 0;

  beforeAll(async () => {
    db = await isolatedPg17();
    await db.prisma.user.create({ data: { id: userId } });
    db.prisma.$on('query', event => { if (event.query.includes('LEFT JOIN LATERAL')) pages++; });
    env.DATABASE_URL = db.url;
    app.decorate('prisma', db.prisma);
    app.decorate('authenticateAccessToken', async request => {
      request.user = { sub: request.headers.authorization! } as typeof request.user;
    });
    // Make one real socket signal backpressure after its first frame. Keep
    // the drain under test control rather than depending on OS buffer sizes.
    app.addHook('onRequest', async (request, reply) => {
      if (request.headers['x-slow'] !== '1') return;
      const write = reply.raw.write.bind(reply.raw);
      let once = true;
      reply.raw.write = ((value: string) => {
        const ok = write(value);
        if (once && value.startsWith('id: ')) {
          once = false;
          resume = () => { reply.raw.emit('drain'); };
          return false;
        }
        return ok;
      }) as typeof reply.raw.write;
    });
    await app.register(aiRoutes, { prefix: '/v1/ai' });
    host = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 30000);

  afterAll(async () => {
    resume?.();
    await app.close();
    env.DATABASE_URL = original;
    await db?.close();
  });

  async function start(taskId: string) {
    const identity = { workerId: 'worker', leaseToken: 'lease', attemptId: 'attempt' };
    await db.prisma.aiTask.create({ data: { id: taskId, ...identity,
      type: 'AGENT_CHAT', userId, requestId: taskId, payload: {}, protocolVersion: 2, status: 'RUNNING' } });
    await appendRunningTaskEvents(db.prisma, { taskId, ...identity }, [{ type: 'text.delta', payload: { text: '初始内容' } }]);
    return { taskId, ...identity };
  }
  const stream = (id: string, headers: Record<string, string> = {}) =>
    fetch(host + '/v1/ai/tasks/' + id + '/events', {
      headers: { authorization: userId, ...headers }, signal: AbortSignal.timeout(8000),
    });
  const frames = async (response: Response) => (await response.text()).split('\n')
    .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)).sequence);

  it('lets fast readers finish and resuming readers replay exactly once while another socket waits for drain', async () => {
    const identity = await start('two-readers');
    const id = identity.taskId;
    const slow = await stream(id, { 'x-slow': '1' });
    await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
    const fast = await stream(id);
    const closing = await stream(id);
    await closing.body!.cancel();
    try {
      await appendRunningTaskEvents(db.prisma, identity,
        Array.from({ length: 254 }, (_, i) => ({ type: 'text.delta' as const, payload: { i } })));
      await db.prisma.$transaction(async tx => {
        await tx.aiTask.update({ where: { id }, data: { status: 'SUCCEEDED' } });
        await appendTaskEventsInTransaction(tx, id, identity.attemptId, [{ type: 'task.completed', payload: {} }]);
      });
      const expected = Array.from({ length: 256 }, (_, i) => String(i + 1));
      expect(await frames(fast)).toEqual(expected);
      expect(await frames(await stream(id, { 'last-event-id': id + ':128' }))).toEqual(expected.slice(128));
      expect(await frames(await stream(id, { 'last-event-id': id + ':256' }))).toEqual([]);
      expect((await stream(id, { authorization: 'other' })).status).toBe(404);
      expect((await stream(id, { 'last-event-id': id + ':257' })).status).toBe(409);
      resume!();
      expect(await frames(slow)).toEqual(expected);
    } finally { resume?.(); resume = undefined; }
  }, 12000);

  it('skips duplicate PostgreSQL notifications but reads a terminal commit without NOTIFY on timeout', async () => {
    const id = 'lost-hint';
    await start(id);
    const seen = vi.spyOn(TaskEventNotifications.prototype, 'notify');
    const reader = await stream(id);
    const hint = async (sequence: string) => {
      await db.sql.query("SELECT pg_notify('agent_task_events', $1)", [JSON.stringify({ taskId: id, sequence })]);
    };
    // Synchronize with the real LISTEN connection and ensure a mandatory
    // wake for a valid task with malformed sequence is not filtered.
    const before = pages;
    await hint('invalid');
    await vi.waitFor(() => expect(pages).toBeGreaterThan(before));
    const after = pages;
    await hint('1');
    await hint('1');
    await vi.waitFor(() => expect(seen.mock.calls.filter(call => call[1] === 1n)).toHaveLength(2));
    expect(pages).toBe(after);
    await db.prisma.$transaction(async tx => {
      await tx.aiTask.update({ where: { id }, data: { status: 'FAILED', lastEventSequence: 2n } });
      await tx.aiTaskEvent.create({ data: { taskId: id, sequence: 2n, type: 'task.failed', attemptId: 'attempt', payload: {} } });
    });
    expect(await frames(reader)).toEqual(['1', '2']);
    expect(pages).toBe(after + 1);
  }, 12000);
});
