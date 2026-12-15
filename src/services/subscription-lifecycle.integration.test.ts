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
  const boroughId = randomUUID();
  const subscriptionId = `sub_${randomUUID()}`;
  const subscriptionPath = '/api/v1/payments/subscription';
  const billingPath = '/api/v1/payments/billing';
  const end = new Date(Date.now() + 10 * 86_400_000);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const cancelAt = Date.parse(`${tomorrow}T00:00:00.000Z`) / 1000;
  const eventIds: string[] = [];
  t.after(async () => {
    for (const id of eventIds) await prisma.$executeRaw`DELETE FROM payment_webhook_events WHERE event_id = ${id}`;
    await prisma.scoreReport.deleteMany({ where: { boroughId } });
    await prisma.borough.deleteMany({ where: { boroughId } });
    await prisma.agency.deleteMany({ where: { ownerUserId: userId } });
    await prisma.user.deleteMany({ where: { userId: { in: [userId, memberId] } } });
  });

  const makeSession = async (id: string) => {
    const email = `${id}@example.test`;
    await prisma.user.create({
      data: { userId: id, email, firstName: 'QA', lastName: 'Subscription', passwordHash: 'test', role: UserRole.AGENT, isActive: true, isEmailVerified: true },
    });
    const token = generateAccessToken({ sub: id, email, role: UserRole.AGENT });
    await prisma.session.create({
      data: { userId: id, accessTokenId: token.jti, accessTokenExpiry: new Date(Date.now() + 300_000) },
    });
    return `Bearer ${token.token}`;
  };
  const owner = await makeSession(userId);
  const member = await makeSession(memberId);
  const agency = await prisma.agency.create({ data: { ownerUserId: userId, name: subscriptionId, isVerified: true } });
  await prisma.$executeRaw`
    INSERT INTO user_agency (user_agency_id, user_id, agency_id, is_verified, created_at, updated_at)
    VALUES (${randomUUID()}::uuid, ${memberId}::uuid, ${agency.agencyId}::uuid, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  await prisma.borough.create({ data: { boroughId, name: boroughId, slug: boroughId } });
  await saveBillingSubscription({
    userId, stripeCustomerId: null, stripeSubscriptionId: subscriptionId, status: 'ACTIVE',
    planId: 'professional', seatLimit: 2, cycleAllowance: true, currentPeriodEnd: end, cancelAtPeriodEnd: false,
  });
  assert.equal(await grantSubscriptionPeriod({
    userId, subscriptionId, invoiceId: `in_${randomUUID()}`, start: new Date(Date.now() - 60_000), end, allowance: 3, isRenewal: false,
  }), true);

  let stripe = {
    id: subscriptionId,
    status: 'active',
    items: { data: [{ current_period_end: Math.floor(end.getTime() / 1000) }] },
    metadata: { userId, planId: 'professional', seats: '2', reportAllowance: 'cycle' },
    pause_collection: null as { behavior: string } | null,
    cancel_at: null as number | null,
    cancel_at_period_end: false,
    ended_at: null as number | null,
  };
  const updates: Array<Record<string, string>> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, `https://api.stripe.com/v1/subscriptions/${subscriptionId}`);
    if (init?.method === 'POST') {
      const form = Object.fromEntries(init.body as URLSearchParams);
      updates.push(form);
      if (form['pause_collection[behavior]']) stripe.pause_collection = { behavior: form['pause_collection[behavior]'] };
      if (form.pause_collection === '') stripe.pause_collection = null;
      if ('cancel_at' in form) stripe.cancel_at = form.cancel_at ? Number(form.cancel_at) : null;
      if (form.cancel_at_period_end === 'false') {
        stripe.cancel_at_period_end = false;
        stripe.cancel_at = null;
      }
    }
    return Response.json(stripe);
  });
  const patch = (action: string, date?: string, authorization = owner) =>
    request(app).patch(subscriptionPath).set('Authorization', authorization).send({ action, ...(date ? { date } : {}) });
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
  await patch('pause', undefined, member).expect(404);
  assert.equal((await billing(member)).canManageSubscription, false);
  assert.equal((await team()).seatLimit, 2);
  assert.equal((await billing()).creditsBalance, 3);

  const paused = await Promise.all([patch('pause').expect(200), patch('pause').expect(200)]);
  assert.ok(paused[0].body.data.subscription.pausedAt);
  assert.equal(paused[1].body.data.subscription.pausedAt, paused[0].body.data.subscription.pausedAt);
  assert.deepEqual(updates, [{ 'pause_collection[behavior]': 'void' }]);
  assert.equal((await billing(member)).creditsBalance, 0);
  assert.equal((await team()).seatLimit, 0);
  assert.equal((await team()).members.length, 1);
  await request(app).post('/api/v1/team/invitations').set('Authorization', owner).send({ email: 'new@example.test' }).expect(400);
  const createReport = () => request(app).post('/api/v1/score-reports').set('Authorization', member)
    .send({ boroughId, reportData: { reportType: 'buyer', meta: { overallScore: 72 } } });
  await createReport().expect(400);

  await patch('resume').expect(200);
  assert.equal(updates[1].pause_collection, '');
  assert.equal((await team()).seatLimit, 2);
  await createReport().expect(201);
  assert.equal((await billing(member)).creditsBalance, 2);
  await webhook('customer.subscription.updated', { ...stripe, pause_collection: { behavior: 'void' } }).expect(200);
  assert.equal((await billing()).subscription.pausedAt, null);

  await patch('scheduleCancellation', '2020-01-01').expect(400);
  await patch('scheduleCancellation', '2030-02-30').expect(400);
  const scheduled = await patch('scheduleCancellation', tomorrow).expect(200);
  assert.equal(scheduled.body.data.subscription.cancelAt, new Date(cancelAt * 1000).toISOString());
  assert.equal(scheduled.body.data.creditsBalance, 2);
  assert.deepEqual(updates[2], { cancel_at: String(cancelAt), proration_behavior: 'none' });
  await patch('undoCancellation').expect(200);
  assert.equal((await billing()).subscription.cancelAt, null);

  stripe.cancel_at_period_end = true;
  await webhook('customer.subscription.updated').expect(200);
  assert.equal((await billing()).subscription.cancelAtPeriodEnd, true);
  await patch('undoCancellation').expect(200);
  assert.equal(updates.at(-1)?.cancel_at_period_end, 'false');

  stripe = { ...stripe, status: 'canceled', ended_at: Math.floor(Date.now() / 1000) };
  await webhook('customer.subscription.deleted').expect(200);
  const ended = await billing();
  assert.equal(ended.subscription.status, 'CANCELED');
  assert.ok(ended.subscription.endedAt);
  assert.equal(ended.canManageSubscription, false);
  assert.equal(ended.creditsBalance, 0);
});
