export const subscriptionPlans = {
  individual: { name: 'Individual Agent', users: 1, monthlyReports: 10, amount: 3500 },
  professional: { name: 'Professional Agent', users: 3, monthlyReports: 25, amount: 7500 },
  'small-team': { name: 'Small Team', users: 5, monthlyReports: 50, amount: 14900 },
  branch: { name: 'Branch', users: 10, monthlyReports: 100, amount: 24900 },
} as const;

const legacyPlans = {
  individual: { seats: 1, monthlyReports: 10 },
  'small-team': { seats: 5, monthlyReports: 25 },
  branch: { seats: 10, monthlyReports: 50 },
} as const;

export type SubscriptionPlanId = keyof typeof subscriptionPlans;

export const isSubscriptionPlanId = (value: string): value is SubscriptionPlanId =>
  Object.prototype.hasOwnProperty.call(subscriptionPlans, value);

export const getLegacySubscriptionPlanId = (planId: string | null, seatLimit: number): SubscriptionPlanId | null => {
  if (planId && isSubscriptionPlanId(planId)) return planId;
  const legacyPlanId = Object.entries(legacyPlans).find(([, plan]) => plan.seats === seatLimit)?.[0];
  return legacyPlanId && isSubscriptionPlanId(legacyPlanId) ? legacyPlanId : null;
};

export const getSubscriptionMonthlyReportAllowance = (
  planId: string | null,
  seatLimit: number,
  fallback: number,
  cycleAllowance = false,
) => {
  if (cycleAllowance && planId && isSubscriptionPlanId(planId)) {
    return subscriptionPlans[planId].monthlyReports;
  }

  const legacyPlan = Object.entries(legacyPlans).find(([id]) => id === planId)
    ?? Object.entries(legacyPlans).find(([, plan]) => plan.seats === seatLimit);
  if (cycleAllowance && legacyPlan && isSubscriptionPlanId(legacyPlan[0])) {
    return subscriptionPlans[legacyPlan[0]].monthlyReports;
  }
  return legacyPlan?.[1].monthlyReports ?? fallback;
};
