import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { isolatedPg17 } from './isolated-pg17.js';
import * as taskEvents from '../src/modules/ai/task-events.js';
import { findTaskStreamStatus } from '../src/modules/ai/task-service.js';

// Copy this same opt-in fixture to the baseline checkout for an A/B replay.
// Deliberately no timer here: both versions process the same fixed number of
// batches. The companion mixed HTTP replay measures actual client timings.
it.skipIf(!process.env.PERF_POSTGRES_URL || !process.env.PERF_REPLAY)('fixed PG17 agent batch and page cost', async () => {
  const db = await isolatedPg17();
  const { prisma, sql } = db;
  const taskId = 'stream-fixture-0000000000000000';
  const userId = 'stream-user';
  const owner = { workerId: 'worker', attemptId: 'attempt', leaseToken: 'lease' };
  const emit = (name: string, value: unknown) => process.stdout.write('MEASURE ' + name + ' ' + JSON.stringify(value) + '\n');
  const op = new Map<string, number>();
  let capture = false;
  const selectors: { query: string; params: string }[] = [];
  prisma.$on('query', e => {
    const verb = e.query.trim().split(/\s+/)[0]!;
    op.set(verb, (op.get(verb) ?? 0) + 1);
    if (capture && verb === 'SELECT') selectors.push(e);
  });
  async function metrics() {
    const { rows: [m] } = await sql.query(`SELECT sum(calls) AS calls, sum(shared_blks_hit) AS hit,
      sum(shared_blks_read) AS rd, sum(total_exec_time) AS ms, sum(wal_bytes) AS wal
      FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND query NOT LIKE '%pg_stat_statements%'`);
    return { calls: +m.calls, hit: +m.hit, read: +m.rd, ms: +m.ms, wal: +m.wal };
  }
  async function run(label: string, n: number, fn: (i: number) => Promise<unknown>) {
    const before = await metrics();
    op.clear();
    const durations = [];
    const start = performance.now();
    for (let i = 0; i < n; ++i) {
      const t = performance.now();
      await fn(i);
      durations.push(performance.now() - t);
    }
    const wallMs = performance.now() - start;
    const after = await metrics();
    durations.sort((a, b) => a - b);
    const p = (q: number) => +durations[Math.ceil(q * n) - 1]!.toFixed(3);
    emit(label, { n, operations: Object.fromEntries(op), queries: Array.from(op.values()).reduce((a, b) => a + b, 0),
      wallMs: +wallMs.toFixed(2), p50: p(0.5), p95: p(0.95), p99: p(0.99), hit: after.hit - before.hit,
      read: after.read - before.read, pgMs: +(after.ms - before.ms).toFixed(2), wal: after.wal - before.wal,
      calls: after.calls - before.calls });
  }
  async function page(cursor: bigint) {
    if (typeof taskEvents.readTaskStreamPage === 'function') {
      return taskEvents.readTaskStreamPage(prisma, userId, taskId, cursor);
    }
    const events = await taskEvents.readTaskEventPage(prisma, taskId, cursor);
    if (events.length < 128) await findTaskStreamStatus(prisma, userId, taskId);
    return { events };
  }
  try {
    await sql.query('CREATE EXTENSION pg_stat_statements');
    const evictions = async () => (await sql.query('SELECT dealloc FROM pg_stat_statements_info')).rows[0].dealloc;
    const before = await evictions();
    await prisma.user.create({ data: { id: userId } });
    await prisma.aiTask.create({ data: { id: taskId, userId, requestId: taskId, type: 'AGENT_CHAT', ...owner,
      protocolVersion: 2, status: 'RUNNING', payload: { text: 'x'.repeat(65536) } } });
    await run('batches', 600, i => taskEvents.appendRunningTaskEvents(prisma, { taskId, ...owner },
      [{ type: 'text.delta', payload: { text: '流式输出'.repeat(12), i } }]));
    const state = await prisma.aiTask.findUniqueOrThrow({ where: { id: taskId },
      select: { eventBytes: true, lastEventSequence: true } });
    expect(state.lastEventSequence).toBe(600n);
    const hash = createHash('sha256');
    for (let cursor = 0n; cursor < 600n;) {
      const events = (await page(cursor))!.events;
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(event.sequence).toBe(String(++cursor));
        hash.update(JSON.stringify(event));
      }
    }
    emit('persisted', { sha256: hash.digest('hex'), bytes: Number(state.eventBytes) });
    await run('shortPages', 600, () => page(599n));
    await run('emptyPages', 600, () => page(600n));
    await run('fullPages', 100, () => page(128n));
    for (const [name, cursor] of [['empty', 600n], ['short', 599n], ['full', 128n]] as const) {
      selectors.length = 0;
      capture = true;
      const response = await page(cursor);
      capture = false;
      expect(response!.events).toHaveLength(name === 'empty' ? 0 : name === 'full' ? 128 : 1);
      const socket = (sql as unknown as { connection: { stream: { bytesRead: number } } }).connection.stream;
      const bytes = socket.bytesRead;
      const shapes = [];
      // Measure actual SELECT response bytes in the same pg driver on each side.
      for (const e of selectors) {
        const res = await sql.query(e.query, JSON.parse(e.params));
        shapes.push([res.fields.length, res.rowCount]);
      }
      emit('wire-' + name, { shapes, bytes: socket.bytesRead - bytes });
    }
    expect(await evictions()).toBe(before);
  } finally { await db.close(); }
}, 60000);
