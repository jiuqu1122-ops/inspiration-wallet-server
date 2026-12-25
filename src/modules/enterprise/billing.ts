import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma } from '@prisma/client';

type Source = { userId?: string; memberId?: string | null };
// Only the authenticated session or a durable task can set this context.
// Settlement and release always take the account on the original receipt.
export const billingContext = new AsyncLocalStorage<Source>();

export function selectedMember(userId: string) {
  const source = billingContext.getStore();
  if (source?.memberId && source.userId !== userId) throw new Error('Billing identity changed');
  return source?.memberId ?? null;
}

type Delta = { increment?: Prisma.Decimal; decrement?: Prisma.Decimal };
type Changes = { availableCredits?: Delta; reservedCredits?: Delta; lifetimeConsumed?: Delta };
type Entry = { data: { userId: string; requestId: string; type: 'CHARGE' | 'RESERVE' | 'RELEASE' | 'REFUND';
  amount: Prisma.Decimal; balanceAfter: Prisma.Decimal; description: string } };

export function billingAccount(tx: Prisma.TransactionClient, userId: string, memberId: string | null) {
  const member = { id: memberId ?? '', userId };
  return {
    async debit(credits: Prisma.Decimal, data: Changes, reservation = false) {
      const availableCredits = { gte: credits };
      if (!memberId) return tx.wallet.updateMany({ where: { userId, availableCredits }, data });
      return tx.enterpriseMember.updateMany({ where: {
        ...member, availableCredits, joinedAt: { not: null },
        ...(reservation ? { enterprise: { revokedAt: null, owner: { status: 'ACTIVE' },
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } } : {}),
      }, data });
    },
    balance() {
      return memberId ? tx.enterpriseMember.findUniqueOrThrow({ where: member })
        : tx.wallet.findUniqueOrThrow({ where: { userId } });
    },
    change(data: Changes) {
      return memberId ? tx.enterpriseMember.update({ where: member, data })
        : tx.wallet.update({ where: { userId }, data });
    },
    record(entry: Entry) {
      if (!memberId) return tx.walletLedger.create(entry);
      const { requestId, type, amount, balanceAfter } = entry.data;
      // Never copy prompts, private usage descriptions or generated assets to the owner ledger.
      return tx.enterpriseLedger.create({ data: { memberId, requestId, type, balanceAfter,
        amount: type === 'CHARGE' || type === 'RESERVE' ? amount.abs().negated() : amount.abs() } });
    },
  };
}
