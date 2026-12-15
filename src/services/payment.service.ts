import { createHmac, timingSafeEqual } from 'node:crypto';
import config from '@config/index';
import { findReportOrderForReport, findReportOrderBySession, createReportOrder, findOrCreateLocationReportOrder, setStripeSession, markOrderPaid, markOrderFailed, markOrderCancelled, listReportOrders, claimWebhookEvent, completeWebhookEvent, failWebhookEvent } from '@/repositories/report-order.repository';
import { findScoreReportOwner } from '@/repositories/score-report.repository';
import {
  findOwnedBillingSubscription,
  findBillingSubscriptionByStripeId,
  getBillingStatus,
  hasReportCreditConsumption,
  grantSubscriptionCredits,
  grantSubscriptionPeriod,
  consumeEarlyAccessDiscount,
  saveBillingSubscription,
  updateBillingSubscription,
  withSubscriptionLock,
  subscriptionBenefitsActive,
  type BillingSubscriptionRow,
} from '@/repositories/billing.repository';
import type { SubscriptionChange } from '@/dto/subscription.dto';
import {
  deleteCheckoutAttempt, findEligiblePromoCode, recordImportedPromoRedemption, recordPromoRedemption,
  reserveSubscriptionCheckout, setCheckoutAttemptSession, withCheckoutAttempt,
} from '@/repositories/subscription-promo.repository';
import { enqueueScoreReportGeneration, getScoreReportById } from '@/services/score-report.service';
import { getPaidInvoicePeriod, type StripeInvoice } from '@/services/subscription-invoice';
import { EntityNotFoundError, InternalServerError, UnauthorizedError, ValidationError } from '@/utils/custom-error';
import logger, { LogContext } from '@/utils/logger';
import { findUserById } from '@/repositories/users.repository';
import { sendSubscriptionInvoiceEmail } from '@/utils/email';
import {
  isSubscriptionPlanId,
  subscriptionPlans,
  getSubscriptionMonthlyReportAllowance,
} from '@/config/subscription-plans';

const logContext: LogContext = { service: 'payment.service', function: 'handleWebhook' };
const locationReportPrice = { amount: 450, currency: 'gbp' };

type StripeCheckoutSession = {
  id: string;
  url: string | null;
  mode?: string;
  customer?: string | null;
  subscription?: string | null;
  payment_intent?: string | null;
  payment_status?: string;
  amount_total?: number | null;
  currency?: string | null;
  status?: string;
  metadata?: Record<string, string>;
};

type StripePaymentIntent = { id: string };

type StripeCoupon = { id: string; valid: boolean };

type StripeSubscription = {
  id: string;
  status: string;
  customer?: string | null;
  metadata?: Record<string, string>;
  current_period_end?: number;
  items?: { data: Array<{ current_period_end?: number }> };
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  ended_at?: number | null;
  pause_collection?: { behavior: string; resumes_at?: number | null } | null;
};

const toDate = (value?: number | null) => value ? new Date(value * 1000) : null;
const subscriptionPeriodEnd = (subscription: StripeSubscription) =>
  toDate(subscription.current_period_end ?? subscription.items?.data[0]?.current_period_end);
const mapSubscriptionStatus = (status: string) => {
  if (status === 'active') return 'ACTIVE' as const;
  if (status === 'past_due') return 'PAST_DUE' as const;
  if (status === 'canceled') return 'CANCELED' as const;
  if (status === 'unpaid') return 'UNPAID' as const;
  return 'INCOMPLETE' as const;
};

const subscriptionState = (subscription: StripeSubscription) => {
  const currentPeriodEnd = subscriptionPeriodEnd(subscription);
  const cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
  const ended = subscription.status === 'canceled';
  return {
    status: mapSubscriptionStatus(subscription.status),
    currentPeriodEnd,
    cancelAtPeriodEnd,
    lifecycle: {
      collectionPaused: !ended && !!subscription.pause_collection,
      cancelAt: ended ? null : toDate(subscription.cancel_at) ?? (cancelAtPeriodEnd ? currentPeriodEnd : null),
      endedAt: toDate(subscription.ended_at),
    },
  };
};

const reconcileSubscription = (subscriptionId: string, fetchUnknown = false) => withSubscriptionLock(subscriptionId, async (db) => {
  const existing = await findBillingSubscriptionByStripeId(subscriptionId, db);
  if (!existing && !fetchUnknown) return null;
  const subscription = await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(subscriptionId)}`);
  if (existing) {
    const plan = subscriptionPlanMetadata(subscription.metadata);
    await updateBillingSubscription(subscriptionId, {
      ...subscriptionState(subscription),
      ...(plan.planId ? plan : {}),
    }, db);
  }
  return subscription;
});

const stripeRequest = async <T = StripeCheckoutSession>(
  path: string,
  body: URLSearchParams,
  idempotencyKey?: string,
): Promise<T> => {
  if (!config.stripeSecretKey) {
    throw new InternalServerError({ message: 'Stripe is not configured', code: 'INTERNAL_SERVER_ERROR' });
  }
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${config.stripeSecretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body,
  });
  const data = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) {
    throw new InternalServerError({ message: data.error?.message ?? 'Stripe request failed', code: 'INTERNAL_SERVER_ERROR' });
  }
  return data;
};

function stripeGet<T>(path: string): Promise<T>;
function stripeGet<T>(path: string, allowNotFound: true): Promise<T | null>;
async function stripeGet<T>(path: string, allowNotFound = false): Promise<T | null> {
  if (!config.stripeSecretKey) {
    throw new InternalServerError({ message: 'Stripe is not configured', code: 'INTERNAL_SERVER_ERROR' });
  }
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${config.stripeSecretKey}` },
  });
  const data = await response.json() as T & { error?: { message?: string } };
  if (allowNotFound && response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new InternalServerError({ message: data.error?.message ?? 'Stripe request failed', code: 'INTERNAL_SERVER_ERROR' });
  }
  return data;
}

const getOrCreateSubscriptionCoupon = async (
  userId: string,
  promo: NonNullable<Awaited<ReturnType<typeof findEligiblePromoCode>>>,
): Promise<StripeCoupon> => {
  const couponId = promo.imported
    ? `roomreview_early_access_${userId.replaceAll('-', '')}`
    : `roomreview_${promo.promoCodeId.replaceAll('-', '')}_${userId.replaceAll('-', '')}`;
  const existingCoupon = await stripeGet<StripeCoupon>(`coupons/${encodeURIComponent(couponId)}`, true);
  if (existingCoupon) {
    if (!existingCoupon.valid) {
      throw new ValidationError({ message: 'Your early access discount has already been used', code: 'VALIDATION_ERROR' });
    }
    return existingCoupon;
  }

  const form = new URLSearchParams({
    id: couponId,
    name: `RoomReview - ${promo.percentOff}% off first payment`,
    percent_off: String(promo.percentOff),
    duration: 'once',
    max_redemptions: '1',
    'metadata[userId]': userId,
  });
  try {
    return await stripeRequest<StripeCoupon>('coupons', form);
  } catch (error) {
    const couponAfterRace = await stripeGet<StripeCoupon>(`coupons/${encodeURIComponent(couponId)}`, true);
    if (couponAfterRace?.valid) {
      return couponAfterRace;
    }
    throw error;
  }
}

export const createCheckout = async (scoreReportId: string, userId: string) => {
  const owner = await findScoreReportOwner(scoreReportId);
  if (!owner) throw new EntityNotFoundError({ message: 'Score report not found', code: 'ENTITY_NOT_FOUND' });
  if (owner !== userId) throw new UnauthorizedError({ message: 'You do not own this report' });

  const existing = await findReportOrderForReport(scoreReportId, userId);
  if (existing?.status === 'PAID') return { order: existing, checkoutUrl: null };

  const report = await getScoreReportById(scoreReportId);
  const reportData = report.reportData as Record<string, unknown> | null;
  const isBorough = reportData?.reportType === 'borough';
  const oneOff = reportData?.purchaseRequired === true;
  if (isBorough && !oneOff) {
    throw new ValidationError({ message: 'This borough report is already covered by your report allowance', code: 'VALIDATION_ERROR' });
  }
  const purchaseType = isBorough ? 'borough-report' : 'postcode-report';
  const amount = oneOff ? locationReportPrice.amount : config.stripeReportAmount;
  const currency = oneOff ? locationReportPrice.currency : config.stripeCurrency;
  let expiredOrderId: string | null = null;
  if (oneOff && existing?.status === 'PENDING' && existing.stripeSessionId) {
    const session = await stripeGet<StripeCheckoutSession>(`checkout/sessions/${encodeURIComponent(existing.stripeSessionId)}`);
    if (session.status !== 'expired') {
      return { order: existing, checkoutUrl: session.status === 'open' ? session.url : null };
    }
    expiredOrderId = existing.orderId;
  }
  const order = oneOff
    ? await findOrCreateLocationReportOrder(userId, scoreReportId, amount, currency, expiredOrderId)
    : existing ?? await createReportOrder(userId, scoreReportId, amount, currency);
  if (!order) throw new InternalServerError({ message: 'Unable to create report order', code: 'INTERNAL_SERVER_ERROR' });
  if (order.status === 'PAID') return { order, checkoutUrl: null };
  if (oneOff && order.stripeSessionId) {
    const session = await stripeGet<StripeCheckoutSession>(`checkout/sessions/${encodeURIComponent(order.stripeSessionId)}`);
    return { order, checkoutUrl: session.status === 'open' ? session.url : null };
  }

  const form = new URLSearchParams({
    mode: 'payment',
    success_url: config.stripeSuccessUrl,
    cancel_url: config.stripeCancelUrl,
    customer_creation: 'always',
    'line_items[0][quantity]': '1',
    'metadata[orderId]': order.orderId,
    'metadata[reportId]': scoreReportId,
    'metadata[userId]': userId,
  });
  if (!oneOff && config.stripeReportPriceId) {
    form.set('line_items[0][price]', config.stripeReportPriceId);
  } else {
    form.set('line_items[0][price_data][currency]', currency);
    form.set('line_items[0][price_data][unit_amount]', String(amount));
    form.set('line_items[0][price_data][product_data][name]', oneOff ? `RoomReview ${isBorough ? 'borough' : 'postcode'} report` : 'RoomReview property report');
  }

  if (oneOff) {
    form.set('metadata[purchaseType]', purchaseType);
    form.set('adaptive_pricing[enabled]', 'false');
    form.set('payment_method_types[0]', 'card');
  }
  const session = await stripeRequest('checkout/sessions', form, oneOff ? `${purchaseType}-${order.orderId}` : undefined);
  await setStripeSession(order.orderId, session.id);
  return { order: { ...order, stripeSessionId: session.id }, checkoutUrl: session.url };
};

const subscriptionPlanMetadata = (metadata?: Record<string, string>) => {
  const planId = metadata?.planId;
  const seats = Number(metadata?.seats);
  const cycleAllowance = metadata?.reportAllowance === 'cycle';
  if (!planId || !isSubscriptionPlanId(planId)) {
    return { planId: null, seatLimit: 0, cycleAllowance: false };
  }
  const expectedSeats = cycleAllowance ? subscriptionPlans[planId].users - 1 : subscriptionPlans[planId].users;
  if (seats !== expectedSeats) {
    return { planId: null, seatLimit: 0, cycleAllowance: false };
  }
  return { planId, seatLimit: seats, cycleAllowance };
};

const subscriptionMonthlyReports = (metadata?: Record<string, string>) => {
  const legacyCredits = Number(metadata?.credits);
  const fallback = Number.isInteger(legacyCredits) && legacyCredits > 0
    ? legacyCredits
    : config.stripeSubscriptionCredits;
  return getSubscriptionMonthlyReportAllowance(metadata?.planId ?? null, 0, fallback);
};

const settleSubscriptionPromo = async (userId: string, subscriptionId: string, metadata?: Record<string, string>) => {
  if (metadata?.promoCodeId) {
    await recordPromoRedemption(userId, subscriptionId, metadata.promoCodeId);
  } else if (metadata?.earlyAccessDiscount === 'true') {
    await recordImportedPromoRedemption(userId, subscriptionId);
    await consumeEarlyAccessDiscount(userId);
  }
};

export const ensureSubscriptionSeatLimit = async (userId: string) => {
  const subscription = await findOwnedBillingSubscription(userId);
  if (subscription?.status !== 'ACTIVE' || !subscriptionBenefitsActive(subscription) || subscription.cycleAllowance || subscription.seatLimit > 0) {
    return subscription;
  }
  const stripeSubscription = await stripeGet<StripeSubscription>(
    `subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`,
  );
  const seatDetails = subscriptionPlanMetadata(stripeSubscription.metadata);
  if (seatDetails.seatLimit === 0) {
    return subscription;
  }
  await updateBillingSubscription(subscription.stripeSubscriptionId, {
    ...seatDetails,
  });
  return findBillingSubscriptionByStripeId(subscription.stripeSubscriptionId);
};

const requirePromoCode = async (...args: Parameters<typeof findEligiblePromoCode>) => {
  const promo = await findEligiblePromoCode(...args);
  if (!promo) {
    throw new ValidationError({ message: 'This promotion code is invalid or unavailable for your account', code: 'VALIDATION_ERROR' });
  }
  return promo;
};

export const validateSubscriptionPromoCode = async (userId: string, promoCode: string) => {
  const billing = await getBillingStatus(userId);
  if (!billing.earlyAccessDiscountEligible) {
    throw new ValidationError({ message: 'This promotion code is invalid or unavailable for your account', code: 'VALIDATION_ERROR' });
  }
  const promo = await requirePromoCode(userId, promoCode);
  return { valid: true as const, percentOff: promo.percentOff };
};

export const createSubscriptionCheckout = async (userId: string, planId?: string, promoCode?: string) => {
  const resolvedPlanId = planId ?? 'individual';
  if (!isSubscriptionPlanId(resolvedPlanId)) {
    throw new ValidationError({ message: 'Choose a valid subscription plan', code: 'VALIDATION_ERROR' });
  }
  const selectedPlan = subscriptionPlans[resolvedPlanId];

  const billing = await getBillingStatus(userId);
  if (billing.subscription?.status === 'ACTIVE' || billing.subscription?.status === 'PAST_DUE' || billing.subscription?.pausedAt) {
    return { checkoutUrl: null, subscription: billing.subscription };
  }
  const enteredCode = promoCode?.trim();
  if (enteredCode && !billing.earlyAccessDiscountEligible) {
    throw new ValidationError({ message: 'This promotion code is invalid or unavailable for your account', code: 'VALIDATION_ERROR' });
  }
  const promo = enteredCode ? await requirePromoCode(userId, enteredCode) : null;
  const promoCodeId = promo?.promoCodeId ?? null;
  if (!config.stripeSecretKey) {
    throw new InternalServerError({ message: 'Stripe is not configured', code: 'INTERNAL_SERVER_ERROR' });
  }
  const baseForm = new URLSearchParams({
    mode: 'subscription',
    success_url: config.stripeSuccessUrl,
    cancel_url: config.stripeCancelUrl,
    'line_items[0][quantity]': '1',
    'subscription_data[metadata][userId]': userId,
    'subscription_data[metadata][credits]': String(selectedPlan.monthlyReports),
    'subscription_data[metadata][planId]': resolvedPlanId,
    'subscription_data[metadata][seats]': String(selectedPlan.users - 1),
    'subscription_data[metadata][reportAllowance]': 'cycle',
    'metadata[userId]': userId,
    'metadata[planId]': resolvedPlanId,
    'line_items[0][price_data][currency]': 'gbp',
    'line_items[0][price_data][unit_amount]': String(selectedPlan.amount),
    'line_items[0][price_data][recurring][interval]': 'month',
    'line_items[0][price_data][product_data][name]': `RoomReview - ${selectedPlan.name}`,
  });
  for (let attemptIndex = 0; attemptIndex < 3; attemptIndex++) {
    await reserveSubscriptionCheckout(userId, resolvedPlanId, promoCodeId);
    const result = await withCheckoutAttempt(userId, async (attempt, db) => {
      if (!attempt) return null;
      const samePurchase = attempt.planId === resolvedPlanId && attempt.promoCodeId === promoCodeId;
      if (enteredCode) await requirePromoCode(userId, enteredCode, db);
      if (attempt.stripeSessionId) {
        const sessionPath = `checkout/sessions/${encodeURIComponent(attempt.stripeSessionId)}`;
        const session = await stripeGet<StripeCheckoutSession>(sessionPath);
        if (session.status === 'open' && samePurchase) return { checkoutUrl: session.url };
        if (session.status === 'open') {
          await stripeRequest(`${sessionPath}/expire`, new URLSearchParams());
        } else if (session.status !== 'expired') {
          const previous = billing.subscription;
          if (!previous || session.subscription !== previous.stripeSubscriptionId
            || (previous.status !== 'CANCELED' && previous.status !== 'UNPAID')) {
            return { checkoutUrl: null };
          }
        }
        await deleteCheckoutAttempt(attempt.checkoutAttemptId, db);
        return null;
      }
      if (attempt.expiresAt <= new Date()) {
        await deleteCheckoutAttempt(attempt.checkoutAttemptId, db);
        return null;
      }
      if (!samePurchase) {
        throw new ValidationError({ message: 'Checkout is being prepared. Retry with the original plan and code.', code: 'VALIDATION_ERROR' });
      }
      const form = new URLSearchParams(baseForm);
      form.set('expires_at', String(Math.floor(attempt.expiresAt.getTime() / 1000)));
      if (promo) {
        const coupon = await getOrCreateSubscriptionCoupon(userId, promo);
        form.set('payment_method_collection', 'always');
        form.set('subscription_data[metadata][promoCodeId]', promo.promoCodeId);
        form.set('metadata[promoCodeId]', promo.promoCodeId);
        form.set('discounts[0][coupon]', coupon.id);
      }
      const session = await stripeRequest('checkout/sessions', form, `subscription-checkout-${attempt.checkoutAttemptId}`);
      await setCheckoutAttemptSession(attempt.checkoutAttemptId, session.id, db);
      return { checkoutUrl: session.url };
    });
    if (result) return { ...result, subscription: null };
  }
  throw new InternalServerError({ message: 'Checkout could not be opened. Please try again.', code: 'INTERNAL_SERVER_ERROR' });
};

const verifyWebhook = (payload: Buffer, signature: string) => {
  if (!config.stripeWebhookSecret) throw new UnauthorizedError({ message: 'Stripe webhook is not configured' });
  const parts = Object.fromEntries(signature.split(',').map((part) => part.split('=')));
  const timestamp = parts.t;
  const received = parts.v1;
  if (!timestamp || !received || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    throw new UnauthorizedError({ message: 'Invalid Stripe webhook signature' });
  }
  const expected = createHmac('sha256', config.stripeWebhookSecret).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  if (received.length !== expected.length || !timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
    throw new UnauthorizedError({ message: 'Invalid Stripe webhook signature' });
  }
  return JSON.parse(payload.toString('utf8')) as { id: string; type: string; data: { object: StripeCheckoutSession } };
};

export const handleWebhook = async (payload: Buffer, signature: string) => {
  const event = verifyWebhook(payload, signature);
  const isNewEvent = await claimWebhookEvent(event.id, event.type);
  if (!isNewEvent) {
    logger.info(logContext, 'Duplicate Stripe webhook ignored', { eventId: event.id, eventType: event.type });
    return { handled: true, duplicate: true };
  }

  try {
    const result = await processWebhookEvent(event);
    await completeWebhookEvent(event.id);
    return result;
  } catch (error) {
    await failWebhookEvent(event.id).catch(() => null);
    throw error;
  }
};

const processWebhookEvent = async (event: { id: string; type: string; data: { object: StripeCheckoutSession } }) => {
  logger.info(logContext, 'Stripe webhook received', { eventId: event.id, eventType: event.type });

  if (event.type === 'checkout.session.async_payment_failed') {
    const session = event.data.object;
    await markOrderFailed(session.id, session.payment_intent ?? null);
    logger.warn(logContext, 'Stripe checkout payment failed', { eventId: event.id, sessionId: session.id });
    return { handled: true };
  }
  if (event.type === 'payment_intent.payment_failed') {
    const paymentIntent = event.data.object as unknown as StripePaymentIntent;
    await markOrderFailed(null, paymentIntent.id);
    logger.warn(logContext, 'Stripe payment intent failed', { eventId: event.id, paymentIntentId: paymentIntent.id });
    return { handled: true };
  }
  if (event.type === 'checkout.session.expired') {
    await markOrderCancelled(event.data.object.id);
    logger.info(logContext, 'Stripe checkout session expired', { eventId: event.id, sessionId: event.data.object.id });
    return { handled: true };
  }
  if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted'
    || event.type === 'customer.subscription.paused' || event.type === 'customer.subscription.resumed') {
    const subscription = event.data.object as unknown as StripeSubscription;
    if (event.type === 'customer.subscription.deleted') {
      await withSubscriptionLock(subscription.id, (db) => updateBillingSubscription(subscription.id, subscriptionState(subscription), db));
    } else {
      await reconcileSubscription(subscription.id);
    }
    logger.info(logContext, 'Stripe subscription status updated', { eventId: event.id, subscriptionId: subscription.id, status: subscription.status });
    return { handled: true };
  }
  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object as unknown as StripeInvoice;
    const subscriptionId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
    if (subscriptionId) await reconcileSubscription(subscriptionId);
    logger.warn(logContext, 'Stripe invoice payment failed', { eventId: event.id, invoiceId: invoice.id, subscriptionId });
    return { handled: Boolean(subscriptionId) };
  }
  if (event.type === 'invoice.paid') {
    const invoice = event.data.object as unknown as StripeInvoice;
    const subscriptionId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
    if (!subscriptionId) return { handled: false };
    const isRenewal = invoice.billing_reason === 'subscription_cycle';
    const isFirstInvoice = invoice.billing_reason === 'subscription_create';
    let subscription = await findBillingSubscriptionByStripeId(subscriptionId);
    const stripeSubscription = !subscription?.planId || subscription.cycleAllowance || isRenewal || isFirstInvoice
      ? await reconcileSubscription(subscriptionId, true)
      : null;
    if (!subscription) {
      if (!stripeSubscription) {
        throw new InternalServerError({ message: 'Unable to retrieve subscription details for paid invoice', code: 'INTERNAL_SERVER_ERROR' });
      }
      const userId = stripeSubscription.metadata?.userId;
      if (!userId) return { handled: false };
      subscription = await saveBillingSubscription({
        userId,
        stripeCustomerId: stripeSubscription.customer ?? null,
        stripeSubscriptionId: stripeSubscription.id,
        ...subscriptionState(stripeSubscription),
        ...subscriptionPlanMetadata(stripeSubscription.metadata),
      });
    } else if (stripeSubscription) {
      subscription = await findBillingSubscriptionByStripeId(subscriptionId);
    }
    if (isFirstInvoice) await settleSubscriptionPromo(subscription.userId, subscriptionId, stripeSubscription?.metadata);
    let granted = false;
    if (subscription.cycleAllowance || isRenewal) {
      const period = getPaidInvoicePeriod(invoice);
      if (period) {
        granted = await grantSubscriptionPeriod({
          userId: subscription.userId,
          subscriptionId,
          invoiceId: invoice.id,
          ...period,
          allowance: getSubscriptionMonthlyReportAllowance(
            subscription.planId,
            subscription.seatLimit,
            stripeSubscription
              ? subscriptionMonthlyReports(stripeSubscription.metadata)
              : config.stripeSubscriptionCredits,
            true,
          ),
          isRenewal,
        });
      }
    } else {
      granted = await grantSubscriptionCredits({
        userId: subscription.userId,
        subscriptionId,
        eventId: event.id,
        invoiceId: invoice.id,
        credits: stripeSubscription
          ? subscriptionMonthlyReports(stripeSubscription.metadata)
          : getSubscriptionMonthlyReportAllowance(
            subscription.planId,
            subscription.seatLimit,
            config.stripeSubscriptionCredits,
          ),
      });
    }
    const user = await findUserById(subscription.userId, {
      email: true,
      firstName: true,
      lastName: true,
    });
    if (!user?.email || invoice.amount_paid === undefined || !invoice.currency) {
      throw new InternalServerError({
        message: 'Unable to send subscription invoice: customer or invoice details are missing',
        code: 'INTERNAL_SERVER_ERROR',
      });
    }
    await sendSubscriptionInvoiceEmail(
      user.email,
      [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email,
      {
        number: invoice.number ?? null,
        amountPaid: invoice.amount_paid,
        currency: invoice.currency,
        hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
        invoicePdf: invoice.invoice_pdf ?? null,
      },
    );
    logger.info(logContext, 'Stripe invoice processed', { eventId: event.id, invoiceId: invoice.id, subscriptionId, creditsGranted: granted });
    return { handled: true };
  }
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') return { handled: false };
  const session = event.data.object;
  if (session.mode === 'subscription' && session.subscription && session.metadata?.userId) {
    if (session.payment_status === 'paid') {
      await settleSubscriptionPromo(session.metadata.userId, session.subscription, session.metadata);
    }
    if (await findBillingSubscriptionByStripeId(session.subscription)) {
      return { handled: true };
    }
    const stripeSubscription = await stripeGet<StripeSubscription>(`subscriptions/${session.subscription}`);
    await saveBillingSubscription({
      userId: session.metadata.userId,
      stripeCustomerId: session.customer ?? null,
      stripeSubscriptionId: session.subscription,
      ...subscriptionState(stripeSubscription),
      ...subscriptionPlanMetadata(stripeSubscription.metadata),
    });
    logger.info(logContext, 'Stripe subscription checkout completed', { eventId: event.id, sessionId: session.id, subscriptionId: session.subscription });
    return { handled: true };
  }
  if (session.payment_status !== 'paid') {
    logger.info(logContext, 'Stripe checkout completed before payment settlement', { eventId: event.id, sessionId: session.id, paymentStatus: session.payment_status });
    return { handled: false };
  }
  const purchaseType = session.metadata?.purchaseType;
  const isLocationReport = purchaseType === 'postcode-report' || purchaseType === 'borough-report';
  if (isLocationReport && (session.amount_total !== locationReportPrice.amount || session.currency !== locationReportPrice.currency)) {
    throw new ValidationError({ message: 'Payment does not match the report price', code: 'VALIDATION_ERROR' });
  }
  const order = await markOrderPaid(session.id, session.payment_intent ?? null);
  if (!order && isLocationReport) {
    throw new InternalServerError({ message: 'Paid report order could not be matched', code: 'INTERNAL_SERVER_ERROR' });
  }
  if (order) await enqueueScoreReportGeneration(order.scoreReportId);
  logger.info(logContext, 'Stripe report checkout completed', { eventId: event.id, sessionId: session.id, orderId: order?.orderId, handled: Boolean(order) });
  return { handled: Boolean(order) };
};

export const confirmCheckout = async (sessionId: string, userId: string) => {
  const session = await stripeGet<StripeCheckoutSession>(`checkout/sessions/${encodeURIComponent(sessionId)}`);
  const order = await findReportOrderBySession(sessionId, userId);
  const sessionUserId = session.metadata?.userId;
  if (!order && sessionUserId !== userId) {
    throw new UnauthorizedError({ message: 'You do not have access to this checkout session' });
  }
  const isSubscription = session.mode === 'subscription';
  const subscription = isSubscription && session.subscription
    ? await findBillingSubscriptionByStripeId(session.subscription)
    : null;
  const subscriptionPaid = (session.payment_status === 'paid' || session.payment_status === 'no_payment_required')
    && subscription?.userId === userId
    && subscription.status === 'ACTIVE';
  return {
    sessionId: session.id,
    mode: isSubscription ? 'subscription' : 'payment',
    status: order?.status ?? (subscriptionPaid ? 'PAID' : session.status === 'expired' ? 'CANCELLED' : 'PENDING'),
    paymentStatus: session.payment_status ?? null,
    orderId: order?.orderId ?? null,
    scoreReportId: order?.scoreReportId ?? null,
  };
};

export const getOrderHistory = (userId: string) => listReportOrders(userId);
export const getBilling = (userId: string) => getBillingStatus(userId);

export const assertReportOwner = async (scoreReportId: string, userId: string) => {
  const owner = await findScoreReportOwner(scoreReportId);
  if (!owner) throw new EntityNotFoundError({ message: 'Score report not found', code: 'ENTITY_NOT_FOUND' });
  if (owner !== userId) throw new UnauthorizedError({ message: 'You do not own this report' });
};

export const assertPaidReportAccess = async (scoreReportId: string, userId: string) => {
  await assertReportOwner(scoreReportId, userId);
  const order = await findReportOrderForReport(scoreReportId, userId);
  if (order?.status === 'PAID') return order;
  const report = await getScoreReportById(scoreReportId);
  const reportData = report.reportData as Record<string, unknown> | null;
  if (reportData?.purchaseRequired === true) {
    throw new UnauthorizedError({ message: 'Payment is required to access this report' });
  }
  if (await hasReportCreditConsumption(scoreReportId)) {
    return { status: 'PAID' as const, scoreReportId, userId };
  }
  if (reportData?.reportType === 'borough') {
    throw new UnauthorizedError({ message: 'A paid order or used report allowance is required to access this borough report' });
  }
  const billing = await getBillingStatus(userId);
  if (billing.creditsBalance > 0) {
    return { status: 'PAID' as const, scoreReportId, userId };
  }
  throw new UnauthorizedError({ message: 'A paid order or available report credit is required to access this report' });
};

const findOwnedSubscription = async (userId: string) => {
  const subscription = await findOwnedBillingSubscription(userId);
  if (!subscription) {
    throw new EntityNotFoundError({ message: 'Active subscription not found', code: 'ENTITY_NOT_FOUND' });
  }
  return subscription;
};

const applySubscriptionChange = async (
  owned: BillingSubscriptionRow,
  buildChange: (current: StripeSubscription) => URLSearchParams | null,
) => {
  const { stripeSubscriptionId } = owned;
  await withSubscriptionLock(stripeSubscriptionId, async (db) => {
    const existing = await findBillingSubscriptionByStripeId(stripeSubscriptionId, db);
    if (existing?.userId !== owned.userId) {
      throw new EntityNotFoundError({ message: 'Active subscription not found', code: 'ENTITY_NOT_FOUND' });
    }
    const path = `subscriptions/${encodeURIComponent(stripeSubscriptionId)}`;
    const current = await stripeGet<StripeSubscription>(path);
    if (current.status === 'canceled'
      || (!current.pause_collection && current.status !== 'active' && current.status !== 'past_due')) {
      await updateBillingSubscription(stripeSubscriptionId, subscriptionState(current), db);
      return;
    }
    const change = buildChange(current);
    const updated = change ? await stripeRequest<StripeSubscription>(path, change) : current;
    await updateBillingSubscription(stripeSubscriptionId, subscriptionState(updated), db);
  });
};

export const updateOwnedSubscription = async (userId: string, change: SubscriptionChange) => {
  const owned = await findOwnedSubscription(userId);
  await applySubscriptionChange(owned, (current) => {
    const cancellation = subscriptionState(current).lifecycle.cancelAt;
    switch (change.action) {
      case 'pause':
        if (current.pause_collection) return null;
        if (current.status !== 'active') {
          throw new ValidationError({ message: 'Only an active subscription can be paused.', code: 'VALIDATION_ERROR' });
        }
        return new URLSearchParams({ 'pause_collection[behavior]': 'void' });
      case 'resume':
        return current.pause_collection ? new URLSearchParams({ pause_collection: '' }) : null;
      case 'scheduleCancellation': {
        const timestamp = Date.parse(`${change.date}T00:00:00.000Z`);
        if (timestamp <= Date.now()) {
          throw new ValidationError({ message: 'Choose a future cancellation date in UTC.', code: 'VALIDATION_ERROR' });
        }
        if (cancellation?.getTime() === timestamp) return null;
        if (cancellation) {
          throw new ValidationError({ message: 'Undo the scheduled cancellation before choosing another date.', code: 'VALIDATION_ERROR' });
        }
        return new URLSearchParams({ cancel_at: String(timestamp / 1000), proration_behavior: 'none' });
      }
      case 'undoCancellation':
        if (!cancellation) return null;
        return current.cancel_at_period_end
          ? new URLSearchParams({ cancel_at_period_end: 'false', proration_behavior: 'none' })
          : new URLSearchParams({ cancel_at: '', proration_behavior: 'none' });
    }
  });
  return getBillingStatus(userId);
};

export const cancelSubscriptionAtPeriodEnd = async (userId: string) => {
  const owned = await findOwnedSubscription(userId);
  await applySubscriptionChange(owned, (current) => {
    if (current.cancel_at_period_end) return null;
    if (current.cancel_at) {
      throw new ValidationError({ message: 'This subscription already has a scheduled cancellation.', code: 'VALIDATION_ERROR' });
    }
    return new URLSearchParams({ cancel_at_period_end: 'true' });
  });
  return getBillingStatus(userId);
};
