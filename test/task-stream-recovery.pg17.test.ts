import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendRunningTaskEvents, readTaskEventPage } from '../src/modules/ai/task-events.js';
import { reserveCredits, resumeTaskCompletion } from '../src/modules/ai/service.js';
import { claimNextAiTask, createAiTask, markStaleAiTaskFailed } from '../src/modules/ai/task-service.js';
import { isolatedPg17 } from './isolated-pg17.js';

describe.skipIf(!process.env.PERF_POSTGRES_URL)('PG17 stream process loss', () => {
  let db: Awaited<ReturnType<typeof isolatedPg17>>;
  beforeAll(async () => { db = await isolatedPg17(); }, 30000);
  afterAll(async () => { await db?.close(); });

  it.each(['before', 'after'])('recovers exactly once when the writer exits %s checkpoint commit', async phase => {
    const { prisma } = db;
    const userId = 'crash-' + phase;
    await prisma.user.create({ data: { id: userId, wallet: { create: { availableCredits: 100 } } } });
    const { task } = await createAiTask(prisma, userId, { type: 'agent_chat', protocolVersion: 2,
      requestId: 'request-' + phase, payload: { messages: [{ role: 'user', content: 'synthetic' }] } });
    const claimed = await claimNextAiTask(prisma, 'first');
    expect(claimed?.id).toBe(task.id);
    const identity = { taskId: task.id, workerId: 'first', attemptId: claimed!.attemptId!, leaseToken: claimed!.leaseToken! };
    const requestId = await reserveCredits(prisma, { userId, clientRequestId: task.requestId, capability: 'LLM',
      logicalModel: 'test-chat', credits: '7', description: 'test reservation', task: identity });
    // Abrupt exit without disconnecting Prisma or running worker cleanup.
    const child = `
      import { PrismaClient } from '@prisma/client';
      import { appendRunningTaskEvents } from './src/modules/ai/task-events.ts';
      import { checkpointTaskCompletion } from './src/modules/ai/service.ts';
      const prisma = new PrismaClient({ datasourceUrl: process.env.TEST_DB });
      const { identity, userId, requestId, phase } = JSON.parse(process.argv[1]);
      await appendRunningTaskEvents(prisma, identity, [{ type:'text.delta', payload:{ text:'done' } }]);
      if (phase === 'after') await checkpointTaskCompletion(prisma, userId, requestId, {
        task:identity, chargedCredits:'7', breakdown:{ totalCredits:'7' }, completionResult:{ text:'done' }
      }, [{ type:'model.finish', payload:{} }]);
      process.exit(81);
    `;
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child,
      JSON.stringify({ identity, userId, requestId, phase })], { env: { ...process.env, TEST_DB: db.url }, timeout: 15000 }))
      .rejects.toMatchObject({ code: 81 });

    const age = () => prisma.aiTask.update({ where: { id: task.id }, data: { heartbeatAt: new Date(0) } });
    const stale = () => markStaleAiTaskFailed(prisma, task.id, new Date(1000));
    await age();
    expect((await stale()).count).toBe(1);
    expect((await stale()).count).toBe(0);
    await expect(appendRunningTaskEvents(prisma, identity, [{ type: 'text.delta', payload: {} }])).rejects.toThrow('ownership');
    const saved = phase === 'after';
    if (saved) {
      await age();
      const next = await claimNextAiTask(prisma, 'second');
      expect(next).toMatchObject({ id: task.id, resume: true, attemptId: identity.attemptId });
      const resumed = { ...identity, workerId: 'second', leaseToken: next!.leaseToken! };
      await resumeTaskCompletion(prisma, resumed);
      await expect(resumeTaskCompletion(prisma, resumed)).rejects.toThrow('checkpoint');
    }
    expect(await claimNextAiTask(prisma, 'third')).toBeNull();
    const events = await readTaskEventPage(prisma, task.id, 0n);
    expect(events.map(e => e.type)).toEqual(['task.accepted', 'text.delta',
      ...(saved ? ['model.finish', 'task.completed'] : ['task.failed'])]);
    expect(events.map(e => e.sequence)).toEqual(events.map((_, i) => String(i + 1)));
    const wallet = await prisma.wallet.findUniqueOrThrow({ where: { userId } });
    expect(wallet.availableCredits.toString()).toBe(saved ? '93' : '100');
    expect(wallet.reservedCredits.toString()).toBe('0');
    const ledger = await prisma.walletLedger.findMany({ where: { requestId }, select: { type: true } });
    expect(ledger.map(e => e.type).sort()).toEqual([saved ? 'CHARGE' : 'RELEASE', 'RESERVE']);
    expect(await prisma.aiBillingSettlement.count({ where: { requestId } })).toBe(saved ? 1 : 0);
  }, 25000);
});
