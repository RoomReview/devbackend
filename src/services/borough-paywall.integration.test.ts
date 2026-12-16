import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import app from '@/index.ts';
import config from '@config/index.ts';
import prisma from '@config/database.ts';
import { UserRole } from '@/generated/prisma/enums.ts';
import { grantSubscriptionPeriod, saveBillingSubscription } from '@/repositories/billing.repository.ts';
import { generateAccessToken } from '@/utils/jwt.token.ts';
import { processScoreReportJobsOnce } from './score-report.service.ts';

describe('borough report paywall', () => {
  const subscriberId = randomUUID();
  const buyerId = randomUUID();
  const boroughId = randomUUID();
  const boroughPath = `/api/v1/boroughs/${boroughId}/report`;
  const stripeSubscriptionId = `sub_${randomUUID()}`;
  const tokens = new Map<string, string>();
  const auth = (userId: string) => `Bearer ${tokens.get(userId)}`;
  const openReport = (userId: string, payment: 'allowance' | 'purchase') =>
    request(app).post(boroughPath).set('Authorization', auth(userId)).send({ payment });
  const pdfPath = (reportId: string) => `/api/v1/score-reports/${reportId}/pdf`;
  const eventIds: string[] = [];

  before(async () => {
    await prisma.borough.create({
      data: { boroughId, name: boroughId, slug: boroughId, metrics: { healthScore: 70, transportScore: 80 } },
    });
    for (const userId of [subscriberId, buyerId]) {
      const email = `${userId}@example.test`;
      await prisma.user.create({
        data: { userId, email, firstName: 'QA', lastName: 'Buyer', passwordHash: 'test', role: UserRole.TENANT, isActive: true, isEmailVerified: true },
      });
      const accessToken = generateAccessToken({ sub: userId, email, role: UserRole.TENANT });
      await prisma.session.create({
        data: { userId, accessTokenId: accessToken.jti, accessTokenExpiry: new Date(Date.now() + 300_000) },
      });
      tokens.set(userId, accessToken.token);
    }

    const end = new Date(Date.now() + 86_400_000);
    await saveBillingSubscription({
      userId: subscriberId, stripeCustomerId: null, stripeSubscriptionId, status: 'ACTIVE',
      planId: 'individual', seatLimit: 0, cycleAllowance: true, currentPeriodEnd: end, cancelAtPeriodEnd: false,
    });
    assert.equal(await grantSubscriptionPeriod({
      userId: subscriberId, subscriptionId: stripeSubscriptionId, invoiceId: `in_${randomUUID()}`,
      start: new Date(Date.now() - 60_000), end, allowance: 2, isRenewal: false,
    }), true);
  });

  after(async () => {
    for (const eventId of eventIds) {
      await prisma.$executeRaw`DELETE FROM payment_webhook_events WHERE event_id = ${eventId}`;
    }
    await prisma.scoreReport.deleteMany({ where: { boroughId } });
    await prisma.user.deleteMany({ where: { userId: { in: [buyerId, subscriberId] } } });
    await prisma.borough.deleteMany({ where: { boroughId } });
  });

  it('requires authentication and consumes one allowance for concurrent requests and repeat downloads', async () => {
    await request(app).get(boroughPath).expect(401);
    await request(app).get(`${boroughPath}/access`).expect(401);
    await request(app).post(boroughPath).expect(401);
    await request(app).get(boroughPath).set('Authorization', auth(subscriberId)).expect(404);
    const preview = await request(app).post('/api/v1/score-reports/preview').send({ boroughId }).expect(200);
    assert.equal(preview.body.data.overallScore, 76);
    assert.equal(preview.body.data.scoreMethodology.weights.transport, 18);
    assert.equal(preview.body.data.scoreBreakdown.borough.transport, 80);

    const [first, second] = await Promise.all([
      openReport(subscriberId, 'allowance').expect(200),
      openReport(subscriberId, 'allowance').expect(200),
    ]);
    const report = first.body.data;
    assert.equal(report.status, 'READY');
    assert.equal(report.checkoutUrl, null);
    assert.deepEqual(second.body.data, report);
    const access = await request(app).get(`${boroughPath}/access`).set('Authorization', auth(subscriberId)).expect(200);
    assert.deepEqual(access.body.data, { scoreReportId: report.scoreReportId, status: 'READY' });
    assert.equal((await request(app).get(`${boroughPath}/access`).set('Authorization', auth(buyerId)).expect(200)).body.data, null);
    const exhausted = await openReport(buyerId, 'allowance').expect(400);
    assert.equal(exhausted.body.error, 'REPORT_ALLOWANCE_EXHAUSTED');
    assert.deepEqual((await openReport(subscriberId, 'purchase').expect(200)).body.data, report);
    await request(app).get(pdfPath(report.scoreReportId)).set('Authorization', auth(buyerId)).expect(401);
    await request(app).get(boroughPath).set('Authorization', auth(buyerId)).expect(404);
    await request(app).get(boroughPath).set('Authorization', auth(subscriberId)).expect(200).expect('Content-Type', /application\/pdf/);
    await request(app).get(pdfPath(report.scoreReportId)).set('Authorization', auth(subscriberId)).expect(200).expect('Content-Type', /application\/pdf/);
    const snapshot = await request(app).get(`/api/v1/score-reports/${report.scoreReportId}`).set('Authorization', auth(subscriberId)).expect(200);
    assert.equal(snapshot.body.data.overallScore, 76);
    assert.deepEqual(snapshot.body.data.reportData.scoreMethodology, preview.body.data.scoreMethodology);

    const billing = await request(app).get('/api/v1/payments/billing').set('Authorization', auth(subscriberId)).expect(200);
    assert.equal(billing.body.data.cycleReportsRemaining, 1);
    const saved = await request(app).get('/api/v1/score-reports/mine').set('Authorization', auth(subscriberId)).expect(200);
    assert.deepEqual(saved.body.data.reports.map(({ scoreReportId, reportType }: { scoreReportId: string; reportType: string }) =>
      [scoreReportId, reportType]), [[report.scoreReportId, 'borough']]);
  });

  it('reuses a £4.50 checkout and unlocks the PDF only after the matching payment', async (t) => {
    const sessionId = `cs_test_${randomUUID()}`;
    const checkoutUrl = `https://checkout.stripe.test/${sessionId}`;
    assert.ok(config.stripeSecretKey && config.stripeWebhookSecret);
    const stripe = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        assert.equal(url, 'https://api.stripe.com/v1/checkout/sessions');
        const form = init.body as URLSearchParams;
        assert.equal(form.get('line_items[0][price_data][unit_amount]'), '450');
        assert.equal(form.get('line_items[0][price_data][currency]'), 'gbp');
        assert.equal(form.get('metadata[purchaseType]'), 'borough-report');
      } else {
        assert.equal(url, `https://api.stripe.com/v1/checkout/sessions/${sessionId}`);
      }
      return Response.json({ id: sessionId, url: checkoutUrl, status: 'open' });
    });

    await openReport(buyerId, 'allowance').expect(400);
    const first = await openReport(buyerId, 'purchase').expect(200);
    const report = first.body.data;
    assert.equal(report.checkoutUrl, checkoutUrl);
    assert.equal(report.status, 'WAITING');
    assert.deepEqual((await openReport(buyerId, 'purchase').expect(200)).body.data, report);
    await openReport(buyerId, 'allowance').expect(400);
    await request(app).get(boroughPath).set('Authorization', auth(buyerId)).expect(401);

    const settle = (amount: number) => {
      const id = `evt_${randomUUID()}`;
      eventIds.push(id);
      const body = JSON.stringify({
        id, type: 'checkout.session.completed',
        data: { object: { id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: amount, currency: 'gbp', metadata: { purchaseType: 'borough-report' } } },
      });
      const timestamp = Math.floor(Date.now() / 1000);
      const digest = createHmac('sha256', config.stripeWebhookSecret).update(`${timestamp}.${body}`).digest('hex');
      return request(app).post('/api/v1/payments/webhook')
        .set('Content-Type', 'application/json').set('stripe-signature', `t=${timestamp},v1=${digest}`).send(body);
    };
    await settle(449).expect(400);
    await request(app).get(boroughPath).set('Authorization', auth(buyerId)).expect(401);
    await settle(450).expect(200);
    await processScoreReportJobsOnce();
    const repeat = await openReport(buyerId, 'purchase').expect(200);
    assert.deepEqual(repeat.body.data, { scoreReportId: report.scoreReportId, status: 'READY', checkoutUrl: null });
    assert.equal(stripe.mock.calls.filter(({ arguments: args }) => args[1]?.method === 'POST').length, 1);
    await request(app).get(pdfPath(report.scoreReportId)).set('Authorization', auth(buyerId)).expect(200).expect('Content-Type', /application\/pdf/);
  });
});
