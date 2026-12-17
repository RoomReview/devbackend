import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import request from 'supertest';
import app from '@/index.ts';
import config from '@config/index.ts';
import prisma from '@config/database.ts';
import { UserRole } from '@/generated/prisma/enums.ts';
import { grantSubscriptionPeriod, saveBillingSubscription } from '@/repositories/billing.repository.ts';
import { generateAccessToken } from '@/utils/jwt.token.ts';

it('manages the owner subscription, restores benefits and reconciles Stripe changes', async (t) => {
  const userId = randomUUID();
  const memberId = randomUUID();
  const adminId = randomUUID();
  const stripeCustomerId = 'cus_subscription_lifecycle';
  const stripeCardSession = 'cs_test_lifecyclecard';
  const boroughId = randomUUID();
  const subscriptionId = `sub_${randomUUID()}`;
  const subscriptionPath = '/api/v1/payments/subscription';
  const billingPath = '/api/v1/payments/billing';
  const end = new Date(Date.now() + 10 * 86_400_000);
  const eventIds: string[] = [];
  t.after(async () => {
    for (const id of eventIds) await prisma.$executeRaw`DELETE FROM payment_webhook_events WHERE event_id = ${id}`;
    await prisma.scoreReport.deleteMany({ where: { boroughId } });
    await prisma.borough.deleteMany({ where: { boroughId } });
    await prisma.agency.deleteMany({ where: { ownerUserId: userId } });
    await prisma.user.deleteMany({ where: { userId: { in: [userId, memberId, adminId] } } });
  });

  const makeSession = async (id: string, role: UserRole = UserRole.AGENT, email = `${id}@example.test`) => {
    await prisma.user.create({
      data: { userId: id, email, firstName: 'QA', lastName: 'Subscription', passwordHash: 'test', role, isActive: true, isEmailVerified: true },
    });
    const token = generateAccessToken({ sub: id, email, role });
    await prisma.session.create({
      data: { userId: id, accessTokenId: token.jti, accessTokenExpiry: new Date(Date.now() + 300_000) },
    });
    return `Bearer ${token.token}`;
  };
  const owner = await makeSession(userId);
  const member = await makeSession(memberId);
  const admin = await makeSession(adminId, UserRole.ADMIN, 'yuliia@roomreview.co.uk');
  const agency = await prisma.agency.create({ data: { ownerUserId: userId, name: subscriptionId, isVerified: true } });
  await prisma.$executeRaw`
    INSERT INTO user_agency (user_agency_id, user_id, agency_id, is_verified, created_at, updated_at)
    VALUES (${randomUUID()}::uuid, ${memberId}::uuid, ${agency.agencyId}::uuid, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  await prisma.borough.create({ data: { boroughId, name: boroughId, slug: boroughId } });
  await saveBillingSubscription({
    userId, stripeCustomerId, stripeSubscriptionId: subscriptionId, status: 'ACTIVE',
    planId: 'professional', seatLimit: 2, cycleAllowance: true, currentPeriodEnd: end, cancelAtPeriodEnd: false,
  });
  assert.equal(await grantSubscriptionPeriod({
    userId, subscriptionId, invoiceId: `in_${randomUUID()}`, start: new Date(Date.now() - 60_000), end, allowance: 3, isRenewal: false,
  }), true);

  let stripe = {
    id: subscriptionId,
    status: 'active',
    items: { data: [{ current_period_end: Math.floor(end.getTime() / 1000) }] },
    metadata: { userId, planId: 'professional', seats: '2', reportAllowance: 'cycle' } as Record<string, string>,
    pause_collection: null as { behavior: string } | null,
    cancel_at: null as number | null,
    cancel_at_period_end: false,
    ended_at: null as number | null,
  };
  const updates: Array<Record<string, string>> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/checkout/sessions') && init?.method === 'POST') {
      const form = new URLSearchParams(init.body as URLSearchParams);
      assert.equal(form.get('mode'), 'setup');
      assert.equal(form.get('customer'), stripeCustomerId);
      return Response.json({ url: 'https://checkout.stripe.com/c/pay/test-card' });
    }
    if (url.endsWith(`/checkout/sessions/${stripeCardSession}`)) {
      return Response.json({
        id: stripeCardSession, status: 'complete', mode: 'setup', customer: stripeCustomerId,
        created: 1234567890, setup_intent: 'seti_lifecycle', metadata: { userId, subscriptionId },
      });
    }
    if (url.endsWith('/setup_intents/seti_lifecycle')) {
      return Response.json({ status: 'succeeded', customer: stripeCustomerId, payment_method: 'pm_new_card' });
    }
    assert.equal(url, `https://api.stripe.com/v1/subscriptions/${subscriptionId}`);
    if (init?.method === 'DELETE') {
      stripe = { ...stripe, status: 'canceled', ended_at: Math.floor(Date.now() / 1000), cancel_at: null, cancel_at_period_end: false };
    }
    if (init?.method === 'POST') {
      const form = Object.fromEntries(init.body as URLSearchParams);
      updates.push(form);
      for (const [key, value] of Object.entries(form)) {
        const name = /^metadata\[(.+)\]$/.exec(key)?.[1];
        if (name && value) stripe.metadata[name] = value;
        if (name && !value) delete stripe.metadata[name];
      }
      if (form['pause_collection[behavior]']) stripe.pause_collection = { behavior: form['pause_collection[behavior]'] };
      if (form.pause_collection === '') stripe.pause_collection = null;
      if ('cancel_at' in form) stripe.cancel_at = form.cancel_at ? Number(form.cancel_at) : null;
      if (form.cancel_at_period_end !== undefined) {
        stripe.cancel_at_period_end = form.cancel_at_period_end === 'true';
        stripe.cancel_at = stripe.cancel_at_period_end ? stripe.items.data[0].current_period_end : null;
      }
    }
    return Response.json(stripe);
  });
  const patch = (action: string, authorization = owner) =>
    request(app).patch(subscriptionPath).set('Authorization', authorization).send({ action });
  const billing = async (authorization = owner) =>
    (await request(app).get(billingPath).set('Authorization', authorization).expect(200)).body.data;
  const team = async () => (await request(app).get('/api/v1/team').set('Authorization', owner).expect(200)).body.data;
  const webhook = (type: string, object = stripe) => {
    const id = `evt_${randomUUID()}`;
    eventIds.push(id);
    const body = JSON.stringify({ id, type, data: { object } });
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', config.stripeWebhookSecret).update(`${timestamp}.${body}`).digest('hex');
    return request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${timestamp},v1=${digest}`).send(body);
  };

  await request(app).patch(subscriptionPath).send({ action: 'pause' }).expect(401);
  await patch('pause', member).expect(404);
  assert.equal((await billing(member)).canManageSubscription, false);
  assert.equal((await team()).seatLimit, 2);
  assert.equal((await billing()).creditsBalance, 3);

  const paused = await Promise.all([patch('pause').expect(200), patch('pause').expect(200)]);
  assert.equal(paused[0].body.data.subscription.cancelAtPeriodEnd, true);
  assert.equal(paused[1].body.data.subscription.cancelAt, new Date(stripe.cancel_at! * 1000).toISOString());
  assert.equal(updates.length, 1);
  assert.equal(updates[0].cancel_at_period_end, 'true');
  assert.equal(updates[0]['metadata[roomReviewCancellationActor]'], userId);
  assert.ok(Number(updates[0]['metadata[roomReviewCancellationScheduledAt]']) > 0);
  assert.equal((await billing(member)).creditsBalance, 3);
  assert.equal((await team()).seatLimit, 2);
  assert.equal((await team()).members.length, 1);
  const createReport = () => request(app).post('/api/v1/score-reports').set('Authorization', member)
    .send({ boroughId, reportData: { reportType: 'buyer', meta: { overallScore: 72 } } });
  await createReport().expect(201);
  assert.equal((await billing(member)).creditsBalance, 2);

  await patch('resume').expect(200);
  assert.equal(updates[1].cancel_at_period_end, 'false');
  assert.equal(stripe.metadata.roomReviewCancellationActor, undefined);
  assert.equal((await team()).seatLimit, 2);
  assert.equal((await billing(member)).creditsBalance, 2);
  await webhook('customer.subscription.updated', { ...stripe, cancel_at_period_end: true }).expect(200);
  assert.equal((await billing()).subscription.cancelAt, null);

  stripe.pause_collection = { behavior: 'void' };
  await webhook('customer.subscription.updated').expect(200);
  await patch('resume').expect(200);
  assert.equal(updates.at(-1)?.pause_collection, '');
  const createCard = await request(app).post(`${subscriptionPath}/card`).set('Authorization', owner).expect(200);
  assert.match(createCard.body.data.url, /^https:\/\/checkout\.stripe\.com/);
  const confirmCard = () => request(app).post(`${subscriptionPath}/card/confirm`)
    .set('Authorization', owner).send({ sessionId: stripeCardSession }).expect(200);
  await confirmCard();
  assert.equal(updates.at(-1)?.default_payment_method, 'pm_new_card');
  const updateCount = updates.length;
  await confirmCard();
  assert.equal(updates.length, updateCount);

  for (let index = 0; index < 8; index++) await patch('resume').expect(200);
  await patch('resume').expect(429);

  await request(app).post(`/api/v1/admin/users/${userId}/cancel-subscription`).set('Authorization', admin).expect(200);
  assert.equal(stripe.metadata.roomReviewCancellationActor, adminId);
  assert.equal((await billing()).creditsBalance, 2);
  const users = await request(app).get('/api/v1/admin/users').set('Authorization', admin).expect(200);
  const listedUser = users.body.data.find((row: { userId: string }) => row.userId === userId);
  assert.equal(listedUser.subscription.cancellationActor.role, 'admin');
  assert.ok(listedUser.subscription.cancellationScheduledAt);
  await request(app).patch(`/api/v1/admin/users/${userId}/ban`).set('Authorization', admin).send({ isActive: false }).expect(200);
  assert.equal(stripe.status, 'canceled');
  await webhook('customer.subscription.deleted').expect(200);
  const [ended] = await prisma.$queryRaw<Array<{ status: string; endedAt: Date | null }>>`
    SELECT status::text, ended_at AS "endedAt" FROM billing_subscriptions WHERE user_id = ${userId}::uuid
  `;
  assert.equal(ended.status, 'CANCELED');
  assert.ok(ended.endedAt);
  assert.equal((await billing(member)).creditsBalance, 0);
  await request(app).get(billingPath).set('Authorization', owner).expect(401);
});
