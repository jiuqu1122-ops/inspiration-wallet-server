ALTER TABLE "AiTask"
  ADD COLUMN "protocolVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "payloadHash" TEXT,
  ADD COLUMN "attemptId" TEXT,
  ADD COLUMN "leaseToken" TEXT,
  ADD COLUMN "lastEventSequence" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "eventBytes" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "eventFloorSequence" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "archivedAt" TIMESTAMP(3),
  ADD COLUMN "completionCheckpoint" JSONB,
  ADD COLUMN "cancelRequestedAt" TIMESTAMP(3),
  ADD COLUMN "aiRequestId" TEXT;

CREATE UNIQUE INDEX "AiTask_aiRequestId_key" ON "AiTask"("aiRequestId");
CREATE INDEX "AiTask_userId_status_idx" ON "AiTask"("userId", "status");
CREATE INDEX "AiTask_status_stage_heartbeatAt_idx" ON "AiTask"("status", "stage", "heartbeatAt");
CREATE INDEX "AiTask_protocolVersion_archivedAt_completedAt_idx" ON "AiTask"("protocolVersion", "archivedAt", "completedAt");
ALTER TABLE "AiTask" ADD CONSTRAINT "AiTask_aiRequestId_fkey"
  FOREIGN KEY ("aiRequestId") REFERENCES "AiRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "AiTaskEvent" (
  "taskId" TEXT NOT NULL,
  "sequence" BIGINT NOT NULL,
  "attemptId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiTaskEvent_pkey" PRIMARY KEY ("taskId", "sequence")
);
CREATE INDEX "AiTaskEvent_createdAt_idx" ON "AiTaskEvent"("createdAt");
ALTER TABLE "AiTaskEvent" ADD CONSTRAINT "AiTaskEvent_taskId_fkey"
  FOREIGN KEY ("taskId") REFERENCES "AiTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
