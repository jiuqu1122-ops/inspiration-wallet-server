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

function batchSize(events: PendingTaskEvent[]) {
  return {
    count: BigInt(events.length),
    bytes: BigInt(Buffer.byteLength(JSON.stringify(events))),
    terminal: events.every(event =>
      event.type === 'task.completed' || event.type === 'task.failed' || event.type === 'task.cancelled'),
  };
}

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
  const { count, bytes, terminal } = batchSize(events);
  if (!terminal && (before.eventBytes + bytes > BigInt(MAX_TASK_EVENT_BYTES)
    || before.lastEventSequence + count > BigInt(MAX_TASK_MODEL_EVENTS))) {
    throw new Error('Task event log capacity exceeded');
  }
  const task = await transaction.aiTask.update({
    where: { id: taskId },
    data: { lastEventSequence: { increment: events.length }, eventBytes: { increment: bytes } },
    select: { lastEventSequence: true, protocolVersion: true },
  });
  if (task.protocolVersion !== 2) return;
  await insertAllocatedEvents(transaction, taskId, attemptId, events, task.lastEventSequence);
}

async function insertAllocatedEvents(
  transaction: Prisma.TransactionClient, taskId: string, attemptId: string,
  events: PendingTaskEvent[], lastSequence: bigint,
) {
  const start = lastSequence - BigInt(events.length) + 1n;
  await transaction.aiTaskEvent.createMany({
    data: events.map((event, index) => ({
      taskId, attemptId, sequence: start + BigInt(index), type: event.type, payload: event.payload,
    })),
  });
  // PostgreSQL emits NOTIFY only after commit; consumers always reread the durable rows.
  await transaction.$executeRaw(Prisma.sql`SELECT pg_notify('agent_task_events', ${JSON.stringify({ taskId, sequence: lastSequence.toString() })})`);
}

export async function appendRunningTaskEvents(
  prisma: PrismaClient,
  identity: TaskExecutionIdentity,
  events: PendingTaskEvent[],
) {
  if (!events.length) return;
  const { count, bytes, terminal } = batchSize(events);
  const { taskId, workerId, attemptId, leaseToken } = identity;
  const lease = leaseToken ? Prisma.sql`AND "leaseToken" = ${leaseToken}` : Prisma.empty;
  const capacity = terminal ? Prisma.empty : Prisma.sql`
    AND "lastEventSequence" <= ${BigInt(MAX_TASK_MODEL_EVENTS) - count}
    AND "eventBytes" <= ${BigInt(MAX_TASK_EVENT_BYTES) - bytes}`;
  await prisma.$transaction(async transaction => {
    // PostgreSQL rechecks these predicates after waiting for a competing writer.
    // Allocation, insert and notification must all roll back together.
    const now = new Date();
    const [task] = await transaction.$queryRaw<Array<{ lastEventSequence: bigint }>>`
      UPDATE "AiTask"
      SET "heartbeatAt" = ${now}, "updatedAt" = ${now},
          "lastEventSequence" = "lastEventSequence" + ${count},
          "eventBytes" = "eventBytes" + ${bytes}
      WHERE id = ${taskId} AND status = 'RUNNING' AND "workerId" = ${workerId}
        AND "attemptId" = ${attemptId} ${lease} AND "protocolVersion" = 2 ${capacity}
      RETURNING "lastEventSequence"`;
    if (!task) {
      // Only the exceptional path needs to distinguish a full log from lost
      // ownership. Legacy tasks still get their heartbeat but no v2 events.
      const owner = { id: taskId, workerId, attemptId, ...executionLease(identity), status: 'RUNNING' as const };
      const current = await transaction.aiTask.findFirst({ where: owner, select: { protocolVersion: true } });
      if (current?.protocolVersion === 2) throw new Error('Task event log capacity exceeded');
      if (current) {
        const legacy = await transaction.aiTask.updateMany({
          where: { ...owner, protocolVersion: current.protocolVersion }, data: { heartbeatAt: now },
        });
        if (legacy.count === 1) return;
      }
      throw new Error('Task cancelled or execution ownership lost');
    }
    await insertAllocatedEvents(transaction, taskId, attemptId, events, task.lastEventSequence);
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

// One snapshot of the authorized task and the next page. LEFT JOIN preserves
// status on an empty page, including when the final event was just consumed.
export async function readTaskStreamPage(prisma: PrismaClient, userId: string, taskId: string, after: bigint) {
  type Row = { status: string; lastEventSequence: bigint } & (
    | { sequence: null }
    | { sequence: bigint; attemptId: string; type: string; payload: unknown }
  );
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT t.status::text AS status, t."lastEventSequence",
           e.sequence, e."attemptId", e.type, e.payload
    FROM "AiTask" t
    LEFT JOIN LATERAL (
      SELECT sequence, "attemptId", type, payload
      FROM "AiTaskEvent"
      WHERE "taskId" = t.id AND sequence > ${after}
      ORDER BY sequence ASC LIMIT 128
    ) e ON true
    WHERE t.id = ${taskId} AND t."userId" = ${userId} AND t."archivedAt" IS NULL
    ORDER BY e.sequence ASC`;
  const first = rows[0];
  if (!first) return null;
  const events: TaskEventEnvelope[] = [];
  for (const row of rows) {
    if (row.sequence === null) continue;
    const event = taskEventEnvelope({ taskId, ...row });
    // After a top-up an old payment pause is historical progress. Preserve
    // its durable sequence without prematurely ending replay before completion.
    if (event.type === 'task.failed' && (row.status !== 'FAILED' || row.sequence < row.lastEventSequence)
      && (event.payload as { error?: { code?: string } } | null)?.error?.code === 'INSUFFICIENT_CREDITS_PENDING') {
      event.type = 'task.status';
      event.payload = { stage: 'settling' };
    }
    events.push(event);
  }
  return { status: first.status, lastEventSequence: first.lastEventSequence, events };
}
