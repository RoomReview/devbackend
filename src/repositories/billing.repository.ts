import { randomUUID } from 'node:crypto';
import prisma from '@config/database';
import config from '@config/index';
import { getLegacySubscriptionPlanId, getSubscriptionMonthlyReportAllowance, subscriptionPlans } from '@/config/subscription-plans';
import { getExpiringLegacyReportCredits, type CreditHistoryEntry } from '@/services/legacy-report-credits';
import type { ScoreReportUpdateInput } from '@/generated/prisma/models';
import type { Prisma } from '@/generated/prisma/client';
import { findEligiblePromoCode, importConfiguredPromo } from '@/repositories/subscription-promo.repository';

export type BillingStatus = 'INCOMPLETE' | 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'UNPAID';

export interface BillingSubscriptionRow {
  billingSubscriptionId: string;
  userId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string;
  status: BillingStatus;
  planId: string | null;
  seatLimit: number;
  cycleAllowance: boolean;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  pausedAt: Date | null;
  cancelAt: Date | null;
  endedAt: Date | null;
}

type BillingDatabase = Pick<typeof prisma, '$queryRaw' | '$executeRaw'>;

export const lockSubscriptionOwner = (userId: string, db: Pick<BillingDatabase, '$queryRaw'>) =>
  db.$queryRaw`SELECT user_id FROM users WHERE user_id = ${userId}::uuid FOR NO KEY UPDATE`;

export const getSubscriptionSeatUsage = async (userId: string, db: Pick<BillingDatabase, '$queryRaw'> = prisma) => {
  const [usage] = await db.$queryRaw<Array<{ memberCount: number; invitationCount: number }>>`
    SELECT
      (SELECT COUNT(*)::int FROM user_agency AS member JOIN agencies USING (agency_id)
        WHERE agencies.owner_user_id = ${userId}::uuid AND member.user_id <> ${userId}::uuid) AS "memberCount",
      (SELECT COUNT(*)::int FROM agency_invitations AS invitation JOIN agencies USING (agency_id)
        WHERE agencies.owner_user_id = ${userId}::uuid AND accepted_at IS NULL AND expires_at > CURRENT_TIMESTAMP) AS "invitationCount"
  `;
  return usage;
};

export const getReportCreditAccountUserId = async (
  userId: string,
  queryable: Pick<typeof prisma, '$queryRaw'> = prisma,
) => {
  const rows = await queryable.$queryRaw<Array<{ accountUserId: string }>>`
    SELECT COALESCE(
      (
        SELECT agencies.owner_user_id
        FROM user_agency
        JOIN agencies ON agencies.agency_id = user_agency.agency_id
        WHERE user_agency.user_id = ${userId}::uuid
          AND agencies.owner_user_id IS NOT NULL
        ORDER BY user_agency.created_at ASC
        LIMIT 1
      ),
      ${userId}::uuid
    ) AS "accountUserId"
  `;
  return rows[0]?.accountUserId ?? userId;
};

export const findOwnedBillingSubscription = async (userId: string) => {
  const rows = await prisma.$queryRaw<BillingSubscriptionRow[]>`
    SELECT billing_subscription_id AS "billingSubscriptionId", user_id AS "userId",
      stripe_customer_id AS "stripeCustomerId", stripe_subscription_id AS "stripeSubscriptionId",
      status, plan_id AS "planId", seat_limit AS "seatLimit", cycle_allowance AS "cycleAllowance",
      current_period_end AS "currentPeriodEnd", cancel_at_period_end AS "cancelAtPeriodEnd",
      paused_at AS "pausedAt", cancel_at AS "cancelAt", ended_at AS "endedAt"
    FROM billing_subscriptions WHERE user_id = ${userId}::uuid LIMIT 1
  `;
  return rows[0] ?? null;
};

export const findBillingSubscriptionByStripeId = async (stripeSubscriptionId: string, db: BillingDatabase = prisma) => {
  const rows = await db.$queryRaw<BillingSubscriptionRow[]>`
    SELECT billing_subscription_id AS "billingSubscriptionId", user_id AS "userId",
      stripe_customer_id AS "stripeCustomerId", stripe_subscription_id AS "stripeSubscriptionId",
      status, plan_id AS "planId", seat_limit AS "seatLimit", cycle_allowance AS "cycleAllowance",
      current_period_end AS "currentPeriodEnd", cancel_at_period_end AS "cancelAtPeriodEnd",
      paused_at AS "pausedAt", cancel_at AS "cancelAt", ended_at AS "endedAt"
    FROM billing_subscriptions WHERE stripe_subscription_id = ${stripeSubscriptionId} LIMIT 1
  `;
  return rows[0] ?? null;
};

export const withSubscriptionLock = <T>(
  stripeSubscriptionId: string,
  run: (db: BillingDatabase) => Promise<T>,
) => prisma.$transaction(async (tx) => {
  await tx.$queryRaw`
    SELECT true AS locked
    FROM pg_advisory_xact_lock(hashtextextended(${`subscription-lifecycle:${stripeSubscriptionId}`}, 0))
  `;
  return run(tx);
}, { timeout: 25_000 });

interface SubscriptionLifecycle {
  collectionPaused: boolean;
  cancelAt: Date | null;
  endedAt: Date | null;
  cancellationActorId?: string | null;
  cancellationActorRole?: 'customer' | 'admin' | null;
  cancellationScheduledAt?: Date | null;
}

export const subscriptionBenefitsActive = (subscription: BillingSubscriptionRow) =>
  !subscription.pausedAt && (!subscription.cancelAt || subscription.cancelAt > new Date());

export const saveBillingSubscription = async (data: {
  userId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string;
  status: BillingStatus;
  planId: string | null;
  seatLimit: number;
  cycleAllowance: boolean;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  lifecycle?: SubscriptionLifecycle;
}) => {
  const id = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO billing_subscriptions
      (billing_subscription_id, user_id, stripe_customer_id, stripe_subscription_id, status, plan_id, seat_limit, cycle_allowance,
       current_period_end, cancel_at_period_end, paused_at, cancel_at, ended_at, cancellation_actor_id, cancellation_actor_role, cancellation_scheduled_at)
    VALUES (${id}::uuid, ${data.userId}::uuid, ${data.stripeCustomerId}, ${data.stripeSubscriptionId}, ${data.status}::"BillingSubscriptionStatus",
       ${data.planId}, ${data.seatLimit}, ${data.cycleAllowance}, ${data.currentPeriodEnd}, ${data.cancelAtPeriodEnd},
       CASE WHEN ${data.lifecycle?.collectionPaused ?? false} THEN timezone('UTC', CURRENT_TIMESTAMP) END,
       ${data.lifecycle?.cancelAt ?? null}, ${data.lifecycle?.endedAt ?? null},
       ${data.lifecycle?.cancellationActorId ?? null}::uuid, ${data.lifecycle?.cancellationActorRole ?? null},
       ${data.lifecycle?.cancellationScheduledAt ?? null})
    ON CONFLICT (user_id) DO UPDATE SET
      stripe_customer_id = EXCLUDED.stripe_customer_id,
      stripe_subscription_id = EXCLUDED.stripe_subscription_id,
      status = EXCLUDED.status,
      plan_id = CASE WHEN billing_subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
        AND billing_subscriptions.cycle_allowance AND NOT EXCLUDED.cycle_allowance
        THEN billing_subscriptions.plan_id ELSE EXCLUDED.plan_id END,
      seat_limit = CASE WHEN billing_subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
        AND billing_subscriptions.cycle_allowance AND NOT EXCLUDED.cycle_allowance
        THEN billing_subscriptions.seat_limit ELSE EXCLUDED.seat_limit END,
      cycle_allowance = EXCLUDED.cycle_allowance OR (
        billing_subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
        AND billing_subscriptions.cycle_allowance
      ),
      current_period_end = EXCLUDED.current_period_end,
      cancel_at_period_end = EXCLUDED.cancel_at_period_end,
      paused_at = CASE WHEN EXCLUDED.paused_at IS NOT NULL
        AND billing_subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
        THEN COALESCE(billing_subscriptions.paused_at, EXCLUDED.paused_at) ELSE EXCLUDED.paused_at END,
      cancel_at = EXCLUDED.cancel_at,
      ended_at = EXCLUDED.ended_at,
      cancellation_actor_id = EXCLUDED.cancellation_actor_id,
      cancellation_actor_role = EXCLUDED.cancellation_actor_role,
      cancellation_scheduled_at = EXCLUDED.cancellation_scheduled_at,
      updated_at = CURRENT_TIMESTAMP
  `;
  return findBillingSubscriptionByStripeId(data.stripeSubscriptionId);
};

export const updateBillingSubscription = async (stripeSubscriptionId: string, data: {
  status?: BillingStatus;
  planId?: string | null;
  seatLimit?: number;
  cycleAllowance?: boolean;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  lifecycle?: SubscriptionLifecycle;
}, db: BillingDatabase = prisma) => {
  await db.$executeRaw`
    UPDATE billing_subscriptions
    SET status = COALESCE(${data.status ?? null}::"BillingSubscriptionStatus", status),
      current_period_end = COALESCE(${data.currentPeriodEnd ?? null}, current_period_end),
      plan_id = CASE WHEN cycle_allowance AND ${data.cycleAllowance ?? null}::boolean IS FALSE THEN plan_id
        ELSE COALESCE(${data.planId ?? null}, plan_id) END,
      seat_limit = CASE WHEN cycle_allowance AND ${data.cycleAllowance ?? null}::boolean IS FALSE THEN seat_limit
        ELSE COALESCE(${data.seatLimit ?? null}, seat_limit) END,
      cancel_at_period_end = COALESCE(${data.cancelAtPeriodEnd ?? null}, cancel_at_period_end),
      paused_at = CASE ${data.lifecycle?.collectionPaused ?? null}::boolean
        WHEN true THEN COALESCE(paused_at, timezone('UTC', CURRENT_TIMESTAMP))
        WHEN false THEN NULL ELSE paused_at END,
      cancel_at = CASE WHEN ${!!data.lifecycle} THEN ${data.lifecycle?.cancelAt ?? null}::timestamp ELSE cancel_at END,
      cancellation_actor_id = CASE WHEN ${!!data.lifecycle} THEN ${data.lifecycle?.cancellationActorId ?? null}::uuid ELSE cancellation_actor_id END,
      cancellation_actor_role = CASE WHEN ${!!data.lifecycle} THEN ${data.lifecycle?.cancellationActorRole ?? null} ELSE cancellation_actor_role END,
      cancellation_scheduled_at = CASE WHEN ${!!data.lifecycle} THEN ${data.lifecycle?.cancellationScheduledAt ?? null}::timestamp ELSE cancellation_scheduled_at END,
      ended_at = CASE WHEN ${!!data.lifecycle} THEN ${data.lifecycle?.endedAt ?? null}::timestamp ELSE ended_at END,
      updated_at = CURRENT_TIMESTAMP
    WHERE stripe_subscription_id = ${stripeSubscriptionId}
  `;
};

export const consumeEarlyAccessDiscount = async (userId: string) => {
  await prisma.$executeRaw`
    UPDATE users
    SET early_access_discount_eligible = false, updated_at = CURRENT_TIMESTAMP
    WHERE user_id = ${userId}::uuid AND early_access_discount_eligible = true
  `;
};

const lockCreditAccountSubscription = async (
  tx: Pick<typeof prisma, '$queryRaw'>,
  userId: string,
  subscriptionId: string,
) => {
  await lockSubscriptionOwner(userId, tx);
  const subscriptions = await tx.$queryRaw<Array<{ cycleAllowance: boolean; planId: string | null; seatLimit: number }>>`
    SELECT cycle_allowance AS "cycleAllowance", plan_id AS "planId", seat_limit AS "seatLimit"
    FROM billing_subscriptions
    WHERE user_id = ${userId}::uuid AND stripe_subscription_id = ${subscriptionId}
    FOR UPDATE
  `;
  return subscriptions[0];
};

const wasInvoiceGrantedInLegacyBalance = async (
  tx: Pick<typeof prisma, '$queryRaw'>,
  invoiceId: string | null,
) => {
  const [row] = await tx.$queryRaw<Array<{ granted: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM billing_credit_grants WHERE stripe_invoice_id = ${invoiceId}
    ) AS granted
  `;
  return row?.granted ?? false;
};

export const grantSubscriptionCredits = async (data: {
  userId: string;
  subscriptionId: string;
  eventId: string;
  invoiceId: string | null;
  credits: number;
}) => {
  return prisma.$transaction(async (tx) => {
    const subscription = await lockCreditAccountSubscription(tx, data.userId, data.subscriptionId);
    if (!subscription || subscription.cycleAllowance || await wasInvoiceGrantedInLegacyBalance(tx, data.invoiceId)) {
      return false;
    }
    const inserted = await tx.$executeRaw`
      INSERT INTO billing_credit_grants (billing_credit_grant_id, user_id, stripe_event_id, stripe_invoice_id, credits)
      VALUES (${randomUUID()}::uuid, ${data.userId}::uuid, ${data.eventId}, ${data.invoiceId}, ${data.credits})
      ON CONFLICT (stripe_event_id) DO NOTHING
    `;
    if (inserted === 0) return false;

    const existing = await tx.$queryRaw<Array<{ userCreditsId: string; balance: number }>>`
      SELECT user_credits_id AS "userCreditsId", credits_balance AS balance
      FROM user_credits WHERE user_id = ${data.userId}::uuid FOR UPDATE
    `;
    const balanceBefore = existing[0]?.balance ?? 0;
    const userCreditsId = existing[0]?.userCreditsId ?? randomUUID();
    if (existing.length === 0) {
      await tx.$executeRaw`
        INSERT INTO user_credits (user_credits_id, user_id, credits_balance, subscription_plan, created_at, updated_at)
        VALUES (${userCreditsId}::uuid, ${data.userId}::uuid, ${data.credits}, 'STANDARD', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `;
    } else {
      await tx.$executeRaw`
        UPDATE user_credits SET credits_balance = credits_balance + ${data.credits}, updated_at = CURRENT_TIMESTAMP
        WHERE user_credits_id = ${userCreditsId}::uuid
      `;
    }
    await tx.$executeRaw`
      INSERT INTO credit_transactions
        (credit_transaction_id, user_credits_id, amount, type, description, balance_after, created_at, updated_at)
      VALUES (${randomUUID()}::uuid, ${userCreditsId}::uuid, ${data.credits}, 'SUBSCRIPTION', 'Monthly report subscription credits', ${balanceBefore + data.credits}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `;
    return true;
  });
};

const expireLegacySubscriptionBalance = async (
  tx: Pick<typeof prisma, '$queryRaw' | '$executeRaw'>,
  userId: string,
) => {
  const [credits] = await tx.$queryRaw<Array<{ id: string; balance: number }>>`
    SELECT user_credits_id AS id, credits_balance AS balance
    FROM user_credits WHERE user_id = ${userId}::uuid FOR UPDATE
  `;
  if (!credits || credits.balance <= 0) {
    return;
  }

  const history = await tx.$queryRaw<CreditHistoryEntry[]>`
    SELECT type::text AS type, amount, balance_after AS "balanceAfter"
    FROM credit_transactions WHERE user_credits_id = ${credits.id}::uuid
    ORDER BY created_at, credit_transaction_id
  `;
  const expired = getExpiringLegacyReportCredits(history, credits.balance);
  if (expired === 0) {
    return;
  }

  const remaining = credits.balance - expired;
  await tx.$executeRaw`
    UPDATE user_credits SET credits_balance = ${remaining}, updated_at = CURRENT_TIMESTAMP
    WHERE user_credits_id = ${credits.id}::uuid
  `;
  await tx.$executeRaw`
    INSERT INTO credit_transactions
      (credit_transaction_id, user_credits_id, amount, type, description, balance_after, created_at, updated_at)
    VALUES (${randomUUID()}::uuid, ${credits.id}::uuid, ${-expired}, 'SUBSCRIPTION',
      'Expired unused subscription reports at first paid renewal under cycle allowances',
      ${remaining}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
};

type SubscriptionPeriodGrant = {
  userId: string;
  subscriptionId: string;
  invoiceId: string;
  start: Date;
  end: Date;
  allowance: number;
  isRenewal: boolean;
  replacesAllowance?: boolean;
};

const grantSubscriptionPeriodInTransaction = async (data: SubscriptionPeriodGrant, tx: BillingDatabase) => {
  const subscription = await lockCreditAccountSubscription(tx, data.userId, data.subscriptionId);
  if (!subscription || (!subscription.cycleAllowance && !data.isRenewal && !data.replacesAllowance)
    || await wasInvoiceGrantedInLegacyBalance(tx, data.invoiceId)) {
    return false;
  }

  const inserted = await tx.$executeRaw`
    INSERT INTO subscription_report_periods
      (subscription_report_period_id, user_id, stripe_subscription_id, stripe_invoice_id,
       period_start, period_end, allowance, remaining)
    VALUES (${randomUUID()}::uuid, ${data.userId}::uuid, ${data.subscriptionId}, ${data.invoiceId},
      ${data.start}, ${data.end}, ${data.allowance}, ${data.allowance})
    ON CONFLICT DO NOTHING
  `;
  if (inserted === 0) {
    return false;
  }

  if (data.replacesAllowance) {
    await tx.$executeRaw`
      UPDATE subscription_report_periods SET remaining = 0, updated_at = CURRENT_TIMESTAMP
      WHERE user_id = ${data.userId}::uuid AND stripe_subscription_id = ${data.subscriptionId}
        AND period_start < ${data.start} AND period_end > ${data.start} AND remaining > 0
    `;
  }

  if (data.replacesAllowance || !subscription.cycleAllowance) {
    await expireLegacySubscriptionBalance(tx, data.userId);
  }

  if (!subscription.cycleAllowance) {
    const planId = getLegacySubscriptionPlanId(subscription.planId, subscription.seatLimit);
    const seatLimit = planId ? subscriptionPlans[planId].users - 1 : subscription.seatLimit;
    await tx.$executeRaw`
      UPDATE billing_subscriptions
      SET cycle_allowance = true, plan_id = COALESCE(${planId}, plan_id), seat_limit = ${seatLimit},
        updated_at = CURRENT_TIMESTAMP
      WHERE stripe_subscription_id = ${data.subscriptionId}
    `;
  }
  return true;
};

export const grantSubscriptionPeriod = (data: SubscriptionPeriodGrant, db?: BillingDatabase) =>
  db ? grantSubscriptionPeriodInTransaction(data, db)
    : prisma.$transaction((tx) => grantSubscriptionPeriodInTransaction(data, tx));

export const grantAdminReportCredits = async (data: {
  userId: string;
  credits: number;
  adminEmail: string;
}) => {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ userId: string }>>`
      SELECT user_id AS "userId"
      FROM users
      WHERE user_id = ${data.userId}::uuid
      FOR UPDATE
    `;
    const existing = await tx.$queryRaw<Array<{
      userCreditsId: string;
      balance: number;
    }>>`
      SELECT user_credits_id AS "userCreditsId", credits_balance AS balance
      FROM user_credits
      WHERE user_id = ${data.userId}::uuid
      LIMIT 1
      FOR UPDATE
    `;
    const userCreditsId = existing[0]?.userCreditsId ?? randomUUID();
    const balanceAfter = (existing[0]?.balance ?? 0) + data.credits;

    if (existing.length > 0) {
      await tx.$executeRaw`
        UPDATE user_credits
        SET credits_balance = ${balanceAfter}, updated_at = CURRENT_TIMESTAMP
        WHERE user_credits_id = ${userCreditsId}::uuid
      `;
    } else {
      await tx.$executeRaw`
        INSERT INTO user_credits
          (user_credits_id, user_id, credits_balance, subscription_plan, created_at, updated_at)
        VALUES (${userCreditsId}::uuid, ${data.userId}::uuid, ${balanceAfter}, 'FREE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      `;
    }

    await tx.$executeRaw`
      INSERT INTO credit_transactions
        (credit_transaction_id, user_credits_id, amount, type, description, balance_after, created_at, updated_at)
      VALUES (
        ${randomUUID()}::uuid,
        ${userCreditsId}::uuid,
        ${data.credits},
        'BONUS',
        ${`Admin grant by ${data.adminEmail}`},
        ${balanceAfter},
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
    `;

    return { balance: balanceAfter };
  });
};

export const hasReportCreditConsumption = async (scoreReportId: string) => {
  const rows = await prisma.$queryRaw<Array<{ consumed: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM report_credit_consumptions
      WHERE score_report_id = ${scoreReportId}
    ) AS consumed
  `;
  return rows[0]?.consumed ?? false;
};

export const completeGeneratedReport = async (
  userId: string,
  scoreReportId: string,
  reportUpdate: ScoreReportUpdateInput,
  transaction?: Prisma.TransactionClient,
) => {
  const complete = async (tx: Prisma.TransactionClient) => {
    const reportOwners = await tx.$queryRaw<Array<{ userId: string; purchaseRequired: boolean }>>`
      SELECT user_id AS "userId", COALESCE("reportData"->'purchaseRequired' = 'true'::jsonb, false) AS "purchaseRequired"
      FROM score_reports
      WHERE score_report_id = ${scoreReportId}
      LIMIT 1 FOR UPDATE
    `;
    if (reportOwners[0]?.userId !== userId) {
      return false;
    }

    const paidOrders = await tx.$queryRaw<Array<{ orderId: string }>>`
      SELECT order_id AS "orderId" FROM report_orders
      WHERE score_report_id = ${scoreReportId}
        AND user_id = ${userId}::uuid AND status = 'PAID'
      LIMIT 1
    `;
    if (reportOwners[0].purchaseRequired && paidOrders.length === 0) {
      return false;
    }
    const existingConsumption = await tx.$queryRaw<Array<{ consumptionId: string }>>`
      SELECT report_credit_consumption_id AS "consumptionId"
      FROM report_credit_consumptions
      WHERE score_report_id = ${scoreReportId}
      LIMIT 1
    `;

    if (paidOrders.length === 0 && existingConsumption.length === 0) {
      const accountUserId = await getReportCreditAccountUserId(userId, tx);
      await tx.$queryRaw`SELECT user_id FROM users WHERE user_id = ${accountUserId}::uuid FOR NO KEY UPDATE`;
      const periods = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE subscription_report_periods AS period
        SET remaining = remaining - 1, updated_at = CURRENT_TIMESTAMP
        WHERE period.subscription_report_period_id = (
          SELECT candidate.subscription_report_period_id
          FROM subscription_report_periods AS candidate
          JOIN billing_subscriptions AS subscription
            ON subscription.stripe_subscription_id = candidate.stripe_subscription_id
          WHERE candidate.user_id = ${accountUserId}::uuid
            AND subscription.status IN ('ACTIVE', 'PAST_DUE')
            AND subscription.paused_at IS NULL
            AND (subscription.cancel_at IS NULL OR subscription.cancel_at > timezone('UTC', CURRENT_TIMESTAMP))
            AND candidate.period_start <= timezone('UTC', CURRENT_TIMESTAMP)
            AND candidate.period_end > timezone('UTC', CURRENT_TIMESTAMP)
          ORDER BY candidate.period_start DESC LIMIT 1
        ) AND period.remaining > 0
        RETURNING period.subscription_report_period_id AS id
      `;
      const period = periods[0];
      if (period) {
        await tx.$executeRaw`
          INSERT INTO report_credit_consumptions
            (report_credit_consumption_id, user_id, score_report_id, subscription_report_period_id)
          VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${scoreReportId}, ${period.id}::uuid)
        `;
      } else {
        const credits = await tx.$queryRaw<Array<{ userCreditsId: string; balance: number }>>`
          SELECT user_credits_id AS "userCreditsId", credits_balance AS balance
          FROM user_credits
          WHERE user_id = ${accountUserId}::uuid
          LIMIT 1
          FOR UPDATE
        `;
        if (!credits[0] || credits[0].balance < 1) {
          return false;
        }

        const inserted = await tx.$executeRaw`
          INSERT INTO report_credit_consumptions
            (report_credit_consumption_id, user_id, score_report_id)
          VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${scoreReportId})
          ON CONFLICT (score_report_id) DO NOTHING
        `;
        if (inserted > 0) {
          const balanceAfter = credits[0].balance - 1;
          await tx.$executeRaw`
            UPDATE user_credits SET credits_balance = ${balanceAfter}, updated_at = CURRENT_TIMESTAMP
            WHERE user_credits_id = ${credits[0].userCreditsId}::uuid
          `;
          await tx.$executeRaw`
            INSERT INTO credit_transactions
              (credit_transaction_id, user_credits_id, amount, type, description, balance_after, created_at, updated_at)
            VALUES (
              ${randomUUID()}::uuid, ${credits[0].userCreditsId}::uuid, -1,
              'DOWNLOAD', 'Generated report credit used', ${balanceAfter},
              CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
            )
          `;
        }
      }
    }

    await tx.scoreReport.update({
      where: { scoreReportId },
      data: reportUpdate,
    });
    return true;
  };
  return transaction ? complete(transaction) : prisma.$transaction(complete);
};

export const getBillingStatus = async (userId: string) => {
  const [accountUserId, owned] = await Promise.all([getReportCreditAccountUserId(userId), findOwnedBillingSubscription(userId)]);
  const canManageSubscription = owned?.status === 'ACTIVE' || owned?.status === 'PAST_DUE'
    || (!!owned?.pausedAt && owned.status !== 'CANCELED');
  const subscription = canManageSubscription || accountUserId === userId
    ? owned : await findOwnedBillingSubscription(accountUserId) ?? owned;
  const mayUsePromo = (!owned || owned.status === 'INCOMPLETE')
    && (!subscription || subscription.status === 'INCOMPLETE');
  if (mayUsePromo) await importConfiguredPromo();
  const eligiblePromo = mayUsePromo ? await findEligiblePromoCode(userId) : null;
  const users = await prisma.$queryRaw<Array<{
    trialStartedAt: Date | null;
    trialEndsAt: Date | null;
    creditsBalance: number | null;
    cycleReportsRemaining: number | null;
    cycleEndsAt: Date | null;
    canManageTeam: boolean;
  }>>`
    SELECT requester.trial_started_at AS "trialStartedAt",
      requester.trial_ends_at AS "trialEndsAt",
      user_credits.credits_balance AS "creditsBalance",
      cycle.remaining AS "cycleReportsRemaining", cycle.period_end AS "cycleEndsAt",
      (requester.role IN ('AGENCY', 'AGENT') AND EXISTS (
        SELECT 1 FROM agencies WHERE owner_user_id = requester.user_id
      )) AS "canManageTeam"
    FROM users AS requester
    LEFT JOIN user_credits ON user_credits.user_id = ${accountUserId}::uuid
    LEFT JOIN LATERAL (
      SELECT period.remaining, period.period_end FROM subscription_report_periods AS period
      JOIN billing_subscriptions AS subscription
        ON subscription.stripe_subscription_id = period.stripe_subscription_id
      WHERE period.user_id = ${accountUserId}::uuid
        AND subscription.status IN ('ACTIVE', 'PAST_DUE')
        AND subscription.paused_at IS NULL
        AND (subscription.cancel_at IS NULL OR subscription.cancel_at > timezone('UTC', CURRENT_TIMESTAMP))
        AND period.period_start <= timezone('UTC', CURRENT_TIMESTAMP)
        AND period.period_end > timezone('UTC', CURRENT_TIMESTAMP)
      ORDER BY period.period_start DESC LIMIT 1
    ) AS cycle ON true
    WHERE requester.user_id = ${userId}::uuid LIMIT 1
  `;
  const { canManageTeam, ...trial } = users[0] ?? {
    trialStartedAt: null,
    trialEndsAt: null,
    creditsBalance: 0,
    cycleReportsRemaining: null,
    cycleEndsAt: null,
    canManageTeam: false,
  };
  const trialActive = Boolean(trial.trialEndsAt && trial.trialEndsAt > new Date());
  const monthlyReportAllowance = subscription?.status === 'ACTIVE' && subscriptionBenefitsActive(subscription)
    ? getSubscriptionMonthlyReportAllowance(
      subscription.planId,
      subscription.seatLimit,
      config.stripeSubscriptionCredits,
      subscription.cycleAllowance,
    )
    : 0;
  return {
    trial,
    trialActive,
    canManageTeam,
    canManageSubscription,
    creditsBalance: (trial.creditsBalance ?? 0) + (trial.cycleReportsRemaining ?? 0),
    cycleReportsRemaining: trial.cycleReportsRemaining,
    cycleEndsAt: trial.cycleEndsAt,
    monthlyReportAllowance,
    earlyAccessDiscountEligible: !!eligiblePromo,
    subscription: subscription ? {
      ...subscription,
      seatLimit: subscription.seatLimit ?? 0,
    } : null,
  };
};
