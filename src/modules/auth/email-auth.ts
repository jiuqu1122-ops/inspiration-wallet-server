import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { env } from '../../config/env.js';
import { hashCloudLicenseId, hashLicenseMachineId, LicenseVerificationError, verifySignedLicenseForMigration } from './license-verifier.js';
import { canSignServerLicenses, signServerLicense } from './license-signer.js';
import { sendVerificationEmail } from './mailer.js';
import { AuthFlowError, createAccountSession, exchangeLicense } from './service.js';
import { bindReferralOnRegistration, validateReferralCode } from '../membership/service.js';

const maxCodeAttempts = 5;

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function codeHash(challengeId: string, email: string, code: string) {
  return createHmac('sha256', env.JWT_REFRESH_SECRET)
    .update('inspiration-email-code-v1\0')
    .update(challengeId)
    .update('\0')
    .update(email)
    .update('\0')
    .update(code)
    .digest('hex');
}

function hashMatches(expected: string, actual: string) {
  const expectedBytes = Buffer.from(expected, 'hex');
  const actualBytes = Buffer.from(actual, 'hex');
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}


function compatibilityLicenseExpiration() {
  const expiresAt = new Date();
  // Legacy desktop clients still require a signed expiration field. Keep this
  // compatibility shim far beyond any normal account lifetime; new clients use
  // the nullable account session and membership expiry instead.
  expiresAt.setUTCDate(expiresAt.getUTCDate() + 36500);
  expiresAt.setUTCHours(23, 59, 59, 999);
  return expiresAt;
}

function latestFutureExpiration(
  now: Date,
  ...values: Array<Date | null | undefined>
) {
  return values
    .filter((value): value is Date => value instanceof Date && value > now)
    .reduce<Date | null>((latest, value) => (
      latest && latest >= value ? latest : value
    ), null);
}

function validDisplayName(value: string | undefined) {
  const displayName = value?.trim() ?? '';
  const length = [...displayName].length;
  const containsControlCharacter = [...displayName].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
  return length >= 2 && length <= 32 && !containsControlCharacter
    ? displayName
    : null;
}

export async function requestEmailCode(app: FastifyInstance, rawEmail: string) {
  const email = normalizeEmail(rawEmail);
  const challengeId = randomUUID();
  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const expiresAt = new Date(Date.now() + env.EMAIL_CODE_TTL_MINUTES * 60_000);
  const user = await app.prisma.user.findUnique({ where: { email }, select: { id: true } });

  await app.prisma.emailVerificationChallenge.create({
    data: {
      id: challengeId,
      email,
      codeHash: codeHash(challengeId, email, code),
      expiresAt,
      ...(user ? { user: { connect: { id: user.id } } } : {}),
    },
  });

  try {
    await sendVerificationEmail(email, code);
  } catch {
    await app.prisma.emailVerificationChallenge.deleteMany({ where: { id: challengeId } });
    throw new AuthFlowError(
      'email_delivery_unavailable',
      'Verification email could not be sent',
      503,
    );
  }

  return {
    status: 'verification_required',
    challengeId,
    expiresIn: env.EMAIL_CODE_TTL_MINUTES * 60,
    resendAfter: 60,
  };
}

type VerifyEmailInput = {
  email: string;
  challengeId: string;
  code: string;
  machineId?: string | undefined;
  displayName?: string | undefined;
  legacyLicense?: string | undefined;
  inviteCode?: string | undefined;
};

function optionalMigrationLicense(license: string, machineId: string | undefined) {
  try {
    return verifySignedLicenseForMigration(license, machineId);
  } catch (error) {
    if (error instanceof LicenseVerificationError) return null;
    throw error;
  }
}

export async function verifyEmailCode(app: FastifyInstance, input: VerifyEmailInput) {
  if (!canSignServerLicenses()) {
    throw new AuthFlowError(
      'automatic_license_unavailable',
      'Automatic license signing is not configured',
      503,
    );
  }

  const email = normalizeEmail(input.email);
  if (input.inviteCode) {
    const referral = await validateReferralCode(app.prisma, input.inviteCode);
    if (!referral.valid) {
      throw new AuthFlowError('invalid_invite_code', 'Invite code is invalid', 400);
    }
  }
  const machineId = input.machineId?.trim().toLowerCase();
  const machineIdHash = machineId ? hashLicenseMachineId(machineId) : null;

  const verifyAndSignIn = () => app.prisma.$transaction(
    async (transaction) => {
      const challenge = await transaction.emailVerificationChallenge.findUnique({
        where: { id: input.challengeId },
      });
      const now = new Date();
      if (!challenge || challenge.email !== email || challenge.consumedAt
        || challenge.expiresAt <= now || challenge.attempts >= maxCodeAttempts) {
        return null;
      }

      const presentedHash = codeHash(challenge.id, email, input.code);
      if (!hashMatches(challenge.codeHash, presentedHash)) {
        await transaction.emailVerificationChallenge.update({
          where: { id: challenge.id },
          data: {
            attempts: { increment: 1 },
            ...(challenge.attempts + 1 === maxCodeAttempts ? { consumedAt: now } : {}),
          },
        });
        // Commit failed attempts so retrying a login cannot reset the attempt limit.
        return null;
      }

      // Concurrent submissions contend for this write. Only a committed login consumes the code.
      const consumed = await transaction.emailVerificationChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumed.count !== 1) {
        throw new AuthFlowError('email_code_reused', 'Verification code was already used', 400);
      }

      const emailUser = await transaction.user.findUnique({ where: { email } });
      // A signed legacy credential can migrate an unclaimed account. A device ID
      // is shared by everyone using that computer and cannot identify a wallet.
      const presented = !emailUser && input.legacyLicense
        ? optionalMigrationLicense(input.legacyLicense, machineId)
        : null;
      const legacyLicense = presented ? await transaction.license.findUnique({
        where: { codeHash: presented.codeHash }, include: { user: true },
      }) : null;
      const legacy = legacyLicense?.user.email || legacyLicense?.status === 'REVOKED' ? null : presented;
      let user = emailUser ?? (legacy ? legacyLicense?.user : null) ?? null;
      const isNewAccount = !user;

      if (user && user.status !== 'ACTIVE') {
        throw new AuthFlowError('account_disabled', 'The account is disabled', 403);
      }
      const requestedDisplayName = validDisplayName(input.displayName);
      const displayName = user?.displayName
        ?? legacy?.customer
        ?? requestedDisplayName;
      if (!displayName) {
        throw new AuthFlowError('display_name_required', 'A 2-32 character display name is required', 400);
      }

      // An expired desktop License is only a migration identity. It must not
      // turn an ordinary account into an expired account again on re-login.
      // Preserve a still-future legacy entitlement for compatibility, while
      // clearing stale expiration dates during this successful email login.
      const entitlementExpiresAt = latestFutureExpiration(
        now,
        user?.entitlementExpiresAt,
        legacy?.expiresAt,
        legacy ? legacyLicense?.expiresAt : null,
      );

      if (user) {
        user = await transaction.user.update({
          where: { id: user.id },
          data: {
            email,
            displayName,
            emailVerifiedAt: now,
            entitlementEdition: 'ENTERPRISE',
            entitlementFeatures: ['*'],
            entitlementExpiresAt,
          },
        });
      } else {
        user = await transaction.user.create({
          data: {
            email,
            displayName,
            emailVerifiedAt: now,
            entitlementEdition: 'ENTERPRISE',
            entitlementFeatures: ['*'],
            wallet: { create: {} },
          },
        });
      }
      await transaction.wallet.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
      });

      const referral = isNewAccount
        ? await bindReferralOnRegistration(transaction, {
            inviteeId: user.id,
            inviteCode: input.inviteCode,
          })
        : null;

      if (legacy && !legacyLicense) {
        await transaction.license.create({
          data: {
            codeHash: legacy.codeHash,
            customer: legacy.customer,
            machineIdHash: legacy.machineIdHash,
            userId: user.id,
            status: legacy.expiresAt < now ? 'EXPIRED' : 'ACTIVE',
            edition: 'ENTERPRISE',
            features: ['*'],
            expiresAt: legacy.expiresAt,
          },
        });
      }

      // Keep the machine-specific signed receipt expected by existing desktop
      // clients while giving every verified account its own receipt on this PC.
      const deviceLicenseId = machineIdHash ? `emaildev_${user.id}_${machineIdHash}` : `emailacct_${user.id}`;
      const deviceLicenseExpiresAt = entitlementExpiresAt ?? compatibilityLicenseExpiration();
      const deviceLicense = await transaction.license.upsert({
        where: { id: deviceLicenseId },
        create: {
          id: deviceLicenseId,
          codeHash: hashCloudLicenseId(deviceLicenseId),
          customer: displayName,
          machineIdHash,
          userId: user.id,
          status: deviceLicenseExpiresAt < now ? 'EXPIRED' : 'ACTIVE',
          edition: 'ENTERPRISE',
          features: ['*'],
          expiresAt: deviceLicenseExpiresAt,
          lastExchangedAt: now,
        },
        update: {
          customer: displayName,
          status: deviceLicenseExpiresAt < now ? 'EXPIRED' : 'ACTIVE',
          edition: 'ENTERPRISE',
          features: ['*'],
          expiresAt: deviceLicenseExpiresAt,
          lastExchangedAt: now,
        },
      });

      const authentication = canSignServerLicenses()
        ? await (async () => {
            const license = signServerLicense({
              licenseId: deviceLicense.id,
              customer: displayName,
              machineId,
              edition: 'enterprise',
              features: ['*'],
              expiresAt: deviceLicenseExpiresAt,
            });
            return { license, ...(await exchangeLicense(app, { license, machineId }, transaction)) };
          })()
        : await createAccountSession(app, user.id, transaction);
      return {
        ...authentication,
        registration: {
          isNewAccount,
          email,
          displayName: user.displayName,
          edition: 'enterprise',
          expiresAt: user.entitlementExpiresAt?.toISOString() ?? null,
          referral: referral?.reward ?? null,
        },
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await verifyAndSignIn();
      if (!result) {
        throw new AuthFlowError('invalid_email_code', 'Verification code is invalid or expired', 400);
      }
      return result;
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2034') {
        throw error;
      }
    }
  }
}

export async function syncEmailLicense(
  app: FastifyInstance,
  input: { license: string; machineId?: string | undefined },
) {
  if (!canSignServerLicenses()) {
    throw new AuthFlowError(
      'automatic_license_unavailable',
      'Automatic license signing is not configured',
      503,
    );
  }

  const verified = verifySignedLicenseForMigration(input.license, input.machineId);
  const storedLicense = await app.prisma.license.findUnique({
    where: { codeHash: verified.codeHash },
    include: { user: true },
  });
  if (
    !storedLicense
    || (verified.machineIdHash && storedLicense.machineIdHash !== verified.machineIdHash)
    || storedLicense.status === 'REVOKED'
  ) {
    throw new AuthFlowError('license_revoked', 'Cloud license was not found', 403);
  }
  if (storedLicense.user.status !== 'ACTIVE') {
    throw new AuthFlowError('account_disabled', 'Account is not active', 403);
  }
  const expiresAt = storedLicense.user.entitlementExpiresAt ?? storedLicense.expiresAt;
  if (!expiresAt || expiresAt < new Date()) {
    throw new AuthFlowError('license_expired', 'Account authorization has expired', 403);
  }

  await app.prisma.license.update({
    where: { id: storedLicense.id },
    data: {
      customer: storedLicense.user.displayName ?? storedLicense.customer,
      status: 'ACTIVE',
      edition: 'ENTERPRISE',
      features: ['*'],
      expiresAt,
      lastExchangedAt: new Date(),
    },
  });

  const license = signServerLicense({
    licenseId: storedLicense.id,
    customer: storedLicense.user.displayName ?? storedLicense.customer ?? storedLicense.user.email ?? 'Unmind User',
    machineId: input.machineId ?? verified.machineId,
    edition: 'enterprise',
    features: ['*'],
    expiresAt,
  });
  const authentication = await exchangeLicense(app, { license, machineId: input.machineId });
  return { license, ...authentication };
}

export const emailAuthInternals = {
  codeHash,
  latestFutureExpiration,
  normalizeEmail,
  validDisplayName,
};
