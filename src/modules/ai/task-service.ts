import { AiTaskStatus, AiTaskType, Prisma, type AiTask, type PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { CloudAiError, releaseCreditsInTransaction, sanitizeAgentUpstreamDetail } from './service.js';
import { appendTaskEventsInTransaction } from './task-events.js';
import { buildFailureDiagnostic } from './failure-diagnostic.js';
import type { CreateAiTaskInput } from './task-schema.js';
import { storageService } from '../storage/service.js';

export type PublicTaskError = {
  code: string;
  message: string;
};

const publicType = (type: AiTaskType) => (
  type === AiTaskType.AGENT_CHAT ? 'agent_chat' : 'inspiration_analysis'
);

export const publicTaskStatus = (status: AiTaskStatus) => status.toLowerCase();

export function serializeAiTask(task: AiTask) {
  return {
    taskId: task.id,
    type: publicType(task.type),
    status: publicTaskStatus(task.status),
    progress: task.progress,
    stage: task.stage,
    ...(task.result !== null ? { result: storageService.rewriteStoredUrls(task.result) } : {}),
    ...(task.error !== null ? { error: task.error } : {}),
    requestId: task.requestId,
    protocolVersion: task.protocolVersion,
    attemptId: task.attemptId,
    lastEventSequence: task.lastEventSequence?.toString() ?? '0',
    ...(task.archivedAt ? { resultExpired: true } : {}),
    retryCount: task.retryCount,
    createdAt: task.createdAt.toISOString(),
    startedAt: task.startedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
    updatedAt: task.updatedAt.toISOString(),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function taskPayloadHash(type: AiTaskType, payload: unknown) {
  return createHash('sha256').update(canonicalJson({ type, payload })).digest('hex');
}

function assertSameTaskPayload(task: AiTask, hash: string) {
  const existingHash = task.payloadHash ?? taskPayloadHash(task.type, task.payload);
  if (existingHash !== hash) {
    throw new CloudAiError('idempotency_conflict', 'This request ID is already bound to a different task payload', 409);
  }
}

function taskType(input: CreateAiTaskInput) {
  return input.type === 'agent_chat'
    ? AiTaskType.AGENT_CHAT
    : AiTaskType.INSPIRATION_ANALYSIS;
}

export async function createAiTask(
  prisma: PrismaClient,
  userId: string,
  input: CreateAiTaskInput,
) {
  const type = taskType(input);
  const payloadHash = taskPayloadHash(type, input.payload);
  const key = { userId, type, requestId: input.requestId };
  const existing = await prisma.aiTask.findUnique({
    where: { userId_type_requestId: key },
  });
  if (existing) {
    assertSameTaskPayload(existing, payloadHash);
    return { task: existing, created: false };
  }

  try {
    const create = async (transaction: Prisma.TransactionClient) => {
      // Serialize admission per account without keeping a database lock during model work.
      await transaction.$executeRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`);
      const raced = await transaction.aiTask.findUnique({ where: { userId_type_requestId: key } });
      if (raced) { assertSameTaskPayload(raced, payloadHash); return { task: raced, created: false }; }
      if (await transaction.aiTask.count({ where: { userId, status: { in: ['QUEUED', 'RUNNING'] } } }) >= 8) {
        throw new CloudAiError('task_capacity_exceeded', 'You already have the maximum number of queued or running AI tasks', 429);
      }
      const task = await transaction.aiTask.create({
        data: {
          ...key,
          protocolVersion: input.protocolVersion ?? 1,
          payloadHash,
          attemptId: randomUUID(),
          payload: input.payload as Prisma.InputJsonValue,
        },
      });
      if (task.protocolVersion === 2) await appendTaskEventsInTransaction(transaction, task.id, task.attemptId!, [{
        type: 'task.accepted', payload: { status: 'queued' },
      }]);
      return { task, created: true };
    };
    return await prisma.$transaction(create);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
      throw error;
    }
    const task = await prisma.aiTask.findUniqueOrThrow({
      where: { userId_type_requestId: key },
    });
    assertSameTaskPayload(task, payloadHash);
    return { task, created: false };
  }
}

export async function findUserAiTask(prisma: PrismaClient, userId: string, taskId: string) {
  return prisma.aiTask.findFirst({ where: { id: taskId, userId } });
}

export async function cancelUserAiTask(prisma: PrismaClient, userId: string, taskId: string) {
  return prisma.$transaction(async transaction => {
    const existing = await transaction.aiTask.findFirst({ where: { id: taskId, userId } });
    if (!existing) return null;
    const completedAt = new Date();
    const cancelled = await transaction.aiTask.updateMany({
      where: {
        id: taskId,
        userId,
        status: { in: [AiTaskStatus.QUEUED, AiTaskStatus.RUNNING] },
      },
      data: {
        status: AiTaskStatus.CANCELLED,
        stage: 'cancelled',
        completedAt,
        heartbeatAt: completedAt,
        cancelRequestedAt: completedAt,
        error: { code: 'CANCELLED', message: '任务已取消' },
      },
  });
  if (cancelled.count === 1) {
    await releaseTaskRequest(transaction, existing);
    if (existing.protocolVersion === 2) await appendTaskEventsInTransaction(transaction, taskId, existing.attemptId!, [{
      type: 'task.cancelled', payload: { billingStatus: 'released', upstreamOutcome: existing.aiRequestId ? 'unknown' : 'not_submitted' },
    }]);
  }
  return transaction.aiTask.findFirst({ where: { id: taskId, userId } });
  });
}

async function releaseTaskRequest(transaction: Prisma.TransactionClient, task: AiTask, error?: unknown) {
  // CAS may have waited for the reservation transaction; refresh its newly
  // committed request link while still holding the task lock.
  task = await transaction.aiTask.findUniqueOrThrow({ where: { id: task.id } });
  // Modern reservations attach their request in the same transaction. No link
  // means this task never acquired a hold; a colliding client ID is not its money.
  if (!task.aiRequestId && task.payloadHash !== null) return;
  const requestId = task.aiRequestId ?? (await transaction.aiRequest.findUnique({
    where: { userId_clientRequestId: { userId: task.userId, clientRequestId: task.requestId }, agentTask: { is: null } }, select: { id: true },
  }))?.id;
  if (requestId) await releaseCreditsInTransaction(transaction, task.userId, requestId,
    error ? buildFailureDiagnostic(error, { stage: 'text_request' }) : undefined);
}

export async function claimNextAiTask(prisma: PrismaClient, workerId: string) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const pending = await prisma.aiTask.findFirst({ where: { status: AiTaskStatus.RUNNING, stage: 'settlement_pending',
      completionCheckpoint: { not: Prisma.DbNull }, heartbeatAt: { lt: new Date(Date.now() - 5_000) } },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }] });
    if (pending) {
      const claimed = await prisma.aiTask.updateMany({ where: { id: pending.id, status: AiTaskStatus.RUNNING,
        stage: 'settlement_pending' }, data: { workerId, leaseToken: randomUUID(), stage: 'settling', heartbeatAt: new Date() } });
      if (claimed.count === 1) return prisma.aiTask.findUniqueOrThrow({ where: { id: pending.id } });
      continue;
    }
    const queued = await prisma.aiTask.findFirst({
      where: { status: AiTaskStatus.QUEUED },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (!queued) return null;
    const now = new Date();
    const claimed = await prisma.aiTask.updateMany({
      where: { id: queued.id, status: AiTaskStatus.QUEUED },
      data: {
        status: AiTaskStatus.RUNNING,
        stage: 'starting',
        progress: 2,
        workerId,
        leaseToken: randomUUID(),
        attemptId: queued.attemptId ?? randomUUID(),
        heartbeatAt: now,
        startedAt: queued.startedAt ?? now,
      },
    });
    if (claimed.count === 1) {
      return prisma.aiTask.findUniqueOrThrow({ where: { id: queued.id } });
    }
  }
  return null;
}

export async function heartbeatAiTask(
  prisma: PrismaClient,
  taskId: string,
  workerId: string,
  progress?: number,
  stage?: string,
  retryCount?: number,
  leaseToken?: string,
) {
  const data: Prisma.AiTaskUpdateManyMutationInput = { heartbeatAt: new Date() };
  if (progress !== undefined) data.progress = Math.max(0, Math.min(99, Math.round(progress)));
  if (stage) data.stage = stage.slice(0, 100);
  if (retryCount !== undefined) data.retryCount = Math.max(0, Math.round(retryCount));
  return prisma.aiTask.updateMany({
    where: { id: taskId, workerId, ...(leaseToken ? { leaseToken } : {}), status: AiTaskStatus.RUNNING },
    data,
  });
}

export async function completeAiTask(
  prisma: PrismaClient,
  taskId: string,
  workerId: string,
  result: unknown,
) {
  const now = new Date();
  return prisma.aiTask.updateMany({
    where: { id: taskId, workerId, status: AiTaskStatus.RUNNING },
    data: {
      status: AiTaskStatus.SUCCEEDED,
      stage: 'completed',
      progress: 100,
      result: result as Prisma.InputJsonValue,
      error: Prisma.DbNull,
      completedAt: now,
      heartbeatAt: now,
    },
  });
}

export function sanitizeTaskError(error: unknown): PublicTaskError {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : null;
  const rawCode = typeof record?.code === 'string' ? record.code : '';
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === 'string' ? error : '任务执行失败';
  const knownCodes: Record<string, string> = {
    MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
    MODEL_NOT_AVAILABLE: 'MODEL_NOT_AVAILABLE',
    MODEL_ROUTE_NOT_AVAILABLE: 'MODEL_ROUTE_NOT_AVAILABLE',
    MODEL_IDENTITY_MISMATCH: 'MODEL_IDENTITY_MISMATCH',
    reasoning_effort_unavailable: 'REASONING_EFFORT_UNAVAILABLE',
    PRICING_NOT_AVAILABLE: 'PRICING_NOT_AVAILABLE',
    USAGE_MODEL_NOT_AVAILABLE: 'USAGE_MODEL_NOT_AVAILABLE',
    provider_request_failed: 'UPSTREAM_UNAVAILABLE',
    agent_upstream_result_unknown: 'UPSTREAM_RESULT_UNKNOWN',
    provider_invalid_response: 'UPSTREAM_INVALID_RESPONSE',
    insufficient_credits: 'INSUFFICIENT_CREDITS',
    TASK_TIMEOUT: 'TASK_TIMEOUT',
  };
  const code = knownCodes[rawCode] ?? 'TASK_FAILED';
  return {
    code,
    message: sanitizeAgentUpstreamDetail(rawMessage).slice(0, 500) || '任务执行失败，请稍后重试',
  };
}

export async function failAiTask(
  prisma: PrismaClient,
  taskId: string,
  workerId: string,
  error: unknown,
  leaseToken?: string,
) {
  const now = new Date();
  return prisma.$transaction(async transaction => {
    const existing = await transaction.aiTask.findUnique({ where: { id: taskId } });
    if (existing?.completionCheckpoint !== null && existing?.completionCheckpoint !== undefined) {
      return transaction.aiTask.updateMany({ where: { id: taskId, workerId, ...(leaseToken ? { leaseToken } : {}), status: AiTaskStatus.RUNNING },
        data: { stage: 'settlement_pending', heartbeatAt: now } });
    }
    const failed = await transaction.aiTask.updateMany({
      where: { id: taskId, workerId, ...(leaseToken ? { leaseToken } : {}), status: AiTaskStatus.RUNNING, completionCheckpoint: { equals: Prisma.DbNull } },
      data: {
        status: AiTaskStatus.FAILED,
        stage: 'failed',
        error: sanitizeTaskError(error),
        completedAt: now,
        heartbeatAt: now,
      },
  });
  if (failed.count === 1 && existing) {
    await releaseTaskRequest(transaction, existing, error);
    if (existing.protocolVersion === 2) await appendTaskEventsInTransaction(transaction, taskId, existing.attemptId!, [{
      type: 'task.failed', payload: { error: sanitizeTaskError(error), billingStatus: 'released',
        upstreamOutcome: sanitizeTaskError(error).code === 'UPSTREAM_RESULT_UNKNOWN' ? 'unknown' : 'failed' },
    }]);
  }
  return failed;
  });
}

export async function markStaleAiTaskFailed(
  prisma: PrismaClient,
  taskId: string,
  staleBefore: Date,
) {
  const now = new Date();
  return prisma.$transaction(async transaction => {
    const existing = await transaction.aiTask.findUnique({ where: { id: taskId } });
    if (existing?.completionCheckpoint !== null && existing?.completionCheckpoint !== undefined) {
      return transaction.aiTask.updateMany({ where: { id: taskId, status: AiTaskStatus.RUNNING,
        OR: [{ heartbeatAt: { lt: staleBefore } }, { heartbeatAt: null, updatedAt: { lt: staleBefore } }] },
        data: { stage: 'settlement_pending', workerId: null, leaseToken: null, heartbeatAt: now } });
    }
    const failed = await transaction.aiTask.updateMany({
      where: {
        id: taskId,
        status: AiTaskStatus.RUNNING,
        completionCheckpoint: { equals: Prisma.DbNull },
        OR: [
          { heartbeatAt: { lt: staleBefore } },
          { heartbeatAt: null, updatedAt: { lt: staleBefore } },
        ],
      },
      data: {
        status: AiTaskStatus.FAILED,
        stage: 'worker_lost',
        error: { code: 'WORKER_LOST', message: '后台任务进程中断，原渠道结果尚未确认，请先查询原任务' },
        completedAt: now,
        heartbeatAt: now,
      },
  });
  if (failed.count === 1 && existing) {
    await releaseTaskRequest(transaction, existing);
    if (existing.protocolVersion === 2) await appendTaskEventsInTransaction(transaction, taskId, existing.attemptId!, [{
      type: 'task.failed', payload: { error: { code: 'WORKER_LOST', message: 'Worker disconnected; upstream outcome may be unknown' },
        billingStatus: 'released', upstreamOutcome: 'unknown' },
    }]);
  }
  return failed;
  });
}

export async function cleanupCompletedAiTasks(prisma: PrismaClient, completedBefore: Date) {
  const old = await prisma.aiTask.findMany({ where: { protocolVersion: 2, archivedAt: null,
    status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED'] }, completedAt: { lt: completedBefore } }, take: 100,
    orderBy: [{ completedAt: 'asc' }, { id: 'asc' }] });
  for (const task of old) await prisma.$transaction(async transaction => {
    await transaction.aiTaskEvent.deleteMany({ where: { taskId: task.id } });
    await transaction.aiTask.update({ where: { id: task.id }, data: { payload: {}, result: Prisma.DbNull,
      completionCheckpoint: Prisma.DbNull, archivedAt: new Date(), eventFloorSequence: task.lastEventSequence, eventBytes: 0 } });
  });
  const legacy = await prisma.aiTask.deleteMany({
    where: {
      status: { in: [AiTaskStatus.SUCCEEDED, AiTaskStatus.FAILED, AiTaskStatus.CANCELLED] },
      protocolVersion: 1,
      completedAt: { lt: completedBefore },
    },
  });
  return { count: legacy.count + old.length };
}
