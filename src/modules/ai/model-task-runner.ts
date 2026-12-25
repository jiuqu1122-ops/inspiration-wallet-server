import { AiTaskType, type PrismaClient } from '@prisma/client';
import { agentTaskPayloadSchema, inspirationTaskPayloadSchema } from './task-schema.js';
import { executeWalletAgentChat, executeWalletInspirationAnalysis, resumeTaskCompletion, SettlementCreditsRequired, type AgentExecutionOptions } from './service.js';
import { failAiTask, readTaskRecoveryState, type ClaimedAiTask } from './task-service.js';
import { executionLease, type TaskExecutionIdentity } from './task-events.js';
import { billingContext } from '../enterprise/billing.js';

export async function runClaimedModelTask(
  prisma: PrismaClient, task: ClaimedAiTask, identity: TaskExecutionIdentity, options: AgentExecutionOptions = {},
): Promise<'completed' | 'settlement_pending' | 'failed'> {
  return billingContext.run({ userId: task.userId, memberId: task.billingMemberId },
    () => executeClaimedTask(prisma, task, identity, options));
}

async function executeClaimedTask(
  prisma: PrismaClient, task: ClaimedAiTask, identity: TaskExecutionIdentity, options: AgentExecutionOptions,
): Promise<'completed' | 'settlement_pending' | 'failed'> {
  try {
    if (task.resume) {
      await resumeTaskCompletion(prisma, identity);
    } else if (task.type === AiTaskType.AGENT_CHAT) {
      await executeWalletAgentChat(prisma, { userId: task.userId, clientRequestId: task.requestId,
        ...agentTaskPayloadSchema.parse(task.payload) }, { ...options, task: identity });
    } else {
      await executeWalletInspirationAnalysis(prisma, { userId: task.userId, clientRequestId: task.requestId,
        ...inspirationTaskPayloadSchema.parse(task.payload) }, { ...options, task: identity });
    }
    return 'completed';
  } catch (error) {
    const current = await readTaskRecoveryState(prisma, task.id);
    if (current?.status === 'SUCCEEDED') return 'completed';
    if (current?.status === 'RUNNING' && current.hasCheckpoint) {
      if (error instanceof SettlementCreditsRequired) {
        await failAiTask(prisma, task.id, identity.workerId, error, identity.leaseToken);
        return 'failed';
      }
      // The provider has finished. A billing/DB outage must never destroy its
      // durable receipt, release its hold, or send another provider request.
      await prisma.aiTask.updateMany({ where: { id: task.id, status: 'RUNNING', workerId: identity.workerId,
        attemptId: identity.attemptId, ...executionLease(identity) }, data: { stage: 'settlement_pending', heartbeatAt: new Date() } });
      return 'settlement_pending';
    }
    await options.beforeFinalize?.().catch(() => undefined);
    await failAiTask(prisma, task.id, identity.workerId, error, identity.leaseToken);
    return 'failed';
  }
}
