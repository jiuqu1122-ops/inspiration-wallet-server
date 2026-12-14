import { Prisma, type PrismaClient } from '@prisma/client';

export type ModelEventType = 'block.start' | 'text.delta' | 'tool_call.delta' | 'block.end' | 'usage' | 'model.finish';
export type TaskEventType = ModelEventType | 'task.accepted' | 'task.status' | 'task.completed' | 'task.failed' | 'task.cancelled';
export type PendingTaskEvent = { type: TaskEventType; payload: Prisma.InputJsonObject };
export type ModelStreamEvent = { type: ModelEventType; payload: Prisma.InputJsonObject };
export type TaskExecutionIdentity = { taskId: string; workerId: string; attemptId: string; leaseToken?: string };
export const executionLease = (identity: TaskExecutionIdentity) => identity.leaseToken ? { leaseToken: identity.leaseToken } : {};
export type TaskEventEnvelope = {
  v: 2;
  taskId: string;
  attemptId: string;
  sequence: string;
  type: string;
  payload: unknown;
};
export const MAX_TASK_EVENT_BYTES = 8 * 1024 * 1024;
export const MAX_TASK_MODEL_EVENTS = 50_000;

export const taskEventEnvelope = (event: {
  taskId: string; attemptId: string; sequence: bigint; type: string; payload: unknown;
}): TaskEventEnvelope => ({ v: 2, taskId: event.taskId, attemptId: event.attemptId,
  sequence: event.sequence.toString(), type: event.type, payload: event.payload });

/** Increment under the task row lock: concurrent writers cannot allocate the same sequence. */
export async function appendTaskEventsInTransaction(
  transaction: Prisma.TransactionClient,
  taskId: string,
  attemptId: string,
  events: PendingTaskEvent[],
) {
  if (!events.length) return;
  const before = await transaction.aiTask.findUniqueOrThrow({ where: { id: taskId },
    select: { protocolVersion: true, eventBytes: true, lastEventSequence: true } });
  if (before.protocolVersion !== 2) return;
  const bytes = BigInt(Buffer.byteLength(JSON.stringify(events)));
  const terminal = events.every(event => event.type === 'task.completed' || event.type === 'task.failed' || event.type === 'task.cancelled');
  if (!terminal && (before.eventBytes + bytes > BigInt(MAX_TASK_EVENT_BYTES)
    || before.lastEventSequence + BigInt(events.length) > BigInt(MAX_TASK_MODEL_EVENTS))) {
    throw new Error('Task event log capacity exceeded');
  }
  const task = await transaction.aiTask.update({
    where: { id: taskId },
    data: { lastEventSequence: { increment: events.length }, eventBytes: { increment: bytes } },
    select: { lastEventSequence: true, protocolVersion: true },
  });
  if (task.protocolVersion !== 2) return;
  const start = task.lastEventSequence - BigInt(events.length) + 1n;
  await transaction.aiTaskEvent.createMany({
    data: events.map((event, index) => ({
      taskId, attemptId, sequence: start + BigInt(index), type: event.type, payload: event.payload,
    })),
  });
  // PostgreSQL emits NOTIFY only after commit; consumers always reread the durable rows.
  await transaction.$executeRaw(Prisma.sql`SELECT pg_notify('agent_task_events', ${JSON.stringify({ taskId, sequence: task.lastEventSequence.toString() })})`);
}

export async function appendRunningTaskEvents(
  prisma: PrismaClient,
  identity: TaskExecutionIdentity,
  events: PendingTaskEvent[],
) {
  if (!events.length) return;
  await prisma.$transaction(async transaction => {
    const claimed = await transaction.aiTask.updateMany({
      where: { id: identity.taskId, workerId: identity.workerId, attemptId: identity.attemptId, ...executionLease(identity), status: 'RUNNING' },
      data: { heartbeatAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error('Task cancelled or execution ownership lost');
    await appendTaskEventsInTransaction(transaction, identity.taskId, identity.attemptId, events);
  });
}

export function parseTaskEventCursor(taskId: string, value: unknown): bigint {
  if (value === undefined || value === '') return 0n;
  if (typeof value !== 'string' || value.length > 170) throw new Error('Invalid event cursor');
  const prefix = `${taskId}:`;
  if (!value.startsWith(prefix) || !/^(0|[1-9]\d{0,18})$/.test(value.slice(prefix.length))) {
    throw new Error('Event cursor must belong to this task');
  }
  const sequence = BigInt(value.slice(prefix.length));
  if (sequence > 9_223_372_036_854_775_807n) throw new Error('Event cursor is out of range');
  return sequence;
}

export async function readTaskEventPage(prisma: PrismaClient, taskId: string, after: bigint, limit = 128) {
  const events = await prisma.aiTaskEvent.findMany({
    where: { taskId, sequence: { gt: after } },
    select: { taskId: true, attemptId: true, sequence: true, type: true, payload: true },
    orderBy: { sequence: 'asc' }, take: Math.max(1, Math.min(256, limit)),
  });
  return events.map(taskEventEnvelope);
}
