import { AiTaskType, type AiTask, type PrismaClient } from '@prisma/client';
import { agentTaskPayloadSchema, inspirationTaskPayloadSchema } from './task-schema.js';
import { executeWalletAgentChat, executeWalletInspirationAnalysis, resumeTaskCompletion, type AgentExecutionOptions } from './service.js';
import { failAiTask } from './task-service.js';
import { executionLease, type TaskExecutionIdentity } from './task-events.js';

export async function runClaimedModelTask(
  prisma: PrismaClient, task: AiTask, identity: TaskExecutionIdentity, options: AgentExecutionOptions = {},
): Promise<'completed' | 'settlement_pending' | 'failed'> {
  try {
    if (task.completionCheckpoint !== null) {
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
    const current = await prisma.aiTask.findUnique({ where: { id: task.id } });
    if (current?.status === 'SUCCEEDED') return 'completed';
    if (current?.status === 'RUNNING' && current.completionCheckpoint !== null) {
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
