import assert from 'node:assert';
import { describe, it } from 'node:test';
import { getLegacySubscriptionPlanId, getSubscriptionMonthlyReportAllowance, subscriptionPlans } from '../config/subscription-plans.ts';
import { getPaidInvoicePeriod } from './subscription-invoice.ts';
import { getExpiringLegacyReportCredits } from './legacy-report-credits.ts';

describe('subscription report allowances', () => {
  it('recognises legacy plans by id or by the former seat limit', () => {
    assert.equal(getLegacySubscriptionPlanId('individual', 0), 'individual');
    assert.equal(getLegacySubscriptionPlanId(null, 5), 'small-team');
    assert.equal(getLegacySubscriptionPlanId(null, 10), 'branch');
    assert.equal(getLegacySubscriptionPlanId(null, 0), null);
  });
  it('sets the amount, reports and total users for each plan', () => {
    assert.deepEqual(Object.values(subscriptionPlans).map(({ amount, monthlyReports, users }) =>
      [amount, monthlyReports, users]), [
      [3500, 10, 1], [7500, 25, 3], [14900, 50, 5], [24900, 100, 10],
    ]);
  });

  it('preserves legacy allowances and recognises the cycle catalogue', () => {
    assert.equal(getSubscriptionMonthlyReportAllowance('small-team', 5, 5), 25);
    assert.equal(getSubscriptionMonthlyReportAllowance(null, 10, 5), 50);
    assert.equal(getSubscriptionMonthlyReportAllowance(null, 0, 5), 5);
    assert.equal(getSubscriptionMonthlyReportAllowance('small-team', 4, 5, true), 50);
    assert.equal(getSubscriptionMonthlyReportAllowance(null, 5, 5, true), 50);
    assert.equal(getSubscriptionMonthlyReportAllowance(null, 0, 5, true), 5);
  });

  const period = { start: 1_798_764_800, end: 1_801_443_200 };
  const expectedPeriod = { start: new Date(period.start * 1000), end: new Date(period.end * 1000) };

  it('reads the recurring line period from both Stripe invoice formats', () => {
    assert.deepEqual(getPaidInvoicePeriod({
      id: 'first_invoice', billing_reason: 'subscription_create',
      lines: { data: [{ type: 'subscription', period }] },
    }), expectedPeriod);
    assert.deepEqual(getPaidInvoicePeriod({
      id: 'renewal_invoice', billing_reason: 'subscription_cycle',
      lines: { data: [
        { type: 'subscription', proration: true, period: { start: period.start + 100, end: period.end } },
        { parent: { type: 'subscription_item_details' }, period },
      ] },
    }), expectedPeriod);
  });

  it('ignores plan-change invoices and rejects a renewal missing its recurring period', () => {
    assert.equal(getPaidInvoicePeriod({ id: 'change', billing_reason: 'subscription_update' }), null);
    assert.throws(() => getPaidInvoicePeriod({ id: 'missing_period', billing_reason: 'subscription_cycle' }),
      /no billing period/);
  });
});

describe('legacy credit expiry', () => {
  it('expires subscription credits left after downloads and preserves bonuses', () => {
    assert.equal(getExpiringLegacyReportCredits([
      { type: 'SUBSCRIPTION', amount: 25, balanceAfter: 25 },
      { type: 'BONUS', amount: 6, balanceAfter: 31 },
      { type: 'DOWNLOAD', amount: -19, balanceAfter: 12 },
    ], 12), 6);
  });

  it('does not restore bonuses spent before a subscription credit was granted', () => {
    assert.equal(getExpiringLegacyReportCredits([
      { type: 'BONUS', amount: 2, balanceAfter: 2 },
      { type: 'DOWNLOAD', amount: -1, balanceAfter: 1 },
      { type: 'SUBSCRIPTION', amount: 10, balanceAfter: 11 },
    ], 11), 10);
  });

  it('preserves unattributed credits and reconciles balance adjustments', () => {
    assert.equal(getExpiringLegacyReportCredits([], 15), 0);
    assert.equal(getExpiringLegacyReportCredits([
      { type: 'SUBSCRIPTION', amount: 10, balanceAfter: 25 },
    ], 22), 7);
    assert.equal(getExpiringLegacyReportCredits([
      { type: 'SUBSCRIPTION', amount: 10, balanceAfter: 25 },
      { type: 'BONUS', amount: 4, balanceAfter: 26 },
    ], 28), 7);
  });
});
