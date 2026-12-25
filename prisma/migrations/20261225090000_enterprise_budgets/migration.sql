-- AlterTable
ALTER TABLE "AiTask" ADD COLUMN     "billingMemberId" TEXT;

-- AlterTable
ALTER TABLE "License" ADD COLUMN     "billingMemberId" TEXT;

-- AlterTable
ALTER TABLE "AuthSession" ADD COLUMN     "billingMemberId" TEXT;

-- AlterTable
ALTER TABLE "AiRequest" ADD COLUMN     "billingMemberId" TEXT;

-- CreateTable
CREATE TABLE "Enterprise" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "seatLimit" INTEGER NOT NULL CHECK ("seatLimit" >= 0),
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Enterprise_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EnterpriseMember" (
    "id" TEXT NOT NULL,
    "enterpriseId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3),
    "addedByAdmin" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "availableCredits" DECIMAL(24,6) NOT NULL DEFAULT 0,
    "reservedCredits" DECIMAL(24,6) NOT NULL DEFAULT 0,
    "lifetimeConsumed" DECIMAL(24,6) NOT NULL DEFAULT 0,

    CONSTRAINT "EnterpriseMember_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EnterpriseMember_nonnegative" CHECK ("availableCredits" >= 0 AND "reservedCredits" >= 0 AND "lifetimeConsumed" >= 0)
);

-- CreateTable
CREATE TABLE "EnterpriseLedger" (
    "id" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "requestId" TEXT,
    "type" "WalletLedgerType" NOT NULL,
    "amount" DECIMAL(24,6) NOT NULL,
    "balanceAfter" DECIMAL(24,6) NOT NULL,
    "operationKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EnterpriseLedger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Enterprise_ownerId_key" ON "Enterprise"("ownerId");

-- CreateIndex
CREATE INDEX "EnterpriseMember_userId_idx" ON "EnterpriseMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "EnterpriseMember_enterpriseId_userId_key" ON "EnterpriseMember"("enterpriseId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "EnterpriseLedger_operationKey_key" ON "EnterpriseLedger"("operationKey");

-- CreateIndex
CREATE INDEX "EnterpriseLedger_memberId_createdAt_id_idx" ON "EnterpriseLedger"("memberId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "EnterpriseLedger_requestId_idx" ON "EnterpriseLedger"("requestId");

-- AddForeignKey
ALTER TABLE "Enterprise" ADD CONSTRAINT "Enterprise_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnterpriseMember" ADD CONSTRAINT "EnterpriseMember_enterpriseId_fkey" FOREIGN KEY ("enterpriseId") REFERENCES "Enterprise"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnterpriseMember" ADD CONSTRAINT "EnterpriseMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnterpriseLedger" ADD CONSTRAINT "EnterpriseLedger_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnterpriseLedger" ADD CONSTRAINT "EnterpriseLedger_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "AiRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiTask" ADD CONSTRAINT "AiTask_billingMemberId_fkey" FOREIGN KEY ("billingMemberId") REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "License" ADD CONSTRAINT "License_billingMemberId_fkey" FOREIGN KEY ("billingMemberId") REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_billingMemberId_fkey" FOREIGN KEY ("billingMemberId") REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiRequest" ADD CONSTRAINT "AiRequest_billingMemberId_fkey" FOREIGN KEY ("billingMemberId") REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
