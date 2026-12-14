import type { AiRequestStatus, PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findVideoSettlementCandidate, recoverVideoSettlement } from '../src/modules/ai/video-worker.js';
import { settleVideoRequestIfTerminal } from '../src/modules/ai/video-task-service.js';
import { isolatedPg17 } from './isolated-pg17.js';

// Frozen 6ca6baf predicate. Query both implementations against the same committed rows.
function original(prisma: PrismaClient) {
  return prisma.aiRequest.findFirst({
    where: { capability: 'VIDEO', OR: [
      { status: { in: ['RESERVED', 'PROCESSING'] },
        videoTasks: { some: {}, every: { status: { in: ['SUCCEEDED', 'FAILED'] } } } },
      { status: 'SUCCEEDED', videoDispatch: null, chargedCredits: { gt: 0 },
        videoTasks: { some: { id: { startsWith: 'video-legacy-' } }, every: { status: 'FAILED' } } },
    ] },
    select: { id: true }, orderBy: { createdAt: 'asc' },
  });
}

describe.skipIf(!process.env.PERF_POSTGRES_URL)('PG17 video settlement candidate equivalence', () => {
  let db: Awaited<ReturnType<typeof isolatedPg17>>;
  let prisma: PrismaClient;
  beforeAll(async () => {
    db = await isolatedPg17();
    prisma = db.prisma;
    await prisma.user.create({ data: { id: 'owner', wallet: { create: {} } } });
  }, 30000);
  afterAll(async () => { await db?.close(); });
  async function reset() {
    await prisma.walletLedger.deleteMany();
    await prisma.aiRequest.deleteMany();
    await prisma.wallet.update({ where: { userId: 'owner' },
      data: { availableCredits: 100, reservedCredits: 0, lifetimeConsumed: 0 } });
  }
  beforeEach(reset);
  afterEach(() => { vi.useRealTimers(); });

  async function add(id: string, status: AiRequestStatus, outputs: string[], options: {
    legacy?: boolean; charged?: number; time?: number; dispatch?: string; unrelated?: boolean;
  } = {}) {
    const hold = ['RESERVED', 'PROCESSING'].includes(status) ? 10 : 0;
    const charged = options.charged ?? (status === 'SUCCEEDED' ? 10 : 0);
    await prisma.wallet.update({ where: { userId: 'owner' }, data: {
      availableCredits: { decrement: hold + charged }, reservedCredits: { increment: hold },
      lifetimeConsumed: { increment: charged },
    } });
    await prisma.aiRequest.create({ data: {
      id, userId: 'owner', clientRequestId: id, logicalModel: 'mock', status,
      capability: options.unrelated ? 'LLM' : 'VIDEO', estimatedCredits: 10, chargedCredits: charged,
      videoDispatch: options.dispatch ?? null, createdAt: new Date(options.time ?? 0),
      videoTasks: { create: outputs.map((state, outputIndex) => ({
        id: (options.legacy && !outputIndex ? 'video-legacy-' : 'managed-') + id + outputIndex,
        outputIndex, status: state, resultUrl: state === 'SUCCEEDED' ? 'https://example.test/out.mp4' : null,
      })) },
    } });
  }
  async function state() {
    return JSON.parse(JSON.stringify({
      wallet: await prisma.wallet.findFirst({ select: { availableCredits: true, reservedCredits: true, lifetimeConsumed: true } }),
      ledger: await prisma.walletLedger.findMany({ orderBy: [{ requestId: 'asc' }, { type: 'asc' }],
        select: { requestId: true, type: true, amount: true, balanceAfter: true } }),
      requests: await prisma.aiRequest.findMany({ orderBy: { id: 'asc' },
        select: { id: true, status: true, chargedCredits: true, result: true, failureDiagnostic: true } }),
    }));
  }
  it('has no candidate on an empty database', async () => {
    expect(await original(prisma)).toBeNull();
    expect(await findVideoSettlementCandidate(prisma)).toBeNull();
    await recoverVideoSettlement(prisma);
    expect(await prisma.walletLedger.count()).toBe(0);
  });
  const cases: [string, AiRequestStatus, string[], Parameters<typeof add>[3], boolean][] = [
    ['empty outputs', 'PROCESSING', [], {}, false],
    ['historical empty', 'SUCCEEDED', [], { legacy: true }, false],
    ['historical all failed', 'SUCCEEDED', ['FAILED', 'FAILED'], { legacy: true }, true],
    ['historical partial failure', 'SUCCEEDED', ['FAILED', 'SUCCEEDED'], { legacy: true }, false],
    ['historical still processing', 'SUCCEEDED', ['FAILED', 'PROCESSING'], { legacy: true }, false],
    ['already refunded', 'REFUNDED', ['FAILED'], { legacy: true }, false],
    ['zero charge', 'SUCCEEDED', ['FAILED'], { legacy: true, charged: 0 }, false],
    ['dispatch retained', 'SUCCEEDED', ['FAILED'], { legacy: true, dispatch: 'opaque' }, false],
    ['no historical prefix', 'SUCCEEDED', ['FAILED'], {}, false],
    ['modern all succeeded', 'RESERVED', ['SUCCEEDED', 'SUCCEEDED'], {}, true],
    ['modern all failed', 'PROCESSING', ['FAILED', 'FAILED'], {}, true],
    ['modern partial success', 'PROCESSING', ['SUCCEEDED', 'FAILED'], {}, true],
    ['unfinished', 'RESERVED', ['SUCCEEDED', 'PERSISTENCE_PENDING'], {}, false],
    ['unrelated capability', 'PROCESSING', ['FAILED'], { unrelated: true }, false],
  ];
  it.each(cases)('%s', async (_label, status, outputs, opts, eligible) => {
    // Pin only Date, including generated failure diagnostic timestamps.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T00:00:00Z') });
    const seed = () => add('case', status, outputs, opts);
    await seed();
    const old = await original(prisma);
    expect(old).toEqual(eligible ? { id: 'case' } : null);
    expect(await findVideoSettlementCandidate(prisma)).toEqual(old);
    if (old) await settleVideoRequestIfTerminal(prisma, old.id);
    const expected = await state();
    await reset();
    await seed();
    await recoverVideoSettlement(prisma);
    expect(await state()).toEqual(expected);
    await recoverVideoSettlement(prisma);
    expect(await state()).toEqual(expected);
    expect(await findVideoSettlementCandidate(prisma)).toBeNull();
  });
  it('selects globally earliest and drains ties exactly once regardless of tie order', async () => {
    await add('new', 'RESERVED', ['SUCCEEDED'], { time: 3 });
    await add('old', 'SUCCEEDED', ['FAILED'], { legacy: true, time: 1 });
    await add('tie1', 'PROCESSING', ['FAILED'], { time: 2 });
    await add('tie2', 'SUCCEEDED', ['FAILED'], { legacy: true, time: 2 });
    const tied = new Set(['tie1', 'tie2']);
    for (let i = 0; i < 4; i++) {
      const old = await original(prisma);
      const next = await findVideoSettlementCandidate(prisma);
      if (i === 1 || i === 2) {
        expect(tied.has(old!.id)).toBe(true);
        expect(tied.delete(next!.id)).toBe(true);
      } else {
        expect(next).toEqual(old);
        expect(next!.id).toBe(i ? 'new' : 'old');
      }
      await recoverVideoSettlement(prisma);
    }
    expect(await findVideoSettlementCandidate(prisma)).toBeNull();
    expect(await prisma.walletLedger.count()).toBe(4);
  });
  it.each([true, false])('concurrent workers and repeat recovery, historical %s', async legacy => {
    await add('race', legacy ? 'SUCCEEDED' : 'PROCESSING', legacy ? ['FAILED'] : ['FAILED', 'SUCCEEDED'], { legacy });
    await Promise.all(Array.from({ length: 8 }, () => recoverVideoSettlement(prisma)));
    await recoverVideoSettlement(prisma);
    const { wallet, ledger } = await state();
    expect(wallet).toEqual({ availableCredits: legacy ? '100' : '95', reservedCredits: '0',
      lifetimeConsumed: legacy ? '0' : '5' });
    expect(ledger.map(({ type, amount }: { type: string; amount: string }) => [type, amount]))
      .toEqual(legacy ? [['REFUND', '10']] : expect.arrayContaining([['CHARGE', '5'], ['RELEASE', '5']]));
    expect(ledger).toHaveLength(legacy ? 1 : 2);
  });
});
