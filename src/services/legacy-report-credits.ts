export interface CreditHistoryEntry {
  type: string;
  amount: number;
  balanceAfter: number;
}

export const getExpiringLegacyReportCredits = (history: CreditHistoryEntry[], balance: number) => {
  let previousBalance = 0;
  let subscriptionBalance = 0;

  // Historic debits did not identify their source. Allocate them to subscription
  // credits first, and treat unrecorded additions as non-expiring.
  for (const entry of history) {
    const balanceBefore = entry.balanceAfter - entry.amount;
    subscriptionBalance = Math.max(0, subscriptionBalance - Math.max(0, previousBalance - balanceBefore));
    if (entry.type === 'SUBSCRIPTION' || entry.amount < 0) {
      subscriptionBalance += entry.amount;
    }
    subscriptionBalance = Math.max(0, Math.min(subscriptionBalance, entry.balanceAfter));
    previousBalance = entry.balanceAfter;
  }

  return Math.max(0, subscriptionBalance - Math.max(0, previousBalance - balance));
};
