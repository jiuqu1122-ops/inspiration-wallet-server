import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { enterprisePassword, enterpriseUsername } from '../auth/enterprise-password.js';
import { answerInvitation, createMember, EnterpriseError, inviteMember, ownerPanel, provisionEnterprise,
  adminEnterprisePanel, readEnterpriseLedger, revokeEnterprise, switchBilling, transferBudget } from './service.js';

const id = z.string().min(1).max(128);
const email = z.string().trim().email().max(254);
const seatLimit = z.number().int().min(0).max(2_147_483_647);
const expiresAt = z.string().datetime({ offset: true }).transform(value => new Date(value))
  .refine(date => Number.isFinite(date.getTime())).nullable().optional();
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), username: enterpriseUsername, password: enterprisePassword,
    displayName: z.string().trim().min(2).max(32).regex(/^[^\p{Cc}]+$/u).optional() }).strict(),
  z.object({ action: z.literal('invite'), email }).strict(),
  z.object({ action: z.literal('withdraw'), memberId: id }).strict(),
  z.object({ action: z.literal('respond'), memberId: id, accept: z.boolean() }).strict(),
  z.object({ action: z.literal('select'), memberId: id.nullable() }).strict(),
  z.object({ action: z.literal('transfer'), memberId: id, direction: z.enum(['allocate', 'reclaim']),
    amount: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,6})?$/), operationId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('ledger'), memberId: id, cursor: id.optional() }).strict(),
]);
async function respond(reply: FastifyReply, run: () => Promise<unknown>) {
  reply.header('Cache-Control', 'private, no-store');
  try { return await run(); } catch (error) {
    if (error instanceof EnterpriseError) return reply.code(error.status).send({ error: 'enterprise_error', message: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_request', message: '请检查账号、密码、邮箱或积分格式' });
    throw error;
  }
}

export const enterpriseRoutes: FastifyPluginAsync = async app => {
  app.addHook('preHandler', app.authenticateAccessToken);
  app.get('/', (req, reply) => respond(reply, async () => {
    const company = await ownerPanel(app.prisma, req.user.sub);
    if (!company) throw new EnterpriseError('仅企业主可以管理子账号', 403);
    return company;
  }));
  app.post('/', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    (req, reply) => respond(reply, async () => {
      const data = action.parse(req.body);
      const userId = req.user.sub;
      switch (data.action) {
        case 'create': return createMember(app.prisma, userId, data);
        case 'invite': return inviteMember(app.prisma, userId, data.email, false);
        case 'respond': return app.prisma.$transaction(tx => answerInvitation(tx, userId, data.memberId, data.accept));
        case 'withdraw': {
          const result = await app.prisma.enterpriseMember.deleteMany({ where: {
            id: data.memberId, enterprise: { ownerId: userId, revokedAt: null }, joinedAt: null,
          } });
          if (!result.count) throw new EnterpriseError('邀请已失效或成员已加入');
          return { ok: true };
        }
        case 'select': return app.prisma.$transaction(tx => switchBilling(tx, req.user, data.memberId));
        case 'transfer': return transferBudget(app.prisma, userId, data);
        case 'ledger': return readEnterpriseLedger(app.prisma, userId, data.memberId, data.cursor);
      }
    }));
};

// Mounted under /admin, inheriting the platform administrator guard.
export const enterpriseAdminRoutes: FastifyPluginAsync = async app => {
  const path = '/users/:userId/enterprise';
  const params = z.object({ userId: id });
  app.get(path, (req, reply) => respond(reply, async () =>
    adminEnterprisePanel(app.prisma, params.parse(req.params).userId)));
  app.get(path + '/ledger', (req, reply) => respond(reply, async () => {
    const { memberId, cursor } = z.object({ memberId: id, cursor: id.optional() }).strict().parse(req.query);
    return readEnterpriseLedger(app.prisma, params.parse(req.params).userId, memberId, cursor, 'admin');
  }));
  app.post(path, (req, reply) => respond(reply, async () => {
    const ownerId = params.parse(req.params).userId;
    const body = z.discriminatedUnion('action', [
      z.object({ action: z.literal('open'), name: z.string().trim().min(1).max(64), seatLimit, expiresAt }).strict(),
      z.object({ action: z.literal('limit'), seatLimit, expiresAt }).strict(),
      z.object({ action: z.literal('add'), email }).strict(),
      z.object({ action: z.literal('revoke') }).strict(),
    ]).parse(req.body);
    if (body.action === 'open') return { company: await provisionEnterprise(app.prisma, ownerId, body.name, body.seatLimit, body.expiresAt) };
    if (body.action === 'revoke') return revokeEnterprise(app.prisma, ownerId);
    if (body.action === 'limit') {
      const result = await app.prisma.enterprise.updateMany({ where: { ownerId, revokedAt: null },
        data: { seatLimit: body.seatLimit, ...(body.expiresAt !== undefined && { expiresAt: body.expiresAt }) } });
      if (!result.count) throw new EnterpriseError('请先开通企业主', 404);
    } else await inviteMember(app.prisma, ownerId, body.email, true);
    return { company: await ownerPanel(app.prisma, ownerId) };
  }));
};
