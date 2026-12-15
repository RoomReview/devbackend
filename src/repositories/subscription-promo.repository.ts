import { v7 as uuid } from 'uuid';
import prisma from '@config/database';
import config from '@config/index';
import type { CreateSubscriptionPromo, UpdateSubscriptionPromo } from '@/dto/subscription-promo.dto';
import { EntityNotFoundError, ValidationError } from '@/utils/custom-error';

type PromoDatabase = Pick<typeof prisma, '$queryRaw' | '$executeRaw'>;

interface PromoCode {
  promoCodeId: string;
  code: string;
  percentOff: number;
  eligibleEmails: string[];
  active: boolean;
  imported: boolean;
}

interface CheckoutAttempt {
  checkoutAttemptId: string;
  planId: string;
  promoCodeId: string | null;
  stripeSessionId: string | null;
  expiresAt: Date;
}

export const normalizePromoCode = (code: string) => code.trim().toUpperCase();
const normalizeEmails = (emails: Iterable<string>) => [...new Set(Array.from(emails, (email) => email.trim().toLowerCase()))];

let configuredPromo: Promise<unknown> | undefined;
export const importConfiguredPromo = async () => {
  if (!config.stripeFirstMonthPromoCode || !config.stripeFirstMonthPromoEmails.size) return;
  configuredPromo ??= prisma.$executeRaw`
    INSERT INTO subscription_promo_codes (promo_code_id, code, percent_off, eligible_emails, imported)
    VALUES (${uuid()}::uuid, ${normalizePromoCode(config.stripeFirstMonthPromoCode)}, 50,
      ${normalizeEmails(config.stripeFirstMonthPromoEmails)}::text[], true)
    ON CONFLICT (code) DO NOTHING
  `.catch((error: unknown) => {
    configuredPromo = undefined;
    throw error;
  });
  await configuredPromo;
};

export const listPromoCodes = async () => {
  await importConfiguredPromo();
  return prisma.$queryRaw<Array<PromoCode & { redemptionCount: number }>>`
    SELECT promo.promo_code_id AS "promoCodeId", promo.code, promo.percent_off AS "percentOff",
      promo.eligible_emails AS "eligibleEmails", promo.active, promo.imported,
      (SELECT COUNT(*)::int FROM subscription_promo_redemptions AS redemption
        WHERE redemption.promo_code_id = promo.promo_code_id) AS "redemptionCount"
    FROM subscription_promo_codes AS promo
    ORDER BY promo.active DESC, promo.code ASC
  `;
};

export const createPromoCode = async (data: CreateSubscriptionPromo) => {
  await importConfiguredPromo();
  const promoCodeId = uuid();
  const created = await prisma.$executeRaw`
    INSERT INTO subscription_promo_codes (promo_code_id, code, percent_off, eligible_emails)
    VALUES (${promoCodeId}::uuid, ${normalizePromoCode(data.code)}, ${data.percentOff},
      ${normalizeEmails(data.eligibleEmails)}::text[])
    ON CONFLICT (code) DO NOTHING
  `;
  if (!created) throw new ValidationError({ message: 'A promo code with that name already exists.', code: 'VALIDATION_ERROR' });
  return { promoCodeId };
};

export const updatePromoCode = async (promoCodeId: string, data: UpdateSubscriptionPromo) => {
  const emails = data.eligibleEmails === undefined ? null : normalizeEmails(data.eligibleEmails);
  const updated = await prisma.$executeRaw`
    UPDATE subscription_promo_codes
    SET eligible_emails = COALESCE(${emails}::text[], eligible_emails),
      active = COALESCE(${data.active ?? null}::boolean, active),
      updated_at = CURRENT_TIMESTAMP
    WHERE promo_code_id = ${promoCodeId}::uuid
  `;
  if (!updated) throw new EntityNotFoundError({ message: 'Promo code not found.', code: 'ENTITY_NOT_FOUND' });
  return { promoCodeId };
};

export const findEligiblePromoCode = async (userId: string, enteredCode?: string, db: PromoDatabase = prisma) => {
  const normalizedCode = enteredCode === undefined ? null : normalizePromoCode(enteredCode);
  const rows = await db.$queryRaw<PromoCode[]>`
    SELECT promo.promo_code_id AS "promoCodeId", promo.code, promo.percent_off AS "percentOff",
      promo.eligible_emails AS "eligibleEmails", promo.active, promo.imported
    FROM subscription_promo_codes AS promo
    JOIN users AS requester ON requester.user_id = ${userId}::uuid
    WHERE promo.active AND lower(requester.email) = ANY(promo.eligible_emails)
      AND (${normalizedCode}::text IS NULL OR promo.code = ${normalizedCode})
      AND NOT EXISTS (SELECT 1 FROM subscription_promo_redemptions WHERE user_id = requester.user_id)
    ORDER BY promo.code LIMIT 1 FOR SHARE OF promo
  `;
  return rows[0] ?? null;
};

export const recordPromoRedemption = async (userId: string, stripeSubscriptionId: string, promoCodeId: string) => {
  await prisma.$executeRaw`
    INSERT INTO subscription_promo_redemptions (promo_redemption_id, user_id, promo_code_id, stripe_subscription_id)
    SELECT ${uuid()}::uuid, ${userId}::uuid, promo_code_id, ${stripeSubscriptionId}
    FROM subscription_promo_codes WHERE promo_code_id::text = ${promoCodeId}
    ON CONFLICT DO NOTHING
  `;
};

export const recordImportedPromoRedemption = async (userId: string, stripeSubscriptionId: string) => {
  await importConfiguredPromo();
  await prisma.$executeRaw`
    INSERT INTO subscription_promo_redemptions (promo_redemption_id, user_id, promo_code_id, stripe_subscription_id)
    SELECT ${uuid()}::uuid, ${userId}::uuid, promo_code_id, ${stripeSubscriptionId}
    FROM subscription_promo_codes
    WHERE imported
    ORDER BY (code = ${normalizePromoCode(config.stripeFirstMonthPromoCode)}) DESC, created_at
    LIMIT 1
    ON CONFLICT DO NOTHING
  `;
};

export const reserveSubscriptionCheckout = async (userId: string, planId: string, promoCodeId: string | null) => {
  const expiresAt = new Date((Math.floor(Date.now() / 1000) + 7_200) * 1000);
  await prisma.$executeRaw`
    INSERT INTO subscription_checkout_attempts (checkout_attempt_id, user_id, plan_id, promo_code_id, expires_at)
    VALUES (${uuid()}::uuid, ${userId}::uuid, ${planId}, ${promoCodeId}::uuid, ${expiresAt})
    ON CONFLICT (user_id) DO NOTHING
  `;
};

export const withCheckoutAttempt = <T>(userId: string, run: (attempt: CheckoutAttempt | undefined, db: PromoDatabase) => Promise<T>) =>
  prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<CheckoutAttempt[]>`
      SELECT checkout_attempt_id AS "checkoutAttemptId", plan_id AS "planId", promo_code_id AS "promoCodeId",
        stripe_session_id AS "stripeSessionId", expires_at AS "expiresAt"
      FROM subscription_checkout_attempts WHERE user_id = ${userId}::uuid FOR UPDATE
    `;
    return run(rows[0], tx);
  }, { timeout: 50_000 });

export const deleteCheckoutAttempt = (checkoutAttemptId: string, db: PromoDatabase) =>
  db.$executeRaw`DELETE FROM subscription_checkout_attempts WHERE checkout_attempt_id = ${checkoutAttemptId}::uuid`;

export const setCheckoutAttemptSession = (checkoutAttemptId: string, stripeSessionId: string, db: PromoDatabase) =>
  db.$executeRaw`
    UPDATE subscription_checkout_attempts SET stripe_session_id = ${stripeSessionId}, updated_at = CURRENT_TIMESTAMP
    WHERE checkout_attempt_id = ${checkoutAttemptId}::uuid
  `;
