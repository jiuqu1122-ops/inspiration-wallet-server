import { observeTime, perf, startPerformanceMetrics } from './lib/performance-metrics.js';
import { hostname } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { AiTaskStatus, PrismaClient } from '@prisma/client';
import { env } from './config/env.js';
import {
  type AgentExecutionProgress,
} from './modules/ai/service.js';
import { runClaimedModelTask } from './modules/ai/model-task-runner.js';
import {
  claimNextAiTask,
  type ClaimedAiTask,
  cleanupCompletedAiTasks,
  failAiTask,
  heartbeatAiTask,
  renewTaskHeartbeat,
  requeueFundedSettlements,
  markStaleAiTaskFailed,
} from './modules/ai/task-service.js';
import { recoverStaleAiRequests } from './modules/ai/request-recovery.js';
import { appendRunningTaskEvents, type PendingTaskEvent } from './modules/ai/task-events.js';
import { recoverNextArkCanvasLayerOutput } from './modules/ai/layer-canvas-service.js';
import { claimVideoTask, processVideoTask, recoverVideoSettlement } from './modules/ai/video-worker.js';

const prisma = new PrismaClient();
const workerId = `${hostname()}:${process.pid}`;
const active = new Set<Promise<void>>();
const activeVideoTasks = new Set<Promise<void>>();
let shuttingDown = false;

function log(event: string, fields: Record<string, unknown> = {}) {
  console.info(JSON.stringify({
    timestamp: new Date().toISOString(),
    event,
    workerId,
    ...fields,
  }));
}

function taskLogFields(task: ClaimedAiTask) {
  return {
    requestId: task.requestId,
    taskId: task.id,
    userId: task.userId,
    taskType: task.type,
    retryCount: task.retryCount,
  };
}

async function recoverStaleTasks() {
  const staleBefore = new Date(Date.now() - env.AI_TASK_STALE_AFTER_MS);
  const stale = await prisma.aiTask.findMany({
    where: {
      status: AiTaskStatus.RUNNING,
      OR: [
        { heartbeatAt: { lt: staleBefore } },
        { heartbeatAt: null, updatedAt: { lt: staleBefore } },
      ],
    },
    select: { id: true },
  });
  let recovered = 0;
  for (const task of stale) {
    const result = await markStaleAiTaskFailed(prisma, task.id, staleBefore);
    if (result.count !== 1) continue;
    recovered += 1;
  }
  if (recovered > 0) log('stale_tasks_failed', { count: recovered });
}

async function recoverStaleRequests() {
  try {
    const staleBefore = new Date(Date.now() - env.AI_REQUEST_STALE_AFTER_MS);
    const result = await recoverStaleAiRequests(prisma, staleBefore);
    if (result.recovered > 0) {
      log('stale_ai_requests_recovered', {
        scanned: result.scanned,
        recovered: result.recovered,
        staleBefore: staleBefore.toISOString(),
      });
    }
  } catch (error) {
    log('stale_ai_request_recovery_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function executeTask(task: ClaimedAiTask) {
  const started = Date.now();
  log('task_started', {
    ...taskLogFields(task),
    stage: 'starting',
    queueDurationMs: Math.max(0, started - task.createdAt.getTime()),
  });
  const controller = new AbortController();
  const identity = { taskId: task.id, workerId, attemptId: task.attemptId!, leaseToken: task.leaseToken! };
  let bufferedEvents: PendingTaskEvent[] = [];
  let bufferedBytes = 0;
  let failedEvents: PendingTaskEvent[] = [];
  let eventTimer: ReturnType<typeof setTimeout> | undefined;
  let eventWrites = Promise.resolve();
  const flushEvents = async () => {
    if (eventTimer) clearTimeout(eventTimer);
    eventTimer = undefined;
    const batch = bufferedEvents;
    bufferedEvents = [];
    bufferedBytes = 0;
    if (batch.length) eventWrites = eventWrites.then(async () => {
      try { await appendRunningTaskEvents(prisma, identity, batch); }
      catch (error) { failedEvents.push(...batch); throw error; }
    }, (error: unknown) => { failedEvents.push(...batch); throw error; });
    await eventWrites;
  };
  const pendingCheckpointEvents = async () => {
    if (eventTimer) clearTimeout(eventTimer);
    eventTimer = undefined;
    await eventWrites.catch(() => undefined);
    const pending = [...failedEvents, ...bufferedEvents];
    failedEvents = []; bufferedEvents = []; bufferedBytes = 0; eventWrites = Promise.resolve();
    return pending;
  };
  const queueEvents = async (events: PendingTaskEvent[]) => {
    if (task.protocolVersion !== 2) return;
    if (controller.signal.aborted) throw controller.signal.reason;
    bufferedEvents.push(...events);
    bufferedBytes += JSON.stringify(events).length;
    if (bufferedEvents.length >= 128 || bufferedBytes >= 16_384) await flushEvents();
    else if (!eventTimer) eventTimer = setTimeout(() => {
      void flushEvents().catch(error => controller.abort(error));
    }, 100);
  };
  let heartbeatBusy = false;
  const heartbeat = setInterval(() => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    void renewTaskHeartbeat(prisma, task.id, workerId, task.leaseToken).then(owned => {
      if (!owned) controller.abort(new Error('Task cancelled or ownership lost'));
    }).catch(error => {
      log('task_heartbeat_failed', { ...taskLogFields(task), errorCode: 'HEARTBEAT_FAILED' });
      console.error(error);
    }).finally(() => {
      heartbeatBusy = false;
    });
  }, env.AI_TASK_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  const timeout = setTimeout(() => {
    const error = Object.assign(new Error('后台任务执行超时'), { code: 'TASK_TIMEOUT' });
    controller.abort(error);
  }, env.AI_TASK_MAX_RUNTIME_MS);
  timeout.unref();

  const onProgress = async (progress: AgentExecutionProgress) => {
    const update = await heartbeatAiTask(
      prisma,
      task.id,
      workerId,
      progress.progress,
      progress.stage,
      progress.attempt !== undefined ? Math.max(0, progress.attempt - 1) : undefined,
      identity.leaseToken,
    );
    if (update.count !== 1) {
      controller.abort(new Error('Task cancelled or ownership lost'));
      throw controller.signal.reason;
    }
    await queueEvents([{ type: 'task.status', payload: { stage: progress.stage, progress: progress.progress,
      ...(progress.attempt !== undefined ? { attempt: progress.attempt } : {}) } }]);
    log('task_progress', {
      ...taskLogFields(task),
      stage: progress.stage,
      progress: progress.progress,
      model: progress.model,
      provider: progress.provider,
      attempt: progress.attempt,
      durationMs: progress.durationMs,
      firstChunkMs: progress.firstChunkMs,
      upstreamStatus: progress.upstreamStatus,
      chatProtocol: progress.chatProtocol,
      reasoningEffort: progress.reasoningEffort,
      effortRejected: progress.effortRejected,
    });
  };

  try {
    if (!task.resume) await onProgress({ stage: 'preparing', progress: 5 });
    const status = await runClaimedModelTask(prisma, task, identity, {
      signal: controller.signal, onProgress, onModelEvents: queueEvents, beforeFinalize: flushEvents, pendingCheckpointEvents,
    });
    log(`task_${status}`, { ...taskLogFields(task), stage: status, durationMs: Date.now() - started });
  } catch (error) {
    // Drain already observed model events before the terminal failure event.
    await flushEvents().catch(() => undefined);
    const failed = await failAiTask(prisma, task.id, workerId, error, identity.leaseToken);
    if (failed.count === 1) {
      log('task_execution_interrupted', {
        ...taskLogFields(task),
        stage: 'interrupted',
        durationMs: Date.now() - started,
        errorCode: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'TASK_FAILED',
      });
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    if (eventTimer) clearTimeout(eventTimer);
  }
}

async function updateHealthFile() {
  await writeFile(env.WORKER_HEALTH_FILE, `${Date.now()}\n`, 'utf8');
}

async function main() {
  await prisma.$connect();
  startPerformanceMetrics('worker');
  await recoverStaleTasks();
  await recoverStaleRequests();
  let lastCleanupAt = 0;
  let lastRecoveryAt = Date.now();
  let lastRequestRecoveryAt = Date.now();
  let nextLayerRecoveryAt = 0;
  let nextVideoSettlementAt = 0;
  let nextWalletSettlementAt = 0;
  let layerRecoveryActive = false;
  const requestRecoveryIntervalMs = Math.max(
    30_000,
    Math.min(5 * 60_000, Math.floor(env.AI_REQUEST_STALE_AFTER_MS / 4)),
  );
  log('worker_started', {
    concurrency: env.AI_WORKER_CONCURRENCY,
    videoConcurrency: env.AI_VIDEO_WORKER_CONCURRENCY,
    aiRequestStaleAfterMs: env.AI_REQUEST_STALE_AFTER_MS,
    aiRequestRecoveryIntervalMs: requestRecoveryIntervalMs,
  });

  while (!shuttingDown) {
    await updateHealthFile();
    if (Date.now() >= nextWalletSettlementAt) {
      nextWalletSettlementAt = Date.now() + 5_000;
      await requeueFundedSettlements(prisma).catch(() => log('wallet_settlement_recovery_failed'));
    }
    try {
      if (Date.now() >= nextVideoSettlementAt) {
        nextVideoSettlementAt = Date.now() + 5_000;
        await recoverVideoSettlement(prisma);
      }
      while (!shuttingDown && activeVideoTasks.size < env.AI_VIDEO_WORKER_CONCURRENCY) {
        const task = await claimVideoTask(prisma);
        if (!task) break;
        const promise = processVideoTask(prisma, task).finally(() => activeVideoTasks.delete(promise));
        activeVideoTasks.add(promise);
      }
    } catch {
      log('video_worker_dispatch_failed');
    }
    if (Date.now() - lastRecoveryAt > env.AI_TASK_STALE_AFTER_MS / 2) {
      await recoverStaleTasks();
      lastRecoveryAt = Date.now();
    }
    if (Date.now() - lastRequestRecoveryAt > requestRecoveryIntervalMs) {
      await recoverStaleRequests();
      lastRequestRecoveryAt = Date.now();
    }
    if (Date.now() - lastCleanupAt > 60 * 60_000) {
      const retentionMs = env.AI_TASK_RETENTION_DAYS * 24 * 60 * 60_000;
      const started = performance.now();
      const cleaned = await cleanupCompletedAiTasks(prisma, new Date(Date.now() - retentionMs))
        .finally(() => observeTime(perf.archive, started));
      if (cleaned.count > 0) log('tasks_cleaned', { count: cleaned.count });
      lastCleanupAt = Date.now();
    }

    while (!shuttingDown && active.size < env.AI_WORKER_CONCURRENCY) {
      const task = await claimNextAiTask(prisma, workerId);
      if (!task) break;
      const promise = executeTask(task).finally(() => active.delete(promise));
      active.add(promise);
    }
    if (!shuttingDown && !layerRecoveryActive && active.size < env.AI_WORKER_CONCURRENCY
      && Date.now() >= nextLayerRecoveryAt) {
      layerRecoveryActive = true;
      nextLayerRecoveryAt = Date.now() + 10_000;
      const recovery = recoverNextArkCanvasLayerOutput(prisma)
        .then(() => {})
        .catch(() => { log('ark_canvas_layer_recovery_error'); })
        .finally(() => {
          layerRecoveryActive = false;
          active.delete(recovery);
        });
      active.add(recovery);
    }
    await new Promise(resolve => setTimeout(resolve, env.AI_TASK_POLL_INTERVAL_MS));
  }
  await Promise.allSettled([...active, ...activeVideoTasks]);
}

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('worker_stopping', { signal, activeTasks: active.size });
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await main();
  await prisma.$disconnect();
} catch (error) {
  log('worker_fatal', { errorCode: 'WORKER_FATAL' });
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
}
