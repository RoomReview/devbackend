import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import request from 'supertest';
import app from '@/index.ts';
import config from '@config/index.ts';
import prisma from '@config/database.ts';
import { UserRole } from '@/generated/prisma/enums.ts';
import { generateAccessToken } from '@/utils/jwt.token.ts';
import { recordImportedPromoRedemption } from '@/repositories/subscription-promo.repository.ts';

it('manages promo eligibility, applies a one-invoice coupon and records a paid redemption once', async (t) => {
  const adminId = randomUUID();
  const buyerId = randomUUID();
  const legacyId = randomUUID();
  const buyerEmail = `${buyerId}@example.test`;
  const code = `QA-${randomUUID()}`.toUpperCase();
  const legacyCode = `QA50-${randomUUID()}`.toUpperCase();
  const legacyEmail = `${legacyId}@example.test`;
  const originalCode = config.stripeFirstMonthPromoCode;
  const originalEmails = config.stripeFirstMonthPromoEmails;
  config.stripeFirstMonthPromoCode = legacyCode;
  config.stripeFirstMonthPromoEmails = new Set([legacyEmail]);
  const adminPath = '/api/v1/admin/promo-codes';
  const promoPath = '/api/v1/payments/subscription/promo-code';
  const checkoutPath = '/api/v1/payments/subscription/checkout';
  const subscriptionId = `sub_${randomUUID()}`;
  const eventIds: string[] = [];
  t.after(async () => {
    config.stripeFirstMonthPromoCode = originalCode;
    config.stripeFirstMonthPromoEmails = originalEmails;
    for (const id of eventIds) await prisma.$executeRaw`DELETE FROM payment_webhook_events WHERE event_id = ${id}`;
    await prisma.adminAuditLog.deleteMany({ where: { actorUserId: adminId } });
    await prisma.user.deleteMany({ where: { userId: { in: [adminId, buyerId, legacyId] } } });
    await prisma.$executeRaw`DELETE FROM subscription_promo_codes WHERE code IN (${code}, ${legacyCode})`;
  });

  const makeSession = async (id: string, email: string, role: UserRole) => {
    await prisma.user.create({
      data: { userId: id, email, firstName: 'QA', lastName: 'Promo', passwordHash: 'test', role, isActive: true, isEmailVerified: true },
    });
    const token = generateAccessToken({ sub: id, email, role });
    await prisma.session.create({
      data: { userId: id, accessTokenId: token.jti, accessTokenExpiry: new Date(Date.now() + 300_000) },
    });
    return `Bearer ${token.token}`;
  };
  const admin = await makeSession(adminId, 'yuliia@roomreview.co.uk', UserRole.ADMIN);
  const buyer = await makeSession(buyerId, buyerEmail, UserRole.TENANT);
  await request(app).get(adminPath).expect(401);
  await request(app).get(adminPath).set('Authorization', buyer).expect(401);
  const list = async () => (await request(app).get(adminPath).set('Authorization', admin).expect(200)).body.data;
  const create = (promoCode: string) => request(app).post(adminPath).set('Authorization', admin)
    .send({ code: promoCode, percentOff: 25, eligibleEmails: [buyerEmail.toUpperCase(), buyerEmail] });
  const validate = (promoCode: string) => request(app).post(promoPath).set('Authorization', buyer).send({ promoCode });
  const checkout = (promoCode?: string) => request(app).post(checkoutPath).set('Authorization', buyer)
    .send({ planId: 'individual', promoCode });
  const initial = await list();
  assert.ok(initial.some((promo: { code: string; percentOff: number }) => promo.code === legacyCode && promo.percentOff === 50));
  const legacy = await makeSession(legacyId, legacyEmail, UserRole.TENANT);
  const legacyValidation = await request(app).post(promoPath).set('Authorization', legacy)
    .send({ promoCode: legacyCode }).expect(200);
  assert.equal(legacyValidation.body.data.percentOff, 50);
  await recordImportedPromoRedemption(legacyId, `sub_${randomUUID()}`);
  await request(app).post(promoPath).set('Authorization', legacy)
    .send({ promoCode: legacyCode }).expect(400);
  const created = await create(code).expect(201);
  const promoId = created.body.data.promoCodeId;
  const patch = (data: object) => request(app).patch(`${adminPath}/${promoId}`).set('Authorization', admin).send(data);
  await create(code.toLowerCase()).expect(400);
  assert.deepEqual((await validate(code.toLowerCase()).expect(200)).body.data, { valid: true, percentOff: 25 });
  await patch({ eligibleEmails: ['someone-else@example.test'] }).expect(200);
  await validate(code).expect(400);
  await checkout(code).expect(400);
  await patch({ eligibleEmails: [buyerEmail] }).expect(200);

  const coupons = new Map<string, { id: string; valid: boolean }>();
  const sessions = new Map<string, { id: string; status: string; url: string }>();
  const sessionForms: URLSearchParams[] = [];
  const couponForms: URLSearchParams[] = [];
  let providerStatus = 'incomplete';
  let cancelAtPeriodEnd = false;
  let currentPeriodEnd = Math.floor(Date.now() / 1000) + 86_400;
  const subscriptionMetadata = {
    userId: buyerId, planId: 'individual', seats: '0', reportAllowance: 'cycle', promoCodeId: promoId,
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const form = new URLSearchParams(init?.body as URLSearchParams | undefined);
    if (url === 'https://api.sendgrid.com/v3/mail/send') return new Response(null, { status: 202 });
    const path = new URL(url).pathname;
    if (path.startsWith('/v1/coupons/') && !init?.method) {
      const coupon = coupons.get(path.split('/').at(-1)!);
      return coupon ? Response.json(coupon) : Response.json({}, { status: 404 });
    }
    if (path === '/v1/coupons' && init?.method === 'POST') {
      const coupon = { id: form.get('id')!, valid: true };
      coupons.set(coupon.id, coupon);
      couponForms.push(form);
      return Response.json(coupon);
    }
    if (path === '/v1/checkout/sessions' && init?.method === 'POST') {
      const id = `cs_${randomUUID()}`;
      const session = { id, status: 'open', url: `https://checkout.stripe.test/${id}` };
      sessionForms.push(form);
      sessions.set(id, session);
      return Response.json(session);
    }
    if (path.startsWith('/v1/checkout/sessions/')) {
      const [, , , , id, action] = path.split('/');
      const session = sessions.get(id)!;
      if (action === 'expire') session.status = 'expired';
      return Response.json(session);
    }
    assert.equal(path, `/v1/subscriptions/${subscriptionId}`);
    if (init?.method === 'POST') cancelAtPeriodEnd = form.get('cancel_at_period_end') === 'true';
    return Response.json({ id: subscriptionId, status: providerStatus, current_period_end: currentPeriodEnd,
      cancel_at_period_end: cancelAtPeriodEnd, metadata: subscriptionMetadata });
  });
  const webhook = (type: string, object: object) => {
    const id = `evt_${randomUUID()}`;
    eventIds.push(id);
    const body = JSON.stringify({ id, type, data: { object } });
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', config.stripeWebhookSecret).update(`${timestamp}.${body}`).digest('hex');
    return request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${timestamp},v1=${digest}`).send(body);
  };
  const promo = async () => (await list()).find((row: { promoCodeId: string }) => row.promoCodeId === promoId);

  await checkout().expect(200);
  assert.equal(sessionForms[0].get('discounts[0][coupon]'), null);
  const [first, retry] = await Promise.all([checkout(code).expect(200), checkout(code).expect(200)]);
  assert.equal(first.body.data.checkoutUrl, retry.body.data.checkoutUrl);
  assert.equal(sessionForms.length, 2);
  assert.equal(sessionForms[1].get('line_items[0][price_data][unit_amount]'), '3500');
  assert.equal(sessionForms[1].get('discounts[0][coupon]'), couponForms[0].get('id'));
  assert.equal(couponForms[0].get('percent_off'), '25');
  assert.equal(couponForms[0].get('duration'), 'once');
  assert.equal(couponForms[0].get('max_redemptions'), '1');
  assert.equal((await promo()).redemptionCount, 0);
  await patch({ active: false }).expect(200);
  assert.equal((await promo()).active, false);
  await validate(code).expect(400);
  await checkout(code).expect(400);

  const sessionId = first.body.data.checkoutUrl.split('/').at(-1);
  const session = { id: sessionId, mode: 'subscription', subscription: subscriptionId, payment_status: 'unpaid',
    metadata: { userId: buyerId, promoCodeId: promoId } };
  await webhook('checkout.session.completed', session).expect(200);
  assert.equal((await promo()).redemptionCount, 0);
  providerStatus = 'active';
  const start = currentPeriodEnd - 86_400;
  await webhook('invoice.paid', {
    id: `in_${randomUUID()}`, billing_reason: 'subscription_create', subscription: subscriptionId, amount_paid: 2625, currency: 'gbp',
    lines: { data: [{ type: 'subscription', period: { start, end: currentPeriodEnd } }] },
  }).expect(200);
  await webhook('checkout.session.async_payment_succeeded', { ...session, payment_status: 'paid' }).expect(200);
  assert.equal((await promo()).redemptionCount, 1);
  const renewalStart = currentPeriodEnd;
  currentPeriodEnd += 86_400;
  const renewal = {
    id: `in_${randomUUID()}`, billing_reason: 'subscription_cycle', subscription: subscriptionId, amount_paid: 3500, currency: 'gbp',
    lines: { data: [{ type: 'subscription', period: { start: renewalStart, end: currentPeriodEnd } }] },
  };
  await webhook('invoice.paid', renewal).expect(200);
  await webhook('invoice.paid', renewal).expect(200);
  const periods = await prisma.$queryRaw<Array<{ allowance: number }>>`
    SELECT allowance FROM subscription_report_periods WHERE stripe_invoice_id = ${renewal.id}
  `;
  assert.deepEqual(periods, [{ allowance: 10 }]);
  assert.equal((await promo()).redemptionCount, 1);
  assert.equal(couponForms.length, 1);
  await patch({ active: true }).expect(200);
  for (const action of ['pause', 'resume', 'pause', 'resume']) {
    await request(app).patch('/api/v1/payments/subscription').set('Authorization', buyer).send({ action }).expect(200);
  }
  assert.equal((await promo()).redemptionCount, 1);
  await validate(code).expect(400);
  await webhook('customer.subscription.deleted', {
    id: subscriptionId, status: 'canceled', ended_at: currentPeriodEnd, metadata: subscriptionMetadata,
  }).expect(200);
  await validate(code).expect(400);
  await checkout(code).expect(400);
  assert.equal((await promo()).redemptionCount, 1);
  assert.equal(sessionForms.length, 2);
  assert.ok(await prisma.adminAuditLog.findFirst({ where: { actorUserId: adminId, resourceId: promoId } }));
});
