import type { Prisma } from '@prisma/client';
import { enterpriseSelect, summarizeEnterprise } from '../enterprise/service.js';
import { selectedMember } from '../enterprise/billing.js';
import { serializeWalletBalance } from '../wallets/serialization.js';
import { ensureReferralProfile, getMembershipForUser, getReferralBindingEligibility } from '../membership/service.js';

export async function getAccountSnapshot(
  prisma: Prisma.TransactionClient,
  userId: string,
  licenseId?: string,
) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      ...enterpriseSelect,
      id: true,
      email: true,
      displayName: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      wallet: {
        select: {
          availableCredits: true,
          reservedCredits: true,
          lifetimeGranted: true,
          lifetimeConsumed: true,
        },
      },
      licenses: {
        where: licenseId ? { id: licenseId } : { id: '__no_legacy_license__' },
        take: 1,
        select: {
          id: true,
          status: true,
          edition: true,
          billingMemberId: true,
          features: true,
          expiresAt: true,
        },
      },
    },
  });

  const license = user?.licenses[0];
  if (!user) {
    return null;
  }

  const effectiveLicenseStatus = license
    ? license.expiresAt !== null && license.expiresAt < new Date() ? 'EXPIRED' : license.status
    : null;

  const [membership, referral, relation, eligibility] = await Promise.all([
    getMembershipForUser(prisma, user.id),
    ensureReferralProfile(prisma, user.id),
    prisma.referralRelation.findUnique({ where: { inviteeId: user.id }, select: { id: true } }),
    getReferralBindingEligibility(prisma, user.id),
  ]);
  return {
    enterprise: summarizeEnterprise(user, license ? license.billingMemberId : selectedMember(user.id)),
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
    license: license ? {
      id: license.id,
      status: effectiveLicenseStatus,
      edition: license.edition,
      features: license.features,
      expiresAt: license.expiresAt,
    } : null,
    membership,
    referral: {
      inviteCode: referral.inviteCode,
      bound: Boolean(relation),
      canBind: !relation && eligibility.allowed,
      bindBlockedReason: relation ? 'already_bound' : eligibility.reason,
    },
    wallet: user.wallet ? serializeWalletBalance(user.wallet) : null,
  };
}
