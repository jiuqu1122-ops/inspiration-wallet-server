import type { FastifyInstance } from 'fastify';
import { matchesEnterprisePassword } from './enterprise-password.js';
import { canSignServerLicenses, compatibilityLicenseExpiration, signServerLicense } from './license-signer.js';
import { hashCloudLicenseId, hashLicenseMachineId } from './license-verifier.js';
import { AuthFlowError, exchangeLicense } from './service.js';

const invalidCredentials = () => new AuthFlowError('invalid_enterprise_credentials', '子账号或密码错误', 401);

export async function loginEnterpriseAccount(app: FastifyInstance, input: {
  username: string; password: string; machineId: string;
}) {
  const login = await app.prisma.enterpriseLogin.findUnique({
    where: { username: input.username }, select: { memberId: true, passwordHash: true },
  });
  if (!await matchesEnterprisePassword(input.password, login?.passwordHash) || !login) throw invalidCredentials();
  if (!canSignServerLicenses()) {
    throw new AuthFlowError('automatic_license_unavailable', 'Automatic license signing is not configured', 503);
  }
  const machineId = input.machineId.toLowerCase();
  const machineIdHash = hashLicenseMachineId(machineId);
  return app.prisma.$transaction(async tx => {
    // Serialize issuing a new device license with revocation of the company.
    const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM "Enterprise" e JOIN "EnterpriseMember" m ON e.id = m."enterpriseId"
      WHERE m.id = ${login.memberId} AND e."revokedAt" IS NULL FOR SHARE OF e`;
    if (!active) throw invalidCredentials();
    const member = await tx.enterpriseMember.findFirst({
      where: {
        id: login.memberId, joinedAt: { not: null }, enterprise: { owner: { status: 'ACTIVE' } },
        login: { username: input.username, passwordHash: login.passwordHash },
      },
      select: { user: { select: { id: true, displayName: true, status: true, entitlementExpiresAt: true } } },
    });
    if (!member) throw invalidCredentials();
    const { user } = member;
    if (user.status !== 'ACTIVE') throw new AuthFlowError('account_disabled', '当前账户已被停用', 403);
    const expiresAt = user.entitlementExpiresAt ?? compatibilityLicenseExpiration();
    if (expiresAt <= new Date()) throw new AuthFlowError('license_expired', '账号授权已过期', 403);
    const customer = user.displayName || input.username;
    const licenseId = `entdev_${user.id}_${machineIdHash}`;
    // The first sign-in on a device uses the company budget. Never overwrite
    // a later choice of personal billing, nor reactivate revoked credentials.
    await tx.license.upsert({
      where: { id: licenseId },
      create: {
        id: licenseId, codeHash: hashCloudLicenseId(licenseId), customer, machineIdHash,
        userId: user.id, billingMemberId: login.memberId, edition: 'ENTERPRISE', features: ['*'], expiresAt,
      },
      update: { customer },
    });
    const license = signServerLicense({
      licenseId, machineId, customer, edition: 'enterprise', features: ['*'], expiresAt,
    });
    return { license, ...await exchangeLicense(app, { license, machineId }, tx) };
  });
}
