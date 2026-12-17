import { Prisma, type PrismaClient } from '@prisma/client';
import { serializeCredit } from './credit-amount.js';

// Only the desktop's explicit turn ids are safe to combine. A shared timestamp,
// model, conversation or similar description can also occur in unrelated tasks.
const turnPattern = '^((?:dsh-turn|dsh-verification-repair)-[a-z0-9]+-[a-z0-9]+)'
  + '(?:[.]step-[a-z0-9]+-[a-z0-9]+)?'
  + '(?:[.]dsh-r(?:[0-9]+|-child-[0-9]+|-team-[0-9]+-[0-9]+(?:-s[0-9]+)?))?$';

type Row = {
  head: string;
  id: string;
  requestId: string | null;
  isTurn: boolean;
  amount: string;
  total: string;
  balanceAfter: string;
  description: string | null;
  createdAt: Date;
  usage: Record<string, unknown> | null;
};

function tokenTotals(rows: Row[]) {
  let input = 0n, cacheRead = 0n, cacheWrite = 0n, output = 0n;
  for (const { usage, description } of rows) {
    const fields = [usage?.normalInputTokens, usage?.cachedInputTokens, usage?.cacheWriteTokens, usage?.outputTokens];
    const counts = fields.every(v => /^\d+$/.test(String(v))) ? fields.map(String)
      : description?.match(/输入 (\d+) · 缓存读 (\d+) · 缓存写 (\d+) · 输出 (\d+)/)?.slice(1);
    // A missing usage report must not turn into a zero or a partial total.
    if (!counts) return null;
    input += BigInt(counts[0]!);
    cacheRead += BigInt(counts[1]!);
    cacheWrite += BigInt(counts[2]!);
    output += BigInt(counts[3]!);
  }
  return { input: String(input), cacheRead: String(cacheRead), cacheWrite: String(cacheWrite), output: String(output) };
}

export async function getTurnUsage(prisma: PrismaClient, userId: string, limit: number, cursor?: string) {
  // Page by the latest charge of each turn, then fetch all of its calls in
  // the same snapshot. A raw ledger LIMIT would truncate long/interleaved turns.
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    WITH keyed AS (
      SELECT l.id, l."createdAt",
        COALESCE(CASE WHEN a.capability = 'LLM' THEN substring(a."clientRequestId" from ${turnPattern}) END,
                 'entry:' || l.id) AS bucket
      FROM "WalletLedger" l
      LEFT JOIN "AiRequest" a ON a.id = l."requestId" AND a."userId" = l."userId"
      WHERE l."userId" = ${userId} AND l.type = 'CHARGE' AND l.amount <> 0
    ), heads AS (
      SELECT DISTINCT ON (bucket) bucket, "createdAt", id
      FROM keyed ORDER BY bucket, "createdAt" DESC, id DESC
    ), page AS (
      SELECT * FROM heads
      ${cursor ? Prisma.sql`WHERE ("createdAt", id) < (SELECT "createdAt", id FROM keyed WHERE id = ${cursor})` : Prisma.empty}
      ORDER BY "createdAt" DESC, id DESC LIMIT ${limit + 1}
    )
    SELECT p.id AS head, l.id, l."requestId", p.bucket NOT LIKE 'entry:%' AS "isTurn",
           l.amount::text, (sum(l.amount) OVER (PARTITION BY p.id))::text AS total,
           l."balanceAfter"::text, l.description, l."createdAt",
           COALESCE(a."chargeBreakdown" #> '{details,usage}', a."chargeBreakdown" -> 'usage') AS usage
    FROM page p JOIN keyed k ON k.bucket = p.bucket
    JOIN "WalletLedger" l ON l.id = k.id
    LEFT JOIN "AiRequest" a ON a.id = l."requestId" AND a."userId" = l."userId"
    ORDER BY p."createdAt" DESC, p.id DESC, l."createdAt" DESC, l.id DESC
  `);
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.head);
    if (group) group.push(row);
    else groups.set(row.head, [row]);
  }

  const items = Array.from(groups.values()).slice(0, limit).map(group => {
    const latest = group[0]!;
    const item = {
      id: latest.id,
      requestId: latest.requestId,
      type: 'CHARGE',
      amount: serializeCredit(latest.total),
      balanceAfter: serializeCredit(latest.balanceAfter),
      description: latest.description,
      createdAt: latest.createdAt,
    };
    if (!latest.isTurn) return item;
    return {
      ...item,
      description: 'Chat 对话汇总',
      turn: {
        count: group.length,
        usage: tokenTotals(group),
        calls: group.map(({ id, description, createdAt, amount }) => ({
          id, description, createdAt, amount: serializeCredit(amount),
        })),
      },
    };
  });
  return { items, nextCursor: groups.size > limit ? items.at(-1)?.id ?? null : null };
}
