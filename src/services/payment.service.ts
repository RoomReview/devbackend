import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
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
  lockSubscriptionOwner,
  getSubscriptionSeatUsage,
  type BillingSubscriptionRow,
} from '@/repositories/billing.repository';
import type { SubscriptionChange, SubscriptionChangeTiming, SubscriptionUpgrade } from '@/dto/subscription.dto';
import {
  deleteCheckoutAttempt, findEligiblePromoCode, recordImportedPromoRedemption, recordPromoRedemption,
  reserveSubscriptionCheckout, setCheckoutAttemptSession, withCheckoutAttempt,
} from '@/repositories/subscription-promo.repository';
import { enqueueScoreReportGeneration, getScoreReportById } from '@/services/score-report.service';
import { getPaidInvoicePeriod, invoiceReplacesAllowance, type StripeInvoice } from '@/services/subscription-invoice';
import { EntityNotFoundError, InternalServerError, UnauthorizedError, ValidationError } from '@/utils/custom-error';
import logger, { LogContext } from '@/utils/logger';
import { findUserById } from '@/repositories/users.repository';
import { sendSubscriptionInvoiceEmail } from '@/utils/email';
import {
  isSubscriptionPlanId,
  subscriptionPlans,
  getSubscriptionMonthlyReportAllowance,
  type SubscriptionPlanId,
} from '@/config/subscription-plans';

const logContext: LogContext = { service: 'payment.service', function: 'handleWebhook' };
const locationReportPrice = { amount: 450, currency: 'gbp' };

type StripeCheckoutSession = {
  id: string;
  url: string | null;
  mode?: string;
  setup_intent?: string | null;
  created?: number;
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
  current_period_start?: number;
  items?: { data: Array<{
    id?: string;
    current_period_start?: number;
    current_period_end?: number;
    quantity?: number;
    price?: { currency: string; recurring?: { interval: string; interval_count: number } | null };
  }> };
  schedule?: string | null;
  billing_mode?: { type?: string };
  latest_invoice?: string | StripeInvoice | null;
  collection_method?: string;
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
  const actor = subscription.metadata?.roomReviewCancellationActor;
  const actorRole = subscription.metadata?.roomReviewCancellationActorRole;
  const cancellationActorRole: 'customer' | 'admin' | null = actorRole === 'customer' || actorRole === 'admin' ? actorRole : null;
  const scheduled = Number(subscription.metadata?.roomReviewCancellationScheduledAt);
  const ended = subscription.status === 'canceled';
  return {
    status: mapSubscriptionStatus(subscription.status),
    currentPeriodEnd,
    cancelAtPeriodEnd,
    lifecycle: {
      collectionPaused: !ended && !!subscription.pause_collection,
      cancelAt: ended ? null : toDate(subscription.cancel_at) ?? (cancelAtPeriodEnd ? currentPeriodEnd : null),
      endedAt: toDate(subscription.ended_at),
      cancellationActorId: actor && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actor) ? actor : null,
      cancellationActorRole,
      cancellationScheduledAt: Number.isSafeInteger(scheduled) && scheduled > 0 && scheduled < 253402300800 ? toDate(scheduled) : null,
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
  stripeVersion?: string,
  method: 'POST' | 'DELETE' = 'POST',
): Promise<T> => {
  if (!config.stripeSecretKey) {
    throw new InternalServerError({ message: 'Stripe is not configured', code: 'INTERNAL_SERVER_ERROR' });
  }
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${config.stripeSecretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      ...(stripeVersion ? { 'Stripe-Version': stripeVersion } : {}),
    },
    ...(method === 'POST' ? { body } : {}),
  });
  const data = await response.json() as T & { error?: { message?: string } };
  if (!response.ok) {
    if (response.status === 402 && body.get('payment_behavior') === 'error_if_incomplete') {
      throw new ValidationError({ message: 'Stripe could not collect payment. Your plan has not changed.', code: 'VALIDATION_ERROR' });
    }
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
    const invoiceMetadata = invoice.parent?.subscription_details?.metadata ?? undefined;
    const replacesAllowance = invoiceReplacesAllowance(invoice);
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
    if (subscription.cycleAllowance || isRenewal || replacesAllowance) {
      const period = getPaidInvoicePeriod(invoice, replacesAllowance);
      if (period) {
        const invoicePlan = subscriptionPlanMetadata(invoiceMetadata);
        granted = await grantSubscriptionPeriod({
          userId: subscription.userId,
          subscriptionId,
          invoiceId: invoice.id,
          ...period,
          allowance: getSubscriptionMonthlyReportAllowance(
            invoicePlan.cycleAllowance ? invoicePlan.planId : subscription.planId,
            invoicePlan.cycleAllowance ? invoicePlan.seatLimit : subscription.seatLimit,
            stripeSubscription
              ? subscriptionMonthlyReports(stripeSubscription.metadata)
              : config.stripeSubscriptionCredits,
            true,
          ),
          isRenewal,
          replacesAllowance,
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
export const getBilling = async (userId: string) => {
  const billing = await getBillingStatus(userId);
  const { subscription } = billing;
  if (!config.stripeSecretKey || subscription?.status !== 'ACTIVE'
    || subscription.cancelAtPeriodEnd || subscription.cancelAt || subscription.pausedAt) {
    return { ...billing, scheduledChange: null };
  }
  try {
    const provider = await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(subscription.stripeSubscriptionId)}`);
    const schedule = await getAttachedSchedule(provider);
    const nextPhase = getUpcomingPlanPhase(schedule);
    const { planId } = subscriptionPlanMetadata(nextPhase?.metadata);
    if (nextPhase && planId) {
      const plan = subscriptionPlans[planId];
      return {
        ...billing,
        scheduledChange: {
          planId,
          name: plan.name,
          monthlyReports: plan.monthlyReports,
          effectiveAt: nextPhase.start_date,
          direction: plan.monthlyReports < billing.monthlyReportAllowance ? 'downgrade' as const : 'upgrade' as const,
        },
      };
    }
  } catch (error) {
    logger.warn({ service: 'payment.service', function: 'getBilling' }, 'Stripe plan schedule could not be loaded', { error });
  }
  return { ...billing, scheduledChange: null };
};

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

export const endSubscriptionForBan = async (userId: string) => {
  const owned = await findOwnedBillingSubscription(userId);
  if (!owned || owned.status === 'CANCELED') return;
  const { stripeSubscriptionId } = owned;
  await withSubscriptionLock(stripeSubscriptionId, async (db) => {
    const path = `subscriptions/${encodeURIComponent(stripeSubscriptionId)}`;
    const current = await stripeGet<StripeSubscription>(path);
    const ended = current.status === 'canceled' ? current
      : await stripeRequest<StripeSubscription>(path, new URLSearchParams(), undefined, undefined, 'DELETE');
    await updateBillingSubscription(stripeSubscriptionId, subscriptionState(ended), db);
  });
};

export const createSubscriptionCardCheckout = async (userId: string) => {
  const owned = await findOwnedSubscription(userId);
  if (!owned.stripeCustomerId || !['ACTIVE', 'PAST_DUE'].includes(owned.status)) {
    throw new ValidationError({ message: 'An active subscription is required to change its payment card.', code: 'VALIDATION_ERROR' });
  }
  const returnUrl = new URL('/pricing', config.frontendUrl).toString();
  const setup = await stripeRequest('checkout/sessions', new URLSearchParams({
    mode: 'setup',
    customer: owned.stripeCustomerId,
    'payment_method_types[0]': 'card',
    'metadata[userId]': userId,
    'metadata[subscriptionId]': owned.stripeSubscriptionId,
    success_url: `${returnUrl}?card_session={CHECKOUT_SESSION_ID}`,
    cancel_url: `${returnUrl}?card_setup=cancelled`,
  }));
  if (!setup.url) {
    throw new InternalServerError({ message: 'Stripe did not return a card setup page.', code: 'INTERNAL_SERVER_ERROR' });
  }
  return { url: setup.url };
};

export const confirmSubscriptionCard = async (userId: string, sessionId: string) => {
  const owned = await findOwnedSubscription(userId);
  const setup = await stripeGet<StripeCheckoutSession>(`checkout/sessions/${encodeURIComponent(sessionId)}`);
  if (setup.mode !== 'setup' || setup.status !== 'complete' || !setup.setup_intent || !setup.created
    || !owned.stripeCustomerId || setup.customer !== owned.stripeCustomerId || setup.metadata?.userId !== userId
    || setup.metadata?.subscriptionId !== owned.stripeSubscriptionId) {
    throw new ValidationError({ message: 'This card setup does not match your current subscription.', code: 'VALIDATION_ERROR' });
  }
  const intent = await stripeGet<{ status: string; customer?: string; payment_method?: string }>(
    `setup_intents/${encodeURIComponent(setup.setup_intent)}`,
  );
  if (intent.status !== 'succeeded' || intent.customer !== owned.stripeCustomerId || !intent.payment_method) {
    throw new ValidationError({ message: 'Stripe has not confirmed the new payment card.', code: 'VALIDATION_ERROR' });
  }
  const setupCreated = setup.created;
  const paymentMethod = intent.payment_method;
  await withSubscriptionLock(owned.stripeSubscriptionId, async (db) => {
    const existing = await findBillingSubscriptionByStripeId(owned.stripeSubscriptionId, db);
    if (existing?.userId !== userId || !['ACTIVE', 'PAST_DUE'].includes(existing.status)) {
      throw new ValidationError({ message: 'This subscription can no longer change its payment card.', code: 'VALIDATION_ERROR' });
    }
    const path = `subscriptions/${encodeURIComponent(owned.stripeSubscriptionId)}`;
    const current = await stripeGet<StripeSubscription>(path);
    if (current.metadata?.roomReviewCardSetup === setup.id) return;
    if (Number(current.metadata?.roomReviewCardSetupCreated) > setupCreated) {
      throw new ValidationError({ message: 'A newer payment card has already been saved.', code: 'VALIDATION_ERROR' });
    }
    await stripeRequest(path, new URLSearchParams({
      default_payment_method: paymentMethod,
      'metadata[roomReviewCardSetup]': setup.id,
      'metadata[roomReviewCardSetupCreated]': String(setupCreated),
    }), `roomreview-card-${setup.id}`);
  });
  return { updated: true };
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
    if (change?.get('cancel_at_period_end') === 'true' && current.schedule) {
      const schedule = await stripeGet<StripeSchedule>(`subscription_schedules/${encodeURIComponent(current.schedule)}`);
      if (schedule.metadata?.roomReviewUpgrade === 'true') {
        // Ending the subscription at this renewal also discards its future upgrade.
        await stripeRequest(`subscription_schedules/${encodeURIComponent(schedule.id)}/release`, new URLSearchParams());
      }
    }
    const updated = change ? await stripeRequest<StripeSubscription>(path, change) : current;
    await updateBillingSubscription(stripeSubscriptionId, subscriptionState(updated), db);
  });
};

const renewalResumeFields = (subscription: StripeSubscription) => {
  const fields: Record<string, string> = {};
  if (subscription.pause_collection) fields.pause_collection = '';
  if (subscription.cancel_at_period_end) fields.cancel_at_period_end = 'false';
  else if (subscription.cancel_at) fields.cancel_at = '';
  if (Object.keys(fields).length) {
    fields['metadata[roomReviewCancellationActor]'] = '';
    fields['metadata[roomReviewCancellationActorRole]'] = '';
    fields['metadata[roomReviewCancellationScheduledAt]'] = '';
  }
  return fields;
};

export const updateOwnedSubscription = async (userId: string, change: SubscriptionChange) => {
  const owned = await findOwnedSubscription(userId);
  if (change.action === 'keep-current-plan') {
    await discardUpcomingPlanChange(owned);
    return getBilling(userId);
  }
  await applySubscriptionChange(owned, (current) => {
    const cancellation = subscriptionState(current).lifecycle.cancelAt;
    if (change.action === 'pause') {
      if (cancellation || current.pause_collection) return null;
      if (current.status !== 'active') {
        throw new ValidationError({ message: 'Only an active subscription can be paused.', code: 'VALIDATION_ERROR' });
      }
      return scheduleCancellation(userId, 'customer');
    }
    const fields = renewalResumeFields(current);
    return Object.keys(fields).length ? new URLSearchParams({ proration_behavior: 'none', ...fields }) : null;
  });
  return getBillingStatus(userId);
};

type StripeSchedulePhase = {
  start_date: number;
  end_date: number;
  metadata?: Record<string, string>;
  discounts?: Array<{ discount?: string | null; coupon?: string | null; promotion_code?: string | null }> | null;
  items: Array<{ price: string; quantity?: number }>;
};

type StripeSchedule = {
  id: string;
  metadata?: Record<string, string>;
  current_phase: { start_date: number; end_date: number } | null;
  phases: StripeSchedulePhase[];
};

const scheduleApiVersion = '2025-06-30.basil';

const getAttachedSchedule = (subscription: StripeSubscription) => subscription.schedule
  ? stripeGet<StripeSchedule>(`subscription_schedules/${encodeURIComponent(subscription.schedule)}`)
  : Promise.resolve(null);

const getUpcomingPlanPhase = (schedule: StripeSchedule | null) => {
  if (schedule?.metadata?.roomReviewUpgrade !== 'true' || !schedule.current_phase) return undefined;
  return schedule.phases.find((phase) =>
    phase.start_date === schedule.current_phase?.end_date && phase.metadata?.roomReviewUpgrade === 'true');
};

const releaseImmediateChangeSchedule = async (subscription: StripeSubscription) => {
  const scheduleId = subscription.metadata?.roomReviewImmediateSchedule;
  if (scheduleId && subscription.schedule === scheduleId) {
    await stripeRequest(`subscription_schedules/${encodeURIComponent(scheduleId)}/release`, new URLSearchParams());
  }
};

export const getInvitationSeatLimit = async (subscriptionId: string, currentLimit: number) => {
  const subscription = await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(subscriptionId)}`);
  const nextPhase = getUpcomingPlanPhase(await getAttachedSchedule(subscription));
  const plan = subscriptionPlanMetadata(nextPhase?.metadata);
  return plan.planId
    ? Math.min(plan.seatLimit, currentLimit) : currentLimit;
};

const getCurrentSchedulePhase = (schedule: StripeSchedule) =>
  schedule.phases.find((phase) => phase.start_date === schedule.current_phase?.start_date);

const keepCurrentSchedulePhase = (phase: StripeSchedulePhase, periodEnd: number) => {
  const form = new URLSearchParams({
    end_behavior: 'release', proration_behavior: 'none',
    'phases[0][start_date]': String(phase.start_date), 'phases[0][end_date]': String(periodEnd),
    'phases[0][items][0][price]': phase.items[0].price, 'phases[0][items][0][quantity]': '1',
    'phases[0][proration_behavior]': 'none',
  });
  for (const [name, value] of Object.entries(phase.metadata ?? {})) form.set(`phases[0][metadata][${name}]`, value);
  phase.discounts?.forEach((discount, index) => {
    if (discount.discount) form.set(`phases[0][discounts][${index}][discount]`, discount.discount);
    else if (discount.promotion_code) form.set(`phases[0][discounts][${index}][promotion_code]`, discount.promotion_code);
    else if (discount.coupon) form.set(`phases[0][discounts][${index}][coupon]`, discount.coupon);
  });
  return form;
};

const discardUpcomingPlanChange = async (owned: BillingSubscriptionRow) => {
  await withSubscriptionLock(owned.stripeSubscriptionId, async (db) => {
    const current = await findBillingSubscriptionByStripeId(owned.stripeSubscriptionId, db);
    if (current?.userId !== owned.userId) {
      throw new EntityNotFoundError({ message: 'Active subscription not found', code: 'ENTITY_NOT_FOUND' });
    }
    const subscription = await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(owned.stripeSubscriptionId)}`);
    const schedule = await getAttachedSchedule(subscription);
    if (!schedule || !getUpcomingPlanPhase(schedule)) return;
    const phase = getCurrentSchedulePhase(schedule);
    if (!phase || phase.items.length !== 1) {
      throw new ValidationError({ message: 'Your subscription schedule cannot be changed online.', code: 'VALIDATION_ERROR' });
    }
    await stripeRequest(`subscription_schedules/${encodeURIComponent(schedule.id)}`,
      keepCurrentSchedulePhase(phase, phase.end_date), undefined, scheduleApiVersion);
  });
};

const getUpgradeContext = async (owned: BillingSubscriptionRow, requestedPlanId: string, timing: SubscriptionChangeTiming, existing?: StripeSubscription) => {
  if (!isSubscriptionPlanId(requestedPlanId)) {
    throw new ValidationError({ message: 'Choose a valid subscription plan.', code: 'VALIDATION_ERROR' });
  }
  const plan = subscriptionPlans[requestedPlanId];
  const subscription = existing ?? await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(owned.stripeSubscriptionId)}`);
  const renewal = (subscriptionPeriodEnd(subscription)?.getTime() ?? 0) / 1000;
  const item = subscription.items?.data[0];
  if (subscription.status !== 'active' || !renewal || renewal * 1000 <= Date.now()) {
    throw new ValidationError({ message: 'An active subscription with a current paid period is required to switch plans.', code: 'VALIDATION_ERROR' });
  }
  if (subscription.collection_method !== 'charge_automatically' || subscription.items?.data.length !== 1
    || item?.quantity !== 1 || item.price?.currency !== 'gbp' || item.price.recurring?.interval !== 'month'
    || item.price.recurring.interval_count !== 1) {
    throw new ValidationError({ message: 'This subscription cannot be changed online. Contact support to switch plans.', code: 'VALIDATION_ERROR' });
  }
  const currentPlan = subscriptionPlanMetadata(subscription.metadata);
  const currentAllowance = getSubscriptionMonthlyReportAllowance(
    currentPlan.planId ?? owned.planId, currentPlan.planId ? currentPlan.seatLimit : owned.seatLimit,
    config.stripeSubscriptionCredits, currentPlan.cycleAllowance || owned.cycleAllowance,
  );
  if (requestedPlanId === (currentPlan.planId ?? owned.planId)) {
    throw new ValidationError({ message: 'Choose a different subscription plan.', code: 'VALIDATION_ERROR' });
  }
  const schedule = await getAttachedSchedule(subscription);
  const nextPhase = getUpcomingPlanPhase(schedule);
  if (schedule && schedule.metadata?.roomReviewUpgrade !== 'true'
    && (timing === 'now' || schedule.phases.some((phase) => phase.start_date >= renewal))) {
    throw new ValidationError({ message: 'Your subscription schedule cannot be changed online.', code: 'VALIDATION_ERROR' });
  }
  const scheduled = nextPhase?.metadata?.planId === requestedPlanId
    && nextPhase.start_date === renewal && timing === 'renewal';
  const resumeFields = renewalResumeFields(subscription);
  return {
    subscription,
    schedule,
    resumeFields,
    quote: { planId: requestedPlanId, name: plan.name,
      amount: scheduled ? Number(nextPhase.metadata?.roomReviewUpgradeAmount) || plan.amount : plan.amount,
      monthlyReports: plan.monthlyReports,
      effectiveAt: renewal, scheduled, timing,
      resumesRenewal: Object.keys(resumeFields).length > 0,
      replacesScheduledChange: !!nextPhase && !scheduled,
      direction: plan.monthlyReports < currentAllowance ? 'downgrade' as const : 'upgrade' as const },
  };
};

const getUpgradePrice = async (planId: SubscriptionPlanId, amount: number) => {
  const lookupKey = `roomreview_${planId}_gbp_month_${amount}`;
  const search = new URLSearchParams({ 'lookup_keys[]': lookupKey, active: 'true' });
  const prices = await stripeGet<{ data: Array<{ id: string; currency: string; unit_amount: number; recurring?: { interval: string; interval_count: number } }> }>(`prices?${search}`);
  const existing = prices.data.find((price) => price.currency === 'gbp' && price.unit_amount === amount
    && price.recurring?.interval === 'month' && price.recurring.interval_count === 1);
  if (existing) return existing.id;
  const price = await stripeRequest<{ id: string }>('prices', new URLSearchParams({
    currency: 'gbp', unit_amount: String(amount), 'recurring[interval]': 'month', lookup_key: lookupKey,
    'product_data[name]': `RoomReview - ${subscriptionPlans[planId].name}`,
  }), lookupKey);
  return price.id;
};

const assertSubscriptionSeatCapacity = async (userId: string, planId: SubscriptionPlanId, db?: Parameters<typeof getSubscriptionSeatUsage>[1]) => {
  const { memberCount, invitationCount } = await getSubscriptionSeatUsage(userId, db);
  if (memberCount + invitationCount >= subscriptionPlans[planId].users) {
    throw new ValidationError({ message: 'Remove team members or revoke pending invitations before switching to this plan.', code: 'VALIDATION_ERROR' });
  }
};

const previewImmediatePlanInvoice = async (subscription: StripeSubscription, price: string, quotedAt: number) => {
  const item = subscription.items?.data[0];
  const periodStart = item?.current_period_start ?? subscription.current_period_start;
  if (!item?.id || !periodStart || periodStart >= quotedAt || subscription.billing_mode?.type === 'flexible') {
    throw new ValidationError({ message: 'This subscription can only switch plans at its next renewal.', code: 'VALIDATION_ERROR' });
  }
  const invoice = await stripeRequest<StripeInvoice>('invoices/create_preview', new URLSearchParams({
    subscription: subscription.id,
    'subscription_details[items][0][id]': item.id, 'subscription_details[items][0][price]': price,
    'subscription_details[billing_cycle_anchor]': 'now', 'subscription_details[proration_behavior]': 'none',
  }), undefined, scheduleApiVersion);
  if (invoice.currency !== 'gbp' || typeof invoice.amount_due !== 'number') {
    throw new InternalServerError({ message: 'Stripe did not return a total for this plan change.', code: 'INTERNAL_SERVER_ERROR' });
  }
  const nextPeriod = invoice.lines?.data?.find((line) =>
    (line.pricing?.price_details?.price ?? line.price?.id) === price
    && !line.proration && !line.parent?.subscription_item_details?.proration);
  return { dueNow: invoice.amount_due, renewalAt: nextPeriod?.period?.end };
};

export const previewSubscriptionUpgrade = async (userId: string, planId: string, timing: SubscriptionChangeTiming) => {
  const { subscription, quote } = await getUpgradeContext(await findOwnedSubscription(userId), planId, timing);
  if (!quote.scheduled) await assertSubscriptionSeatCapacity(userId, quote.planId);
  if (timing === 'renewal') return { ...quote, scheduled: quote.scheduled && !quote.resumesRenewal, dueNow: 0 };
  const prorationDate = Math.floor(Date.now() / 1000);
  const price = await getUpgradePrice(quote.planId, quote.amount);
  const invoice = await previewImmediatePlanInvoice(subscription, price, prorationDate);
  return { ...quote, ...invoice, prorationDate };
};

const recordImmediatePlanChange = async (
  userId: string, subscription: StripeSubscription, allowance: number, db: NonNullable<Parameters<typeof grantSubscriptionPeriod>[1]>,
) => {
  const latestInvoice = subscription.latest_invoice;
  const invoice = typeof latestInvoice === 'string' ? await stripeGet<StripeInvoice>(`invoices/${encodeURIComponent(latestInvoice)}`) : latestInvoice;
  const period = invoice?.status === 'paid' && invoice.billing_reason === 'subscription_update'
    ? getPaidInvoicePeriod(invoice, true) : null;
  if (!period || !invoice) {
    throw new InternalServerError({ message: 'Stripe has not confirmed the new billing cycle yet.', code: 'INTERNAL_SERVER_ERROR' });
  }
  await updateBillingSubscription(subscription.id, { ...subscriptionState(subscription), ...subscriptionPlanMetadata(subscription.metadata) }, db);
  await grantSubscriptionPeriod({ userId, subscriptionId: subscription.id, invoiceId: invoice.id, ...period,
    allowance, isRenewal: false, replacesAllowance: true }, db);
  return invoice.amount_due ?? 0;
};

const restoreRenewalPause = async (previous: StripeSubscription, planId: SubscriptionPlanId, effectiveAt: number, attachedScheduleId?: string) => {
  const path = `subscriptions/${encodeURIComponent(previous.id)}`;
  const current = await stripeGet<StripeSubscription>(path);
  const schedule = await getAttachedSchedule(current);
  const nextPhase = getUpcomingPlanPhase(schedule);
  if (nextPhase?.start_date === effectiveAt && nextPhase.metadata?.planId === planId) return;
  if (schedule && schedule.id === attachedScheduleId) {
    await stripeRequest(`subscription_schedules/${encodeURIComponent(schedule.id)}/release`, new URLSearchParams());
  }
  const form = new URLSearchParams({ proration_behavior: 'none' });
  if (previous.cancel_at_period_end) form.set('cancel_at_period_end', 'true');
  else if (previous.cancel_at) form.set('cancel_at', String(previous.cancel_at));
  if (previous.pause_collection) {
    form.set('pause_collection[behavior]', previous.pause_collection.behavior);
    if (previous.pause_collection.resumes_at) form.set('pause_collection[resumes_at]', String(previous.pause_collection.resumes_at));
  }
  for (const key of ['roomReviewCancellationActor', 'roomReviewCancellationActorRole', 'roomReviewCancellationScheduledAt']) {
    form.set(`metadata[${key}]`, previous.metadata?.[key] ?? '');
  }
  await stripeRequest(path, form);
};

export const upgradeSubscription = async (userId: string, requested: SubscriptionUpgrade) => {
  const owned = await findOwnedSubscription(userId);
  return withSubscriptionLock(owned.stripeSubscriptionId, async (db) => {
    const current = await findBillingSubscriptionByStripeId(owned.stripeSubscriptionId, db);
    if (current?.userId !== userId) {
      throw new EntityNotFoundError({ message: 'Active subscription not found', code: 'ENTITY_NOT_FOUND' });
    }
    await lockSubscriptionOwner(userId, db);
    const provider = await stripeGet<StripeSubscription>(`subscriptions/${encodeURIComponent(current.stripeSubscriptionId)}`);
    const changeKey = `roomreview-change-now-${provider.id}-${requested.effectiveAt}-${requested.planId}-${requested.prorationDate}`;
    if (requested.timing === 'now' && isSubscriptionPlanId(requested.planId)
      && provider.metadata?.planId === requested.planId && provider.metadata.roomReviewImmediateChange === changeKey) {
      const plan = subscriptionPlans[requested.planId];
      const dueNow = await recordImmediatePlanChange(userId, provider, plan.monthlyReports, db);
      await releaseImmediateChangeSchedule(provider);
      return {
        ...requested, name: plan.name, amount: plan.amount, monthlyReports: plan.monthlyReports, scheduled: false, applied: true,
        dueNow, direction: provider.metadata.roomReviewImmediateDirection === 'downgrade' ? 'downgrade' as const : 'upgrade' as const,
      };
    }
    const { subscription, schedule, quote, resumeFields } = await getUpgradeContext(current, requested.planId, requested.timing, provider);
    if (requested.amount !== quote.amount || requested.effectiveAt !== quote.effectiveAt
      || (!quote.scheduled && (requested.resumesRenewal ?? false) !== quote.resumesRenewal)) {
      throw new ValidationError({ message: 'Your plan change details changed. Review the latest quote before confirming.', code: 'VALIDATION_ERROR' });
    }
    if (quote.scheduled && !quote.resumesRenewal) return { ...quote, dueNow: 0 };
    await assertSubscriptionSeatCapacity(userId, quote.planId, db);

    const price = await getUpgradePrice(quote.planId, quote.amount);
    if (requested.timing === 'now') {
      const { prorationDate } = requested;
      const now = Math.floor(Date.now() / 1000);
      if (!prorationDate || prorationDate > now || now - prorationDate > 300 || requested.dueNow === undefined) {
        throw new ValidationError({ message: 'Review a fresh quote before confirming the price.', code: 'VALIDATION_ERROR' });
      }
      const { dueNow } = await previewImmediatePlanInvoice(subscription, price, prorationDate);
      if (dueNow !== requested.dueNow) {
        throw new ValidationError({ message: 'The amount due changed. Review the latest quote before confirming.', code: 'VALIDATION_ERROR' });
      }
      const changes = new URLSearchParams({
        ...resumeFields,
        'items[0][id]': subscription.items!.data[0].id!, 'items[0][price]': price,
        'items[0][quantity]': '1', billing_cycle_anchor: 'now',
        proration_behavior: 'none', payment_behavior: 'error_if_incomplete',
        'metadata[planId]': quote.planId, 'metadata[credits]': String(quote.monthlyReports),
        'metadata[seats]': String(subscriptionPlans[quote.planId].users - 1), 'metadata[reportAllowance]': 'cycle',
        'metadata[roomReviewImmediateChange]': changeKey, 'metadata[roomReviewImmediateChangeAt]': String(prorationDate),
        'metadata[roomReviewImmediatePrice]': price, 'metadata[roomReviewImmediateDirection]': quote.direction,
        'metadata[roomReviewImmediateSchedule]': schedule?.id ?? '',
        'expand[]': 'latest_invoice',
      });
      const updated = await stripeRequest<StripeSubscription>(`subscriptions/${encodeURIComponent(subscription.id)}`, changes, changeKey, scheduleApiVersion);
      await recordImmediatePlanChange(userId, updated, quote.monthlyReports, db);
      await releaseImmediateChangeSchedule(updated);
      return { ...quote, dueNow, applied: true, renewalAt: (subscriptionPeriodEnd(updated)?.getTime() ?? 0) / 1000 || undefined };
    }
    const path = `subscriptions/${encodeURIComponent(subscription.id)}`;
    let attachedScheduleId: string | undefined;
    try {
      if (quote.resumesRenewal) {
        const resumed = await stripeRequest<StripeSubscription>(path,
          new URLSearchParams({ proration_behavior: 'none', ...resumeFields }));
        await updateBillingSubscription(subscription.id, subscriptionState(resumed), db);
      }
      if (quote.scheduled) return { ...quote, dueNow: 0 };
      const key = `roomreview-upgrade-${subscription.id}-${quote.effectiveAt}`;
      const attachKey = quote.resumesRenewal ? `${key}-${randomUUID()}` : key;
      const managed = schedule?.metadata?.roomReviewUpgrade === 'true'
        ? schedule
        : await stripeRequest<StripeSchedule>('subscription_schedules', new URLSearchParams({ from_subscription: subscription.id }), attachKey, scheduleApiVersion);
      if (!schedule) attachedScheduleId = managed.id;
      const phase = getCurrentSchedulePhase(managed);
      if (!phase || phase.items.length !== 1 || (schedule && schedule.id !== managed.id)) {
        throw new ValidationError({ message: 'Your subscription schedule cannot be changed online.', code: 'VALIDATION_ERROR' });
      }

      const form = keepCurrentSchedulePhase(phase, quote.effectiveAt);
      const nextPhase = {
        'phases[1][start_date]': String(quote.effectiveAt), 'phases[1][iterations]': '1',
        'phases[1][items][0][price]': price, 'phases[1][items][0][quantity]': '1',
        'phases[1][proration_behavior]': 'none',
        'phases[1][metadata][roomReviewUpgrade]': 'true', 'phases[1][metadata][planId]': quote.planId,
        'phases[1][metadata][roomReviewUpgradeAmount]': String(quote.amount),
        'phases[1][metadata][reportAllowance]': 'cycle', 'phases[1][metadata][credits]': String(quote.monthlyReports),
        'phases[1][metadata][seats]': String(subscriptionPlans[quote.planId].users - 1),
        'metadata[roomReviewUpgrade]': 'true',
      };
      for (const [name, value] of Object.entries(nextPhase)) form.set(name, value);
      await stripeRequest<StripeSchedule>(`subscription_schedules/${encodeURIComponent(managed.id)}`, form, undefined, scheduleApiVersion);
      return { ...quote, scheduled: true, dueNow: 0 };
    } catch (error) {
      if (quote.resumesRenewal) {
        try {
          await restoreRenewalPause(subscription, quote.planId, quote.effectiveAt, attachedScheduleId);
        } catch (restoreError) {
          logger.error({ service: 'payment.service', function: 'upgradeSubscription' },
            'Could not restore the renewal pause after a failed plan change', { error: restoreError });
        }
      }
      throw error;
    }
  });
};

const scheduleCancellation = (actorUserId: string, role: 'customer' | 'admin') => new URLSearchParams({
  cancel_at_period_end: 'true',
  'metadata[roomReviewCancellationActor]': actorUserId,
  'metadata[roomReviewCancellationActorRole]': role,
  'metadata[roomReviewCancellationScheduledAt]': String(Math.floor(Date.now() / 1000)),
});

export const cancelSubscriptionAtPeriodEnd = async (userId: string, actorUserId: string) => {
  const owned = await findOwnedSubscription(userId);
  await applySubscriptionChange(owned, (current) => {
    if (current.cancel_at_period_end) return null;
    if (current.cancel_at) {
      throw new ValidationError({ message: 'This subscription already has a scheduled cancellation.', code: 'VALIDATION_ERROR' });
    }
    return scheduleCancellation(actorUserId, 'admin');
  });
  return getBillingStatus(userId);
};
