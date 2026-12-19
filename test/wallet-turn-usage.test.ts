import { PGlite } from '@electric-sql/pglite';
import type { Prisma, PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { walletRoutes } from '../src/modules/wallets/routes.js';

describe('wallet usage grouped by desktop turn', () => {
  const db = new PGlite();
  const app = Fastify();
  const url = '/v1/wallet/usage?groupBy=turn';
  const tokens = { inputTokens: '10', normalInputTokens: '7', cachedInputTokens: '3', cacheWriteTokens: '2', outputTokens: '1' };
  let returnedRows = 0;

  beforeAll(async () => {
    await db.exec(`
      CREATE TABLE "AiRequest" (
        id text PRIMARY KEY, "userId" text, "clientRequestId" text, capability text, "chargeBreakdown" jsonb,
        UNIQUE ("userId", "clientRequestId")
      );
      CREATE TABLE "WalletLedger" (
        id text PRIMARY KEY, "userId" text, "requestId" text REFERENCES "AiRequest", type text,
        amount numeric(24,6), "balanceAfter" numeric(24,6), description text, "createdAt" timestamptz(3)
      );
    `);
    const root = 'dsh-turn-mz7j62qn-5wfrnxab';
    const other = 'dsh-turn-mz7j62qn-w3r8pnla';
    const repair = 'dsh-verification-repair-mz7j62qn-7h573svn';
    const add = async (id: string, clientId: string | null, tick: number, options: {
      owner?: string; capability?: string; type?: string; amount?: string; description?: string; breakdown?: unknown;
    } = {}) => {
      const owner = options.owner ?? 'user-1';
      const requestId = clientId && 'request-' + id;
      if (clientId) {
        await db.query('INSERT INTO "AiRequest" VALUES ($1, $2, $3, $4, $5)', [
          requestId, owner, clientId, options.capability ?? 'LLM',
          JSON.stringify(options.breakdown === undefined ? { details: { usage: tokens } } : options.breakdown),
        ]);
      }
      await db.query(`INSERT INTO "WalletLedger" VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
        id, owner, requestId, options.type ?? 'CHARGE', options.amount ?? '0.100001', 100 - tick,
        options.description ?? 'Charge ' + id, new Date(Date.UTC(2026, 11, 1, 0, 0, tick)).toISOString(),
      ]);
    };
    // One turn spans more than the raw 50-row page size and overlaps another turn.
    await add('turn-1', root, 1);
    for (let i = 2; i <= 52; i++) await add('turn-' + i, root + '.dsh-r' + i, i);
    await add('turn-53', root + '.dsh-r-child-2', 53);
    await add('turn-54', root + '.dsh-r-team-2-3', 54);
    const step = root + '.step-mz7j67dz-ad830bc2';
    await add('turn-55', step, 55);
    await add('turn-56', step + '.dsh-r-team-1-2-s2', 56);
    await add('other-1', other, 5, { amount: '0.000001', breakdown: { usage: tokens } });
    await add('other-2', other + '.dsh-r2', 56, {
      amount: '9876543210.123456', breakdown: null,
      description: 'Chat Token 结算 · old · 输入 11 · 缓存读 5 · 缓存写 13 · 输出 17',
    });
    await add('image', root + '.dsh-r90', 25, { capability: 'IMAGE' });
    await add('unrelated', root + '.dsh-r90-copy', 21);
    await add('repair-1', repair, 12);
    await add('repair-2', repair + '.dsh-r2', 19, { breakdown: { details: { usage: null } } });
    await add('standalone', null, 7);
    await add('foreign', root, 62, { owner: 'user-2' });
    await add('zero', root + '.dsh-r91', 61, { amount: '0' });
    await add('reserve', root + '.dsh-r92', 60, { type: 'RESERVE' });

    // A different account uses the same root. Its first and last calls straddle
    // a 1,100-call turn plus several lookalikes that must stay separate.
    const owner = 'large';
    await add('old', root, 1, { owner, amount: '0.000001' });
    await add('similar', root + 'a.dsh-r1', 2, { owner });
    await add('malformed', root + '.dsh-r1-copy', 3, { owner });
    await add('non-llm', root + '.dsh-r3', 4, { owner, capability: 'IMAGE' });
    await db.exec(`
      INSERT INTO "WalletLedger" VALUES
        ('wrong-owner', 'user-2', 'request-old', 'CHARGE', 99, 1, NULL, '2026-12-01 00:00:05Z');
      INSERT INTO "AiRequest"
      SELECT 'r-' || i, 'large', 'dsh-turn-long-test.dsh-r' || i, 'LLM', NULL
      FROM generate_series(1, 1100) i;
      INSERT INTO "WalletLedger"
      SELECT 'long-' || i, 'large', 'r-' || i, 'CHARGE', 0.000001, 75, NULL,
             timestamptz '2026-12-01 00:00:05Z' + i * interval '1 millisecond'
      FROM generate_series(1, 1100) i;
    `);
    await add('new', root + '.dsh-r2', 7, { owner, amount: '-0.100002' });

    app.decorate('prisma', {
      $queryRaw: async (query: Prisma.Sql) => {
        const { rows } = await db.query(query.text, query.values);
        returnedRows += rows.length;
        return rows;
      },
    } as unknown as PrismaClient);
    app.decorate('authenticateAccessToken', async request => {
      request.user = { sub: request.headers['x-test-user'] } as typeof request.user;
    });
    await app.register(walletRoutes, { prefix: '/v1/wallet' });
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.close();
  });

  async function page(limit: number, cursor?: string, userId = 'user-1') {
    returnedRows = 0;
    const result = await app.inject({
      method: 'GET', url: url + '&limit=' + limit + (cursor ? '&cursor=' + cursor : ''),
      headers: { 'x-test-user': userId },
    });
    expect(result.statusCode, result.body).toBe(200);
    return result.json();
  }

  it('returns complete newest-first calls and exact totals even when the page fits only one turn', async () => {
    const { items, nextCursor } = await page(1);
    expect(nextCursor).toBe('turn-56');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'turn-56', requestId: 'request-turn-56', type: 'CHARGE', amount: '5.600056',
      balanceAfter: '44.000000', createdAt: '2026-12-01T00:00:56.000Z',
      turn: { count: 56, usage: { input: '392', cacheRead: '168', cacheWrite: '112', output: '56' } },
    });
    expect(items[0].turn.calls).toEqual(Array.from({ length: 56 }, (_, index) => ({
      id: 'turn-' + (56 - index), description: 'Charge turn-' + (56 - index), amount: '0.100001',
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 56 - index)).toISOString(),
    })));
  });

  it('paginates by latest charge including timestamp ties and supports historical usage formats', async () => {
    const second = await page(2, 'turn-56');
    expect(returnedRows).toBe(3);
    expect(second.nextCursor).toBe('image');
    expect(second.items[0]).toMatchObject({
      id: 'other-2', amount: '9876543210.123457',
      turn: { count: 2, usage: { input: '18', cacheRead: '8', cacheWrite: '15', output: '18' } },
    });
    expect(second.items[1]).toEqual({
      id: 'image', requestId: 'request-image', type: 'CHARGE', description: 'Charge image',
      amount: '0.100001', balanceAfter: '75.000000', createdAt: '2026-12-01T00:00:25.000Z',
    });
    const last = await page(3, second.nextCursor);
    expect(last.nextCursor).toBeNull();
    expect(last.items.map((item: { id: string }) => item.id)).toEqual(['unrelated', 'repair-2', 'standalone']);
    expect(last.items[0]).not.toHaveProperty('turn');
    expect(last.items[1].turn).toMatchObject({ count: 2, usage: null });
    expect(last.items[2]).not.toHaveProperty('turn');
    expect(last.items[2].requestId).toBeNull();
  });

  it('never uses another account’s cursor, a zero charge or a reservation as a page boundary', async () => {
    for (const cursor of ['foreign', 'zero', 'reserve']) {
      expect(await page(50, cursor)).toEqual({ items: [], nextCursor: null });
    }
  });

  it('finds distant calls without fetching the next turn’s 1,100 rows', async () => {
    const first = await page(1, undefined, 'large');
    expect(returnedRows).toBe(2);
    expect(first.nextCursor).toBe('new');
    expect(first.items).toMatchObject([{
      id: 'new', amount: '-0.100001', balanceAfter: '93.000000',
      turn: { count: 2, calls: [{ id: 'new' }, { id: 'old' }], usage: { input: '14', output: '2' } },
    }]);
  });

  it('looks beyond the recent window when two visible turns fill it without a third head', async () => {
    const first = await page(2, undefined, 'large');
    expect(returnedRows).toBe(1102);
    expect(first.nextCursor).toBe('long-1100');
    expect(first.items[1]).toMatchObject({ id: 'long-1100', amount: '0.001100', turn: { count: 1100 } });
    expect(first.items[1].turn.calls.at(-1).id).toBe('long-1');
    const last = await page(3, first.nextCursor, 'large');
    expect(last.items.map((item: { id: string }) => item.id)).toEqual(['non-llm', 'malformed', 'similar']);
    expect(last.nextCursor).toBeNull();
  });
});
