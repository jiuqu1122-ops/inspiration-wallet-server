import { Prisma, type PrismaClient } from '@prisma/client';
import { hashEnterprisePassword } from '../auth/enterprise-password.js';
import { creditDecimal, serializeCredit } from '../wallets/credit-amount.js';

type Db = Prisma.TransactionClient;
export class EnterpriseError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

function validity({ expiresAt }: { expiresAt: Date | null }) {
  return { expiresAt: expiresAt?.toISOString() ?? null, expired: !!expiresAt && expiresAt.getTime() <= Date.now() };
}

function requireActive(company: { expiresAt: Date | null }) {
  if (validity(company).expired) throw new EnterpriseError('企业账号已到期，请联系平台续期', 403);
}

export const enterpriseSelect = {
  enterprise: { select: { name: true, revokedAt: true, expiresAt: true } },
  enterpriseMembers: {
    where: { enterprise: { revokedAt: null } },
    select: { id: true, joinedAt: true, availableCredits: true, reservedCredits: true,
      login: { select: { username: true } },
      enterprise: { select: { name: true, expiresAt: true } } },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.UserSelect;

export function summarizeEnterprise(user: Prisma.UserGetPayload<{ select: typeof enterpriseSelect }>, memberId?: string | null) {
  const owner = user.enterprise && !user.enterprise.revokedAt ? { name: user.enterprise.name, ...validity(user.enterprise) } : null;
  if (!owner && !user.enterpriseMembers?.length) return undefined;
  return {
    owner,
    username: user.enterpriseMembers.find(m => m.login)?.login?.username,
    selectedMemberId: user.enterpriseMembers.find(m => m.id === memberId && m.joinedAt)?.id ?? null,
    memberships: user.enterpriseMembers.map(m => ({
      id: m.id, name: m.enterprise.name, joined: !!m.joinedAt, ...validity(m.enterprise),
      availableCredits: serializeCredit(m.availableCredits), reservedCredits: serializeCredit(m.reservedCredits),
    })),
  };
}

async function companyPanel(db: Db, ownerId: string, includeArchived: boolean) {
  const company = await db.enterprise.findUnique({ where: { ownerId, ...(!includeArchived && { revokedAt: null }) }, select: {
    revokedAt: true, expiresAt: true,
    name: true, seatLimit: true, owner: { select: { wallet: { select: { availableCredits: true } } } },
    members: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: {
      id: true, joinedAt: true, availableCredits: true, reservedCredits: true, lifetimeConsumed: true,
      login: { select: { username: true } },
      user: { select: { email: true, displayName: true } },
    } },
  } });
  if (!company) return null;
  return { revoked: !!company.revokedAt, panel: {
    ...validity(company),
    name: company.name, seatLimit: company.seatLimit, availableCredits: serializeCredit(company.owner.wallet?.availableCredits ?? 0),
    members: company.members.map(m => ({
      id: m.id, ...m.user, username: m.login?.username, joined: !!m.joinedAt, availableCredits: serializeCredit(m.availableCredits),
      reservedCredits: serializeCredit(m.reservedCredits), consumedCredits: serializeCredit(m.lifetimeConsumed),
      allocatedCredits: serializeCredit(m.availableCredits.plus(m.reservedCredits).plus(m.lifetimeConsumed)),
    })),
  } };
}

export async function ownerPanel(db: Db, ownerId: string) {
  return (await companyPanel(db, ownerId, false))?.panel ?? null;
}

export async function adminEnterprisePanel(db: Db, userId: string) {
  const owned = await companyPanel(db, userId, true);
  const memberships = await db.enterpriseMember.findMany({
    where: { userId, joinedAt: { not: null } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, availableCredits: true, reservedCredits: true,
      enterprise: { select: { name: true, ownerId: true, revokedAt: true, expiresAt: true } },
      user: { select: { displayName: true, email: true } }, login: { select: { username: true } } },
  });
  return {
    company: owned && !owned.revoked ? owned.panel : null,
    archivedCompany: owned?.revoked ? owned.panel : null,
    accounts: memberships.map(m => ({
      id: m.id, name: m.enterprise.name, ownerId: m.enterprise.ownerId, userId, ...m.user,
      username: m.login?.username, revoked: !!m.enterprise.revokedAt, ...validity(m.enterprise),
      availableCredits: serializeCredit(m.availableCredits), reservedCredits: serializeCredit(m.reservedCredits),
    })),
  };
}

export async function provisionEnterprise(db: Db, ownerId: string, name: string, seatLimit: number, expiresAt: Date | null = null) {
  const user = await db.user.findFirst({ where: { id: ownerId, status: 'ACTIVE', emailVerifiedAt: { not: null },
    wallet: { isNot: null } }, select: { id: true } });
  if (!user) throw new EnterpriseError('请先选择有效的已注册邮箱账号', 400);
  await db.enterprise.upsert({ where: { ownerId }, create: { ownerId, name, seatLimit, expiresAt }, update: {} });
  await db.enterprise.updateMany({ where: { ownerId, revokedAt: { not: null } },
    data: { revokedAt: null, name, seatLimit, expiresAt } });
  return ownerPanel(db, ownerId);
}

export async function revokeEnterprise(prisma: PrismaClient, ownerId: string) {
  return prisma.$transaction(async tx => {
    // Lock in the same order as transfers. Check all reservations before moving any balance.
    const [company] = await tx.$queryRaw<{ id: string; revokedAt: Date | null }[]>`
      SELECT id, "revokedAt" FROM "Enterprise" WHERE "ownerId" = ${ownerId} FOR UPDATE`;
    if (!company) throw new EnterpriseError('该用户尚未开通企业主', 404);
    if (company.revokedAt) return { company: null };
    const enterpriseId = company.id;
    await tx.$queryRaw`SELECT "userId" FROM "Wallet" WHERE "userId" = ${ownerId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "EnterpriseMember" WHERE "enterpriseId" = ${enterpriseId} ORDER BY id FOR UPDATE`;
    const members = await tx.enterpriseMember.findMany({ where: { enterpriseId },
      select: { id: true, availableCredits: true, reservedCredits: true,
        login: { select: { username: true } }, user: { select: { email: true } } } });
    if (members.some(m => !m.reservedCredits.isZero())) {
      throw new EnterpriseError('还有任务正在使用企业预留积分，请等待结算后再撤销');
    }
    for (const member of members) {
      const amount = member.availableCredits;
      if (!amount.gt(0)) continue;
      const wallet = await tx.wallet.update({ where: { userId: ownerId }, data: { availableCredits: { increment: amount } } });
      await tx.enterpriseMember.update({ where: { id: member.id }, data: { availableCredits: 0 } });
      await tx.walletLedger.create({ data: { userId: ownerId, amount, type: 'ADJUSTMENT',
        balanceAfter: wallet.availableCredits, description: '撤销企业主，收回企业额度自 '
          + (member.login?.username ?? member.user.email ?? member.id) } });
      await tx.enterpriseLedger.create({ data: { memberId: member.id, amount: amount.negated(),
        type: 'ADJUSTMENT', balanceAfter: 0 } });
    }
    const selected = { billingMemberId: { in: members.map(m => m.id) } };
    await tx.license.updateMany({ where: selected, data: { billingMemberId: null } });
    await tx.authSession.updateMany({ where: selected, data: { billingMemberId: null } });
    await tx.enterpriseMember.deleteMany({ where: { enterpriseId, joinedAt: null } });
    await tx.enterprise.update({ where: { id: enterpriseId }, data: { revokedAt: new Date() } });
    return { company: null };
  });
}

export async function inviteMember(prisma: PrismaClient, ownerId: string, email: string, admin: boolean) {
  return prisma.$transaction(db => addMember(db, ownerId, email, admin));
}

const full = () => new EnterpriseError('子账号名额已满，请联系平台调整上限');

async function lockCompany(db: Db, ownerId: string, allowExpired = false) {
  // Admission, confirmation and limit changes serialize on the same company row.
  const [company] = await db.$queryRaw<{ id: string; seatLimit: number; expiresAt: Date | null }[]>`
    SELECT id, "seatLimit", "expiresAt" FROM "Enterprise" WHERE "ownerId" = ${ownerId} AND "revokedAt" IS NULL FOR UPDATE`;
  if (!company) throw new EnterpriseError('仅企业主可以管理子账号', 403);
  if (!allowExpired) requireActive(company);
  return company;
}

async function requireSeat(db: Db, company: { id: string; seatLimit: number }) {
  if (await db.enterpriseMember.count({ where: { enterpriseId: company.id } }) >= company.seatLimit) throw full();
}

export async function createMember(prisma: PrismaClient, ownerId: string, input: {
  username: string; password: string; displayName?: string | undefined;
}) {
  const company = await prisma.enterprise.findUnique({ where: { ownerId, revokedAt: null }, select: { id: true, seatLimit: true } });
  if (!company) throw new EnterpriseError('仅企业主可以管理子账号', 403);
  await requireSeat(prisma, company);
  // Never hold the company lock while deriving the password hash.
  const passwordHash = await hashEnterprisePassword(input.password);
  try {
    return await prisma.$transaction(async db => {
      const locked = await lockCompany(db, ownerId);
      await requireSeat(db, locked);
      await db.enterpriseMember.create({
        data: {
          enterprise: { connect: { id: locked.id } }, joinedAt: new Date(),
          user: { create: { displayName: input.displayName ?? input.username, entitlementFeatures: ['*'],
            wallet: { create: {} } } },
          login: { create: { username: input.username, passwordHash } },
        },
        select: { id: true },
      });
      return { ok: true };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new EnterpriseError('该企业账号名已被使用，请更换账号名');
    }
    throw error;
  }
}

async function addMember(db: Db, ownerId: string, email: string, admin: boolean) {
  const company = await lockCompany(db, ownerId);
  const user = await db.user.findFirst({ where: { email: email.trim().toLowerCase(), status: 'ACTIVE',
    emailVerifiedAt: { not: null } }, select: { id: true } });
  if (!user || user.id === ownerId) throw new EnterpriseError('请输入其他已注册并验证的邮箱', 400);
  const key = { enterpriseId: company.id, userId: user.id };
  const member = await db.enterpriseMember.findUnique({ where: { enterpriseId_userId: key } });
  if (!member) {
    await requireSeat(db, company);
    await db.enterpriseMember.create({ data: { ...key, ...(admin ? { joinedAt: new Date(), addedByAdmin: true } : {}) } });
  } else if (admin && !member.joinedAt) {
    if (await db.enterpriseMember.count({ where: { enterpriseId: company.id, joinedAt: { not: null } } }) >= company.seatLimit) throw full();
    await db.enterpriseMember.update({ where: { id: member.id }, data: { joinedAt: new Date(), addedByAdmin: true } });
  } else {
    throw new EnterpriseError(member.joinedAt ? '该账号已加入企业' : '已邀请该账号，请等待对方接受');
  }
  return { ok: true };
}

export async function answerInvitation(db: Db, userId: string, id: string, accept: boolean) {
  const where = { id, userId, joinedAt: null };
  if (accept) {
    const [company] = await db.$queryRaw<{ id: string; seatLimit: number; expiresAt: Date | null }[]>`
       SELECT e.id, e."seatLimit", e."expiresAt" FROM "Enterprise" e JOIN "EnterpriseMember" m ON e.id = m."enterpriseId"
       WHERE m.id = ${id} AND m."userId" = ${userId} AND m."joinedAt" IS NULL AND e."revokedAt" IS NULL FOR UPDATE OF e`;
    if (!company) throw new EnterpriseError('邀请不存在或已处理', 404);
    requireActive(company);
    if (await db.enterpriseMember.count({ where: { enterpriseId: company.id, joinedAt: { not: null } } }) >= company.seatLimit) throw full();
  }
  const result = accept ? await db.enterpriseMember.updateMany({ where, data: { joinedAt: new Date() } })
    : await db.enterpriseMember.deleteMany({ where });
  if (!result.count) throw new EnterpriseError('邀请不存在或已处理', 404);
  return { ok: true };
}

export async function switchBilling(db: Db, user: { sub: string; sessionId: string; licenseId?: string | undefined },
  billingMemberId: string | null) {
  const userId = user.sub;
  if (billingMemberId) {
    const [allowed] = await db.$queryRaw<{ id: string; expiresAt: Date | null }[]>`
      SELECT e.id, e."expiresAt" FROM "Enterprise" e JOIN "EnterpriseMember" m ON e.id = m."enterpriseId"
      JOIN "User" u ON u.id = e."ownerId"
      WHERE m.id = ${billingMemberId} AND m."userId" = ${userId} AND m."joinedAt" IS NOT NULL
      AND e."revokedAt" IS NULL AND u.status = 'ACTIVE' FOR SHARE OF e`;
    if (!allowed) throw new EnterpriseError('没有该企业的额度使用权限', 403);
    requireActive(allowed);
  }
  const result = user.licenseId
    ? await db.license.updateMany({ where: { id: user.licenseId, userId, status: 'ACTIVE' }, data: { billingMemberId } })
    : await db.authSession.updateMany({ where: { id: user.sessionId, userId, licenseId: null, revokedAt: null }, data: { billingMemberId } });
  if (result.count !== 1) throw new EnterpriseError('账号已变化，请重新登录', 401);
  return { ok: true };
}

export async function transferBudget(db: PrismaClient, ownerId: string, input: {
  memberId: string; direction: 'allocate' | 'reclaim'; amount: string; operationId: string;
}) {
  const { memberId, direction } = input;
  const amount = creditDecimal(input.amount);
  if (!amount.isFinite() || !amount.gt(0)) throw new EnterpriseError('请输入大于零的积分', 400);
  const signed = direction === 'allocate' ? amount : amount.negated();
  const operationKey = ownerId + '/' + input.operationId;
  return db.$transaction(async tx => {
    await lockCompany(tx, ownerId, direction === 'reclaim');
    await tx.$queryRaw`SELECT "userId" FROM "Wallet" WHERE "userId" = ${ownerId} FOR UPDATE`;
    const previous = await tx.enterpriseLedger.findUnique({ where: { operationKey } });
    if (previous) {
      if (previous.memberId !== memberId || !previous.amount.eq(signed)) throw new EnterpriseError('该操作已用于另一笔划拨');
      return { ok: true };
    }
    const member = await tx.enterpriseMember.findFirst({ where: { id: memberId, enterprise: { ownerId },
      joinedAt: { not: null } }, select: { login: { select: { username: true } }, user: { select: { email: true } } } });
    if (!member) throw new EnterpriseError('只能调整本企业已加入的成员额度', 403);
    const owner = await tx.wallet.updateMany({
      where: { userId: ownerId, ...(direction === 'allocate' ? { availableCredits: { gte: amount } } : {}) },
      data: { availableCredits: { decrement: signed } },
    });
    if (!owner.count) throw new EnterpriseError('企业主可用积分不足');
    const changed = await tx.enterpriseMember.updateMany({
      where: { id: memberId, ...(direction === 'reclaim' ? { availableCredits: { gte: amount } } : {}) },
      data: { availableCredits: { increment: signed } },
    });
    if (!changed.count) throw new EnterpriseError('只能收回成员尚未使用且未预留的积分');
    const wallet = await tx.wallet.findUniqueOrThrow({ where: { userId: ownerId } });
    const budget = await tx.enterpriseMember.findUniqueOrThrow({ where: { id: memberId } });
    await tx.walletLedger.create({ data: { userId: ownerId, amount: signed.negated(), type: 'ADJUSTMENT',
      balanceAfter: wallet.availableCredits, description: (direction === 'allocate' ? '分配企业额度给 ' : '收回企业额度自 ')
        + (member.login?.username ?? member.user.email ?? memberId) } });
    await tx.enterpriseLedger.create({ data: { memberId, amount: signed, type: 'ADJUSTMENT',
      balanceAfter: budget.availableCredits, operationKey } });
    return { ok: true };
  });
}

export async function readEnterpriseLedger(db: Db, userId: string, memberId: string, cursor?: string, mode: 'user' | 'admin' = 'user') {
  const member = await db.enterpriseMember.findFirst({ where: { id: memberId, joinedAt: { not: null },
    ...(mode === 'user' && { enterprise: { revokedAt: null } }),
    OR: [{ userId }, { enterprise: { ownerId: userId } }] }, select: { id: true } });
  if (!member) throw new EnterpriseError('无权查看此成员的积分明细', 403);
  if (cursor && !await db.enterpriseLedger.findFirst({ where: { memberId, id: cursor }, select: { id: true } })) {
    throw new EnterpriseError('分页位置无效', 400);
  }
  const rows = await db.enterpriseLedger.findMany({ where: { memberId },
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), take: 51, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, type: true, amount: true, balanceAfter: true, createdAt: true, requestId: mode === 'admin',
      request: { select: { capability: true, logicalModel: true } } },
  });
  return { items: rows.slice(0, 50).map(({ request, ...row }) => ({ ...row, model: request?.logicalModel,
    capability: request?.capability, amount: serializeCredit(row.amount), balanceAfter: serializeCredit(row.balanceAfter) })),
    nextCursor: rows.length > 50 ? rows[49]!.id : null };
}
