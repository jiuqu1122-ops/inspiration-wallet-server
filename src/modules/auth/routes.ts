import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LicenseVerificationError } from './license-verifier.js';
import {
  AuthFlowError,
  exchangeLicense,
  revokeRefreshToken,
  rotateRefreshToken,
} from './service.js';
import { requestEmailCode, syncEmailLicense, verifyEmailCode } from './email-auth.js';
import { loginEnterpriseAccount } from './enterprise-auth.js';
import { enterprisePassword, enterpriseUsername } from './enterprise-password.js';

const enterpriseLoginSchema = z.object({
  username: enterpriseUsername, password: enterprisePassword,
  machineId: z.string().regex(/^[a-fA-F0-9]{64}$/),
  appVersion: z.string().trim().min(1).max(64).optional(),
}).strict();

const exchangeBodySchema = z
  .object({
    license: z.string().min(1).max(350_000),
    machineId: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    appVersion: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const refreshBodySchema = z
  .object({
    refreshToken: z.string().min(1).max(16_384),
  })
  .strict();

const emailCodeRequestSchema = z
  .object({
    email: z.string().trim().email().max(254),
  })
  .strict();

const emailCodeVerifySchema = z
  .object({
    email: z.string().trim().email().max(254),
    challengeId: z.string().uuid(),
    code: z.string().regex(/^\d{6}$/),
    machineId: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
    displayName: z.string().trim().min(2).max(32).optional(),
    inviteCode: z.string().trim().min(6).max(32).optional(),
    legacyLicense: z.string().min(1).max(350_000).optional(),
    appVersion: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

function invalidRequest(reply: FastifyReply, message: string) {
  return reply.code(400).send({ error: 'invalid_request', message });
}

function sendKnownAuthError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof LicenseVerificationError) {
    const statusCode = error.code === 'malformed_license' ? 400 : error.code === 'expired' ? 403 : 401;
    request.log.info({ code: error.code }, 'License exchange rejected');
    return reply.code(statusCode).send({ error: error.code, message: error.message });
  }
  if (error instanceof AuthFlowError) {
    request.log.info({ code: error.code }, 'Authentication request rejected');
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  throw error;
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  const loginLimit = app.createRateLimit?.({
    max: 10, timeWindow: '15 minutes',
    keyGenerator: req => 'enterprise:' + enterpriseUsername.parse((req.body as { username: string }).username),
  });
  app.post('/enterprise/login', {
    bodyLimit: 4096, config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const parsed = enterpriseLoginSchema.safeParse(request.body);
    if (!parsed.success) return invalidRequest(reply, '请检查子账号和密码格式');
    const limit = await loginLimit?.(request);
    if (limit && !limit.isAllowed && limit.isExceeded) {
      return reply.header('Retry-After', limit.ttlInSeconds).code(429)
        .send({ error: 'rate_limit_exceeded', message: '登录过于频繁，请稍后重试' });
    }
    try {
      return await loginEnterpriseAccount(app, parsed.data);
    } catch (error) {
      return sendKnownAuthError(error, request, reply);
    }
  });

  app.post(
    '/email/send-code',
    {
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = emailCodeRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'A valid email address is required');
      }
      try {
        return await requestEmailCode(app, parsed.data.email);
      } catch (error) {
        return sendKnownAuthError(error, request, reply);
      }
    },
  );

  app.post(
    '/email/verify',
    {
      config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = emailCodeVerifySchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'Email verification data is invalid');
      }
      try {
        return await verifyEmailCode(app, parsed.data);
      } catch (error) {
        return sendKnownAuthError(error, request, reply);
      }
    },
  );

  app.post(
    '/email/sync',
    {
      config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = exchangeBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'A signed account credential is required');
      }
      try {
        return await syncEmailLicense(app, parsed.data);
      } catch (error) {
        return sendKnownAuthError(error, request, reply);
      }
    },
  );

  app.post(
    '/license/exchange',
    {
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = exchangeBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'A signed account credential is required');
      }
      try {
        return await exchangeLicense(app, parsed.data);
      } catch (error) {
        return sendKnownAuthError(error, request, reply);
      }
    },
  );

  app.post(
    '/refresh',
    {
      config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = refreshBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'A refreshToken is required');
      }
      try {
        return await rotateRefreshToken(app, parsed.data.refreshToken);
      } catch (error) {
        return sendKnownAuthError(error, request, reply);
      }
    },
  );

  app.post(
    '/logout',
    {
      config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
    },
    async (request, reply) => {
      const parsed = refreshBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return invalidRequest(reply, 'A refreshToken is required');
      }
      await revokeRefreshToken(app, parsed.data.refreshToken);
      return reply.code(204).send();
    },
  );
};
