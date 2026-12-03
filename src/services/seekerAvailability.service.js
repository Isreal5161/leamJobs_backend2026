export const BASIC_AVAILABILITY_ALLOWANCE_DAYS = 10;
export const BASIC_AVAILABILITY_ALLOWANCE_MS = BASIC_AVAILABILITY_ALLOWANCE_DAYS * 24 * 60 * 60 * 1000;
export const PAID_AVAILABILITY_PLANS = ['PROFESSIONAL', 'PREMIUM'];

export const getAvailabilityIntroExpiry = (startedAt) => {
  if (!startedAt) return null;
  const timestamp = new Date(startedAt).getTime();
  return Number.isFinite(timestamp) ? new Date(timestamp + BASIC_AVAILABILITY_ALLOWANCE_MS) : null;
};

export const canUsePaidAvailability = (planKey) => PAID_AVAILABILITY_PLANS.includes(String(planKey ?? '').toUpperCase());

const getBasicAvailabilityExpiryWhere = (now, userId) => {
  const paidSubscription = {
    status: 'ACTIVE',
    startDate: { not: null, lte: now },
    endDate: { not: null, gt: now },
    plan: { is: { key: { in: PAID_AVAILABILITY_PLANS } } },
  };
  const paidTrial = {
    status: 'ACTIVE',
    startAt: { lte: now },
    endAt: { gt: now },
    grantedPlanKey: { in: PAID_AVAILABILITY_PLANS },
  };

  return {
    ...(userId ? { userId } : {}),
    availability: { in: ['AVAILABLE_NOW', 'AVAILABLE_SOON'] },
    user: {
      is: {
        subscriptions: { none: paidSubscription },
        subscriptionTrials: { none: paidTrial },
      },
    },
    availabilityIntroStartedAt: { not: null, lte: new Date(now.getTime() - BASIC_AVAILABILITY_ALLOWANCE_MS) },
  };
};

export const expireBasicAvailabilityForUser = async (userId, client, now = new Date()) => {
  if (!userId || !client?.seekerProfile?.updateMany) return 0;
  const result = await client.seekerProfile.updateMany({
    where: getBasicAvailabilityExpiryWhere(now, userId),
    data: { availability: 'NOT_AVAILABLE' },
  });
  return result.count;
};

export const expireBasicAvailabilityAllowances = async (client, now = new Date()) => {
  if (!client?.seekerProfile?.updateMany) return 0;
  const result = await client.seekerProfile.updateMany({
    where: getBasicAvailabilityExpiryWhere(now),
    data: { availability: 'NOT_AVAILABLE' },
  });
  return result.count;
};
