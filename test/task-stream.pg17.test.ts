import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isolatedPg17 } from './isolated-pg17.js';
import {
  appendRunningTaskEvents, readTaskEventPage, readTaskStreamPage,
  MAX_TASK_EVENT_BYTES, MAX_TASK_MODEL_EVENTS, type PendingTaskEvent,
} from '../src/modules/ai/task-events.js';
import { renewTaskHeartbeat } from '../src/modules/ai/task-service.js';

describe.skipIf(!process.env.PERF_POSTGRES_URL)('PG17 running batch allocation and authenticated replay', () => {
  let db: Awaited<ReturnType<typeof isolatedPg17>>;
  const userId = 'stream-owner';
  const statements: string[] = [];
  const notifications: string[] = [];
  const batch: PendingTaskEvent[] = [
    { type: 'text.delta', payload: { text: '中文🔎', blockIndex: 0 } },
    { type: 'tool_call.delta', payload: { detail: { id: 3 } } },
  ];
  beforeAll(async () => {
    db = await isolatedPg17();
    db.prisma.$on('query', e => statements.push(e.query));
    await db.prisma.user.create({ data: { id: userId } });
    db.sql.on('notification', n => { if (n.payload) notifications.push(n.payload); });
    await db.sql.query('LISTEN agent_task_events');
  }, 30000);
  afterAll(async () => { await db?.close(); });

  async function create(id: string, version = 2) {
    const identity = { taskId: 'stream-' + id, workerId: 'worker', attemptId: 'attempt', leaseToken: 'lease' };
    const { taskId, ...owner } = identity;
    await db.prisma.aiTask.create({ data: {
      ...owner, id: taskId, userId, type: 'AGENT_CHAT', requestId: id, protocolVersion: version, status: 'RUNNING',
      payload: { data: 'p'.repeat(64000) }, result: { data: 'r'.repeat(64000) }, updatedAt: new Date(0),
    } });
    return identity;
  }
  const state = (id: string) => db.prisma.aiTask.findUniqueOrThrow({ where: { id },
    select: { updatedAt: true, heartbeatAt: true, lastEventSequence: true, eventBytes: true } });

  it('does a single guarded update, inserts the entire UTF-8 batch and emits one committed notification', async () => {
    const identity = await create('write');
    statements.length = 0;
    await appendRunningTaskEvents(db.prisma, identity, []);
    expect(statements).toHaveLength(0);
    await appendRunningTaskEvents(db.prisma, identity, batch);
    expect(statements.map(q => q.trim().split(/\s+/)[0])).toEqual(['BEGIN', 'UPDATE', 'INSERT', 'SELECT', 'COMMIT']);
    await db.sql.query('SELECT 1');
    expect(notifications.map(n => JSON.parse(n))).toEqual([{ taskId: identity.taskId, sequence: '2' }]);
    const row = await state(identity.taskId);
    expect(row.eventBytes).toBe(BigInt(Buffer.byteLength(JSON.stringify(batch))));
    expect(row.lastEventSequence).toBe(2n);
    expect(row.updatedAt).toEqual(row.heartbeatAt);
    expect(row.updatedAt.getTime()).toBeGreaterThan(0);
  });

  it('rolls back heartbeat, timestamp and both counters on insert failure, with no wakeup', async () => {
    const identity = await create('rollback');
    const id = identity.taskId;
    await db.prisma.aiTaskEvent.create({ data: { taskId: id, sequence: 2n, attemptId: 'prior', type: 'text.delta', payload: {} } });
    const before = await state(id);
    await expect(appendRunningTaskEvents(db.prisma, identity, batch)).rejects.toMatchObject({ code: 'P2002' });
    expect(await state(id)).toEqual(before);
    expect(await readTaskEventPage(db.prisma, id, 0n)).toHaveLength(1);
    await db.sql.query('SELECT 1');
    expect(notifications.some(n => JSON.parse(n).taskId === id)).toBe(false);
  });

  it.each(['bytes', 'sequence'])('admits the last batch only once at the %s boundary and allows a terminal event', async dimension => {
    const identity = await create(dimension);
    const id = identity.taskId;
    const bytes = Buffer.byteLength(JSON.stringify(batch));
    await db.prisma.aiTask.update({ where: { id }, data: dimension === 'bytes'
      ? { eventBytes: BigInt(MAX_TASK_EVENT_BYTES - bytes) }
      : { lastEventSequence: BigInt(MAX_TASK_MODEL_EVENTS - batch.length) } });
    const race = await Promise.allSettled(Array.from({ length: 6 }, () => appendRunningTaskEvents(db.prisma, identity, batch)));
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of race) if (r.status === 'rejected') expect(r.reason.message).toMatch(/capacity/);
    const row = await state(id);
    expect(dimension === 'bytes' ? row.eventBytes : row.lastEventSequence)
      .toBe(BigInt(dimension === 'bytes' ? MAX_TASK_EVENT_BYTES : MAX_TASK_MODEL_EVENTS));
    await appendRunningTaskEvents(db.prisma, identity, [{ type: 'task.failed', payload: {} }]);
    expect((await state(id)).lastEventSequence).toBe(row.lastEventSequence + 1n);
  });

  it.each(['cancel', 'lease', 'attempt'])('rechecks %s after waiting on a competing row lock', async change => {
    const identity = await create(change);
    const id = identity.taskId;
    const update = change === 'cancel' ? "status='CANCELLED'"
      : change === 'lease' ? '"leaseToken"=\'new\'' : '"attemptId"=\'new\'';
    await db.sql.query('BEGIN');
    try {
      await db.sql.query(`UPDATE "AiTask" SET ${update} WHERE id=$1`, [id]);
      const blocked = appendRunningTaskEvents(db.prisma, identity, batch).then(() => 'wrote', e => String(e));
      await vi.waitFor(async () => {
        // Verify actual lock contention rather than inferring it from a delay.
        const { rows } = await db.sql.query('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 3000 });
      await db.sql.query('COMMIT');
      expect(await blocked).toMatch(/ownership/);
    } catch (error) {
      await db.sql.query('ROLLBACK');
      throw error;
    }
    expect(await state(id)).toMatchObject({ lastEventSequence: 0n, eventBytes: 0n, heartbeatAt: null });
    expect(await readTaskEventPage(db.prisma, id, 0n)).toHaveLength(0);
  });

  it('keeps legacy runs event-free and fences the periodic heartbeat even for a null lease', async () => {
    const identity = await create('legacy', 1);
    const { taskId: id, workerId, leaseToken } = identity;
    await appendRunningTaskEvents(db.prisma, identity, batch);
    expect(await state(id)).toMatchObject({ lastEventSequence: 0n, eventBytes: 0n, heartbeatAt: expect.any(Date) });
    expect(await readTaskEventPage(db.prisma, id, 0n)).toHaveLength(0);
    statements.length = 0;
    expect(await renewTaskHeartbeat(db.prisma, id, workerId, leaseToken)).toBe(true);
    expect(statements).toHaveLength(1);
    expect(await renewTaskHeartbeat(db.prisma, id, workerId, null)).toBe(false);
    expect(await renewTaskHeartbeat(db.prisma, id, 'other', leaseToken)).toBe(false);
    await db.prisma.aiTask.update({ where: { id }, data: { leaseToken: null } });
    expect(await renewTaskHeartbeat(db.prisma, id, workerId, null)).toBe(true);
    await db.prisma.aiTask.update({ where: { id }, data: { status: 'CANCELLED' } });
    expect(await renewTaskHeartbeat(db.prisma, id, workerId, null)).toBe(false);
  });

  it('allocates contiguous sequences across processes, then reads 128/128/4/0 in four authorized snapshots', async () => {
    const identity = await create('pages');
    const id = identity.taskId;
    const child = `
      import { PrismaClient } from '@prisma/client';
      import { appendRunningTaskEvents } from './src/modules/ai/task-events.ts';
      const prisma = new PrismaClient({datasourceUrl:process.env.TEST_DB});
      const identity = JSON.parse(process.argv[1]);
      try {
        for (let i=0;i<10;i++) await appendRunningTaskEvents(prisma, identity,
          Array.from({length:13},(_,j)=>({type:'text.delta',payload:{worker:process.argv[2],i,j}})));
      } finally {await prisma.$disconnect()}
    `;
    await Promise.all(['a', 'b'].map(writer => promisify(execFile)(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', child, JSON.stringify(identity), writer],
      { cwd: process.cwd(), env: { ...process.env, TEST_DB: db.url }, timeout: 12000 })));
    await db.prisma.aiTask.update({ where: { id }, data: { status: 'SUCCEEDED' } });
    const expected = await readTaskEventPage(db.prisma, id, 0n, 256);
    expected.push(...await readTaskEventPage(db.prisma, id, 256n));
    expect(expected.map(e => e.sequence)).toEqual(Array.from({ length: 260 }, (_, i) => String(i + 1)));
    for (let i = 0; i < 260; i += 13) {
      const group = expected.slice(i, i + 13).map(e => e.payload as { worker: string; i: number; j: number });
      expect(group.map(e => e.j)).toEqual(Array.from({ length: 13 }, (_, j) => j));
      expect(new Set(group.map(e => e.worker + e.i)).size).toBe(1);
    }
    statements.length = 0;
    for (const cursor of [0, 128, 256, 260]) {
      const page = await readTaskStreamPage(db.prisma, userId, id, BigInt(cursor));
      expect(page).toEqual({ status: 'SUCCEEDED', lastEventSequence: 260n, events: expected.slice(cursor, cursor + 128) });
    }
    expect(statements).toHaveLength(4);
    expect(statements.join(' ')).not.toMatch(/t\."?(?:payload|result|error|completionCheckpoint)/);
    expect(await readTaskStreamPage(db.prisma, 'other', id, 0n)).toBeNull();
    await db.prisma.aiTask.update({ where: { id }, data: { archivedAt: new Date() } });
    expect(await readTaskStreamPage(db.prisma, userId, id, 0n)).toBeNull();
  }, 20000);
});
