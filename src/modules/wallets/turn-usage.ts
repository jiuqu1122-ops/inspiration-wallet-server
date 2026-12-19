import { Prisma, type PrismaClient } from '@prisma/client';
import { serializeCredit } from './credit-amount.js';

// Only the desktop's explicit turn ids are safe to combine. A shared timestamp,
// model, conversation or similar description can also occur in unrelated tasks.
const turnPattern = '^((?:dsh-turn|dsh-verification-repair)-[a-z0-9]+-[a-z0-9]+)'
  + '(?:[.]step-[a-z0-9]+-[a-z0-9]+)?'
  + '(?:[.]dsh-r(?:[0-9]+|-child-[0-9]+|-team-[0-9]+-[0-9]+(?:-s[0-9]+)?))?$';

type Row = {
  head: string;
  more: boolean;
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

const recentChargeLimit = 1024;
const usage = Prisma.sql`COALESCE(a."chargeBreakdown" #> '{details,usage}', a."chargeBreakdown" -> 'usage')`;
const member = Prisma.sql`p."createdAt" AS "headTime", p.id AS head, p.more,
                          l.id, l."requestId", l.amount, l."balanceAfter", l.description, l."createdAt"`;

function charge(userId: string) {
  return Prisma.sql`l."userId" = ${userId} AND l.type = 'CHARGE' AND l.amount <> 0`;
}

// The extra head determines nextCursor. Never expand its (possibly very large) set of calls.
function probe(source: Prisma.Sql, limit: number, boundary = Prisma.empty) {
  return Prisma.sql`
    keyed AS (
      SELECT l.id, l."createdAt",
             COALESCE(substring(a."clientRequestId" from ${turnPattern}), 'entry:' || l.id) AS bucket
      FROM (${source}) l
      LEFT JOIN "AiRequest" a ON a.id = l."requestId" AND a."userId" = l."userId" AND a.capability = 'LLM'
    ), heads AS (
      SELECT DISTINCT ON (bucket) bucket, "createdAt", id
      FROM keyed ORDER BY bucket, "createdAt" DESC, id DESC
    ), probe AS (
      SELECT * FROM heads ${boundary}
      ORDER BY "createdAt" DESC, id DESC LIMIT ${limit + 1}
    )`;
}

function page(limit: number, condition = Prisma.empty) {
  return Prisma.sql`page AS (
    SELECT *, count(*) OVER () > ${limit}::bigint AS more FROM probe ${condition}
    ORDER BY "createdAt" DESC, id DESC LIMIT ${limit}
  )`;
}

function historyMembers(userId: string, limit: number, cursor?: string) {
  const source = Prisma.sql`SELECT l.id, l."createdAt", l."requestId", l."userId"
                            FROM "WalletLedger" l WHERE ${charge(userId)}`;
  // Filtering charges before finding heads would let older calls of a previous page reappear.
  const boundary = cursor
    ? Prisma.sql`WHERE ("createdAt", id) < (SELECT "createdAt", id FROM boundary)`
    : Prisma.empty;
  const members = Prisma.sql`
    WITH ${probe(source, limit, boundary)}, ${page(limit)}
    SELECT ${member}, p.bucket NOT LIKE 'entry:%' AS "isTurn", ${usage} AS usage
    FROM page p JOIN keyed k ON k.bucket = p.bucket
    JOIN "WalletLedger" l ON l.id = k.id AND ${charge(userId)}
    LEFT JOIN "AiRequest" a ON p.bucket NOT LIKE 'entry:%' AND a.id = l."requestId" AND a."userId" = l."userId"`;
  if (!cursor) return members;
  return Prisma.sql`
    WITH boundary AS (
      SELECT l."createdAt", l.id FROM "WalletLedger" l WHERE l.id = ${cursor} AND ${charge(userId)}
    )
    SELECT * FROM (${members}) calls WHERE EXISTS (SELECT FROM boundary)`;
}

function firstPageMembers(userId: string, limit: number) {
  // A newest-first prefix proves the first N heads once we have N+1 distinct buckets.
  // If it runs out of space before that, only the full history can decide has-more.
  const recent = Prisma.sql`SELECT * FROM recent`;
  const fastPage = page(limit, Prisma.sql`WHERE (SELECT fast FROM decision)`);
  return Prisma.sql`
    WITH recent AS MATERIALIZED (
      SELECT l.id, l."createdAt", l."requestId", l."userId"
      FROM "WalletLedger" l WHERE ${charge(userId)}
      ORDER BY l."createdAt" DESC, l.id DESC LIMIT ${recentChargeLimit}
    ), ${probe(recent, limit)}, decision AS (
      SELECT EXISTS (
        SELECT FROM pg_catalog.pg_database d, pg_catalog.pg_attribute c
        WHERE d.datname = current_database() AND d.datlocprovider = 'c' AND d.datcollate IN ('C', 'POSIX')
          AND c.attrelid = '"AiRequest"'::regclass AND c.attname = 'clientRequestId'
          AND c.attcollation = 'pg_catalog."default"'::regcollation
      ) AND ((SELECT count(*) FROM recent) < ${recentChargeLimit}::bigint
             OR (SELECT count(*) FROM probe) > ${limit}::bigint) AS fast
    ), ${fastPage}
    SELECT ${member}, true AS "isTurn", l.usage
    FROM page p JOIN LATERAL (
      SELECT l.id, l."requestId", l.amount, l."balanceAfter", l.description, l."createdAt", ${usage} AS usage
      FROM "AiRequest" a JOIN "WalletLedger" l ON l."requestId" = a.id AND l."userId" = a."userId"
      WHERE a."userId" = ${userId} AND a.capability = 'LLM' AND l.type = 'CHARGE' AND l.amount <> 0
        -- In byte order the root and all root.* calls fall below root/. Recheck the full grammar.
        AND a."clientRequestId" >= p.bucket AND a."clientRequestId" < p.bucket || '/'
        AND substring(a."clientRequestId" from ${turnPattern}) = p.bucket
      OFFSET 0 -- Keep the indexed range lookup local to each selected turn.
    ) l ON p.bucket NOT LIKE 'entry:%'
    UNION ALL
    SELECT ${member}, false AS "isTurn", NULL::jsonb AS usage
    FROM page p JOIN "WalletLedger" l ON l.id = p.id AND ${charge(userId)}
    WHERE p.bucket LIKE 'entry:%'
    UNION ALL
    SELECT * FROM (${historyMembers(userId, limit)}) fallback WHERE NOT (SELECT fast FROM decision)`;
}

export async function getTurnUsage(prisma: PrismaClient, userId: string, limit: number, cursor?: string) {
  // Select heads and fetch complete, all-time calls within one database snapshot.
  const members = cursor ? historyMembers(userId, limit, cursor) : firstPageMembers(userId, limit);
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT head, more, id, "requestId", "isTurn", amount::text,
           (sum(amount) OVER (PARTITION BY head))::text AS total,
           "balanceAfter"::text, description, "createdAt", usage
    FROM (${members}) calls
    ORDER BY "headTime" DESC, head DESC, "createdAt" DESC, id DESC
  `);
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.head);
    if (group) group.push(row);
    else groups.set(row.head, [row]);
  }

  const items = Array.from(groups.values()).map(group => {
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
  return { items, nextCursor: rows[0]?.more ? items.at(-1)?.id ?? null : null };
}
