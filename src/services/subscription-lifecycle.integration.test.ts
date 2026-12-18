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
  const admin = await makeSession(adminId, UserRole.ADMIN, 'roomrevievsuperpuperadmin@roomreview.co.uk');
  const agency = await prisma.agency.create({ data: { ownerUserId: userId, name: subscriptionId, isVerified: true } });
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
    collection_method: 'charge_automatically',
    items: { data: [{ id: 'si_lifecycle', quantity: 1, current_period_start: Math.floor(Date.now() / 1000) - 3600,
      current_period_end: Math.floor(end.getTime() / 1000),
      price: { currency: 'gbp', recurring: { interval: 'month', interval_count: 1 } } }] },
    metadata: { userId, planId: 'professional', seats: '2', reportAllowance: 'cycle' } as Record<string, string>,
    pause_collection: null as { behavior: string } | null,
    cancel_at: null as number | null,
    cancel_at_period_end: false,
    ended_at: null as number | null,
    schedule: null as string | null,
  };
  const scheduleId = 'sub_sched_lifecycle';
  const phase = { start_date: Math.floor(Date.now() / 1000) - 3600,
    end_date: stripe.items.data[0].current_period_end, items: [{ price: 'price_professional' }] };
  let scheduledMetadata: Record<string, string> | null = null;
  let rejectSchedule = true;
  const stripeSchedule = () => ({ id: scheduleId, current_phase: phase,
    metadata: scheduledMetadata ? { roomReviewUpgrade: 'true' } : {},
    phases: scheduledMetadata ? [phase, { start_date: phase.end_date, metadata: scheduledMetadata }] : [phase],
  });
  const updates: Array<Record<string, string>> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/prices?')) {
      const lookupKey = new URL(url).searchParams.get('lookup_keys[]')!;
      return Response.json({ data: [{ id: `price_${lookupKey}`, currency: 'gbp', unit_amount: Number(lookupKey.split('_').at(-1)),
        recurring: { interval: 'month', interval_count: 1 } }] });
    }
    if (url.endsWith('/invoices/create_preview')) {
      return Response.json({ currency: 'gbp', amount_due: 14900 });
    }
    if (url.endsWith('/subscription_schedules') && init?.method === 'POST') {
      assert.equal(stripe.cancel_at_period_end, false);
      stripe.schedule = scheduleId;
      return Response.json(stripeSchedule());
    }
    if (url.endsWith(`/subscription_schedules/${scheduleId}/release`)) {
      stripe.schedule = null;
      scheduledMetadata = null;
      return Response.json({ id: scheduleId });
    }
    if (url.endsWith(`/subscription_schedules/${scheduleId}`)) {
      if (init?.method === 'POST') {
        if (rejectSchedule) return Response.json({ error: { message: 'Test schedule error' } }, { status: 400 });
        scheduledMetadata = {};
        for (const [key, value] of new URLSearchParams(init.body as URLSearchParams)) {
          const name = /^phases\[1\]\[metadata\]\[(.+)\]$/.exec(key)?.[1];
          if (name) scheduledMetadata[name] = value;
        }
      }
      return Response.json(stripeSchedule());
    }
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
      if (form.billing_cycle_anchor === 'now') {
        assert.equal(form.cancel_at_period_end, 'false');
        assert.equal(form.payment_behavior, 'error_if_incomplete');
        return Response.json({ error: { message: 'Test card declined' } }, { status: 402 });
      }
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
  const webhook = (type: string, object: object = stripe, id = `evt_${randomUUID()}`) => {
    eventIds.push(id);
    const body = JSON.stringify({ id, type, data: { object } });
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', config.stripeWebhookSecret).update(`${timestamp}.${body}`).digest('hex');
    return request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${timestamp},v1=${digest}`).send(body);
  };

  const pending = await prisma.agencyInvitation.create({ data: {
    agencyId: agency.agencyId, email: 'invited@example.test', expiresAt: end,
    tokenHash: createHmac('sha256', userId).update('invitation').digest('hex'),
  } });
  const previewDowngrade = () => request(app).post(`${subscriptionPath}/upgrade/preview`).set('Authorization', owner)
    .send({ planId: 'individual', timing: 'renewal' });
  const blocked = await previewDowngrade().expect(400);
  assert.match(blocked.body.message, /Remove team members or revoke pending invitations/);
  await prisma.agencyInvitation.delete({ where: { agencyInvitationId: pending.agencyInvitationId } });
  assert.equal((await previewDowngrade().expect(200)).body.data.direction, 'downgrade');
  await prisma.$executeRaw`
    INSERT INTO user_agency (user_agency_id, user_id, agency_id, is_verified, created_at, updated_at)
    VALUES (${randomUUID()}::uuid, ${memberId}::uuid, ${agency.agencyId}::uuid, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;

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

  stripe.cancel_at_period_end = true;
  stripe.cancel_at = phase.end_date;
  await webhook('customer.subscription.updated').expect(200);
  const immediate = await request(app).post(`${subscriptionPath}/upgrade/preview`).set('Authorization', owner)
    .send({ planId: 'small-team', timing: 'now' }).expect(200);
  assert.equal(immediate.body.data.resumesRenewal, true);
  const { prorationDate } = immediate.body.data;
  await request(app).post(`${subscriptionPath}/upgrade`).set('Authorization', owner)
    .send({ planId: 'small-team', amount: 14900, effectiveAt: phase.end_date, timing: 'now',
      dueNow: 14900, prorationDate, resumesRenewal: true }).expect(400);
  assert.equal(stripe.cancel_at_period_end, true);
  const preview = await request(app).post(`${subscriptionPath}/upgrade/preview`).set('Authorization', owner)
    .send({ planId: 'small-team', timing: 'renewal' }).expect(200);
  const { planId, amount, effectiveAt, timing, dueNow, resumesRenewal } = preview.body.data;
  assert.equal(resumesRenewal, true);
  assert.equal(dueNow, 0);
  assert.equal(stripe.cancel_at_period_end, true);
  const switchPlan = () => request(app).post(`${subscriptionPath}/upgrade`).set('Authorization', owner)
    .send({ planId, amount, effectiveAt, timing, dueNow, resumesRenewal });
  await switchPlan().expect(500);
  assert.equal(stripe.cancel_at_period_end, true);
  assert.equal(stripe.schedule, null);
  rejectSchedule = false;
  const switched = await switchPlan().expect(200);
  assert.equal(switched.body.data.scheduled, true);
  assert.equal(stripe.cancel_at_period_end, false);
  const renewed = await billing();
  assert.equal(renewed.subscription.cancelAt, null);
  assert.equal(renewed.scheduledChange.planId, 'small-team');
  assert.equal(renewed.creditsBalance, 2);

  const replacement = (await request(app).post(`${subscriptionPath}/upgrade/preview`).set('Authorization', owner)
    .send({ planId: 'branch', timing: 'renewal' }).expect(200)).body.data;
  assert.equal(replacement.replacesScheduledChange, true);
  await request(app).post(`${subscriptionPath}/upgrade`).set('Authorization', owner)
    .send({ planId: replacement.planId, amount: replacement.amount, effectiveAt: replacement.effectiveAt,
      timing: replacement.timing, dueNow: replacement.dueNow, resumesRenewal: replacement.resumesRenewal }).expect(200);
  assert.equal((await billing()).scheduledChange.planId, 'branch');
  await patch('keep-current-plan').expect(200);
  assert.equal((await billing()).scheduledChange, null);
  assert.equal((await billing()).creditsBalance, 2);

  const paymentFailedInvoice = { id: `in_${randomUUID()}`, subscription: subscriptionId, billing_reason: 'subscription_cycle' };
  stripe.status = 'past_due';
  await webhook('invoice.payment_failed', paymentFailedInvoice).expect(200);
  assert.equal((await billing()).subscription.status, 'PAST_DUE');
  assert.equal((await billing()).creditsBalance, 2);
  const [failedGrant] = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*) FROM subscription_report_periods WHERE stripe_invoice_id = ${paymentFailedInvoice.id}
  `;
  assert.equal(failedGrant.count, 0n);
  stripe.status = 'active';
  await webhook('customer.subscription.updated').expect(200);

  for (let index = 0; index < 3; index++) await patch('resume').expect(200);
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
