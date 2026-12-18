import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import request from 'supertest';

type StripeObject = { id: string; livemode?: boolean };
type StripeInvoice = StripeObject & { status: string; amount_paid: number; billing_reason: string };
type StripeSubscription = StripeObject & {
  status: string;
  latest_invoice: string;
  items: { data: Array<{ current_period_end: number }> };
};
type StripeEvent = StripeObject & { type: string; data: { object: StripeObject } };
type StripeCharge = StripeObject & { amount_captured: number; amount_refunded: number };

it('settles real Sandbox payments and reconciles a plan change and renewal in RoomReview', { timeout: 180_000 }, async (t) => {
  const key = process.env.STRIPE_SANDBOX_SECRET_KEY;
  const accountId = process.env.STRIPE_SANDBOX_ACCOUNT_ID;
  assert.match(key ?? '', /^sk_test_/);
  assert.match(accountId ?? '', /^acct_[A-Za-z0-9]+$/);
  const databaseUrl = new URL(process.env.STRIPE_SANDBOX_DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname));
  assert.match(databaseUrl.pathname, /^\/roomreview_[a-z0-9_]*test[a-z0-9_]*$/);
  const frontendUrl = process.env.STRIPE_SANDBOX_FRONTEND_URL && new URL(process.env.STRIPE_SANDBOX_FRONTEND_URL);
  if (frontendUrl) {
    assert.equal(frontendUrl.protocol, 'http:');
    assert.equal(frontendUrl.hostname, '127.0.0.1');
  }

  async function stripe<T>(path: string, method = 'GET', body?: Record<string, string>): Promise<T> {
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2025-06-30.basil', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body && new URLSearchParams(body),
    });
    const data = await response.json();
    assert.ok(response.ok, `${method} ${path.split('?')[0]}: ${response.status} ${data.error?.message ?? ''}`);
    assert.notEqual(data.livemode, true);
    return data as T;
  }

  const account = await stripe<StripeObject>('account');
  assert.equal(account.id, accountId);
  const prices = new Map<string, string>();
  for (const [plan, amount] of [['individual', 3500], ['professional', 7500], ['small-team', 14900], ['branch', 24900]] as const) {
    const lookup = new URLSearchParams({ 'lookup_keys[]': `roomreview_${plan}_gbp_month_${amount}`, active: 'true' });
    const { data } = await stripe<{ data: Array<StripeObject & {
      unit_amount: number; currency: string; recurring?: { interval: string; interval_count: number };
    }> }>(`prices?${lookup}`);
    const price = data.find((entry) => entry.unit_amount === amount && entry.currency === 'gbp'
      && entry.recurring?.interval === 'month' && entry.recurring.interval_count === 1);
    assert.ok(price, `Sandbox is missing the active RoomReview price for ${plan}`);
    prices.set(plan, price.id);
  }

  const secret = `whsec_${randomBytes(32).toString('hex')}`;
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: databaseUrl.href, STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: secret,
    SENDGRID_API_KEY: 'sandbox-suite-email-stub', SENDGRID_SANDBOX_MODE: 'true', EMAIL_FROM: 'sandbox@example.test',
    STRIPE_FIRST_MONTH_PROMO_CODE: '',
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (input === 'https://api.sendgrid.com/v3/mail/send') return Promise.resolve(new Response(null, { status: 202 }));
    return realFetch(input, init);
  });
  const { default: app } = await import('@/index.ts');
  const { default: prisma } = await import('@config/database.ts');
  const { generateAccessToken } = await import('@/utils/jwt.token.ts');
  const { UserRole } = await import('@/generated/prisma/enums.ts');
  const userId = randomUUID();
  const email = `feat001-${userId}@example.test`;
  const eventIds = new Set<string>();
  let clockId: string | undefined;
  let customerId: string | undefined;
  let couponId: string | undefined;
  let standaloneCharge: string | undefined;
  t.after(async () => {
    try {
      const charges = customerId ? (await stripe<{ data: StripeCharge[] }>(`charges?customer=${customerId}`)).data : [];
      if (standaloneCharge) charges.push(await stripe<StripeCharge>(`charges/${standaloneCharge}`));
      const refunds = await Promise.allSettled(charges.filter((charge) => charge.amount_captured > charge.amount_refunded)
        .map((charge) => stripe('refunds', 'POST', { charge: charge.id })));
      const cleanup = await Promise.allSettled([
        ...(clockId ? [stripe(`test_helpers/test_clocks/${clockId}`, 'DELETE')] : []),
        ...(couponId ? [stripe(`coupons/${couponId}`, 'DELETE')] : []),
      ]);
      for (const result of [...refunds, ...cleanup]) {
        if (result.status === 'rejected') assert.fail(String(result.reason));
      }
    } finally {
      try {
        for (const id of eventIds) await prisma.paymentWebhookEvent.deleteMany({ where: { eventId: id } });
        await prisma.user.deleteMany({ where: { userId } });
      } finally {
        await prisma.$disconnect();
      }
    }
  });

  async function waitFor<T>(fetchValue: () => Promise<T | undefined>, label: string): Promise<T> {
    const deadline = Date.now() + 60_000;
    do {
      const result = await fetchValue();
      if (result !== undefined) return result;
      await delay(1000);
    } while (Date.now() < deadline);
    return assert.fail(`Timed out waiting for ${label}`);
  }

  async function invoiceEvent(type: string, invoiceId: string) {
    return waitFor(async () => {
      const { data } = await stripe<{ data: StripeEvent[] }>(`events?type=${type}&limit=100`);
      return data.find((event) => event.data.object.id === invoiceId);
    }, `${type} for ${invoiceId}`);
  }

  async function moveClock(id: string, frozenTime: number) {
    await stripe(`test_helpers/test_clocks/${id}/advance`, 'POST', { frozen_time: String(frozenTime) });
    await waitFor(async () => {
      const clock = await stripe<StripeObject & { status: string }>(`test_helpers/test_clocks/${id}`);
      return clock.status === 'ready' ? clock : undefined;
    }, 'Stripe test clock to finish advancing');
  }

  function deliver(event: StripeEvent) {
    assert.equal(event.livemode, false);
    eventIds.add(event.id);
    const body = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    return request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${timestamp},v1=${signature}`).send(body).expect(200);
  }

  const paid = await stripe<StripeObject & { status: string; amount_received: number; latest_charge: string }>('payment_intents', 'POST', {
    amount: '450', currency: 'gbp', payment_method: 'pm_card_visa', confirm: 'true',
    'payment_method_types[]': 'card', 'metadata[suite]': userId,
  });
  standaloneCharge = paid.latest_charge;
  assert.equal(paid.status, 'succeeded');
  assert.equal(paid.amount_received, 450);

  await prisma.user.create({ data: {
    userId, email, firstName: 'Stripe', lastName: 'Sandbox', passwordHash: 'test',
    role: UserRole.AGENT, isActive: true, isEmailVerified: true,
  } });
  const token = generateAccessToken({ sub: userId, email, role: UserRole.AGENT });
  await prisma.session.create({ data: { userId, accessTokenId: token.jti, accessTokenExpiry: new Date(Date.now() + 300_000) } });
  const authorization = `Bearer ${token.token}`;
  const subscriptionPath = '/api/v1/payments/subscription';
  const billing = async () => (await request(app).get('/api/v1/payments/billing').set('Authorization', authorization).expect(200)).body.data;
  let page: Page | undefined;
  if (frontendUrl) {
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
    await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
    t.after(() => browser.close());
    page = await browser.newPage();
    await page.addInitScript((accessToken) => localStorage.setItem('rr_access_token', accessToken), token.token);
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== frontendUrl.origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const response = await route.fetch({ url: `http://127.0.0.1:${address.port}${url.pathname}${url.search}` });
      await route.fulfill({ response });
    });
  }
  async function switchPlan(planId: 'small-team' | 'professional' | 'branch', timing: 'now' | 'renewal') {
    const name = { 'small-team': 'Small Team', professional: 'Professional Agent', branch: 'Branch' }[planId];
    const direction = planId === 'professional' ? 'downgrade' : 'upgrade';
    const due = timing === 'renewal' ? 0 : planId === 'professional' ? 7500 : 14900;
    if (page && frontendUrl) {
      await page.goto(new URL('/pricing', frontendUrl).href);
      await page.getByRole('button', { name: `Switch to ${name}` }).click();
      if (timing === 'now') await page.getByRole('radio', { name: new RegExp(`${direction} now`, 'i') }).click();
      await page.getByText(timing === 'now' ? `Due now: £${due / 100}` : /^No charge today/).waitFor();
      await page.getByRole('button', { name: `Confirm ${direction}` }).click();
      await page.getByRole('heading', { name: timing === 'now' ? 'Plan changed' : 'Plan change scheduled' }).waitFor();
      return;
    }
    const { body: { data: quote } } = await request(app).post(`${subscriptionPath}/upgrade/preview`)
      .set('Authorization', authorization).send({ planId, timing }).expect(200);
    const { amount, effectiveAt, dueNow, prorationDate, resumesRenewal } = quote;
    const result = (await request(app).post(`${subscriptionPath}/upgrade`).set('Authorization', authorization)
      .send({ planId, amount, effectiveAt, timing, dueNow, prorationDate, resumesRenewal }).expect(200)).body.data;
    assert.equal(result.dueNow, due);
    assert.equal(timing === 'now' ? result.applied : result.scheduled, true);
  }

  clockId = (await stripe<StripeObject>('test_helpers/test_clocks', 'POST', {
    frozen_time: String(Math.floor(Date.now() / 1000) - 120), name: `FEAT-001 ${userId}`,
  })).id;
  customerId = (await stripe<StripeObject>('customers', 'POST', {
    email, test_clock: clockId, payment_method: 'pm_card_visa', 'invoice_settings[default_payment_method]': 'pm_card_visa',
  })).id;
  couponId = (await stripe<StripeObject>('coupons', 'POST', {
    duration: 'once', percent_off: '25', name: 'FEAT-001 first payment', 'metadata[suite]': userId,
  })).id;
  const initial = await stripe<StripeSubscription>('subscriptions', 'POST', {
    customer: customerId, 'items[0][price]': prices.get('individual')!, 'discounts[0][coupon]': couponId,
    'billing_mode[type]': 'classic', 'metadata[userId]': userId, 'metadata[planId]': 'individual',
    'metadata[reportAllowance]': 'cycle', 'metadata[seats]': '0',
  });
  assert.equal(initial.status, 'active');
  assert.equal((await stripe<StripeInvoice>(`invoices/${initial.latest_invoice}`)).amount_paid, 2625);
  await deliver(await invoiceEvent('invoice.paid', initial.latest_invoice));
  assert.equal((await billing()).cycleReportsRemaining, 10);
  await moveClock(clockId, Math.floor(Date.now() / 1000) - 30);
  if (page && frontendUrl) {
    await page.goto(new URL('/account', frontendUrl).href);
    await page.getByRole('button', { name: 'Pause subscription' }).click();
    await page.getByRole('button', { name: 'Pause renewal' }).click();
    await page.getByText('Renewal paused', { exact: true }).waitFor();
  } else {
    await request(app).patch(subscriptionPath).set('Authorization', authorization).send({ action: 'pause' }).expect(200);
  }
  assert.equal((await billing()).subscription.cancelAtPeriodEnd, true);

  await switchPlan('small-team', 'now');
  const state = await billing();
  assert.equal(state.subscription.cancelAtPeriodEnd, false);
  assert.equal(state.subscription.planId, 'small-team');
  assert.equal(state.cycleReportsRemaining, 50);
  const upgraded = await stripe<StripeSubscription>(`subscriptions/${initial.id}`);
  const upgradeInvoice = await stripe<StripeInvoice>(`invoices/${upgraded.latest_invoice}`);
  assert.equal(upgradeInvoice.status, 'paid');
  assert.equal(upgradeInvoice.amount_paid, 14900);

  await moveClock(clockId, Math.floor(Date.now() / 1000) - 5);
  await switchPlan('professional', 'now');
  assert.equal((await billing()).cycleReportsRemaining, 25);
  const downgraded = await stripe<StripeSubscription>(`subscriptions/${initial.id}`);
  const downgradeInvoice = await stripe<StripeInvoice>(`invoices/${downgraded.latest_invoice}`);
  assert.equal(downgradeInvoice.status, 'paid');
  assert.equal(downgradeInvoice.amount_paid, 7500);
  const [previousGrant] = await prisma.$queryRaw<Array<{ remaining: number }>>`
    SELECT remaining FROM subscription_report_periods WHERE stripe_invoice_id = ${upgradeInvoice.id}
  `;
  assert.equal(previousGrant.remaining, 0);

  await switchPlan('branch', 'renewal');
  assert.equal((await billing()).scheduledChange.planId, 'branch');
  await moveClock(clockId, downgraded.items.data[0].current_period_end + 86_400);
  const renewal = await waitFor(async () => {
    const subscription = await stripe<StripeSubscription>(`subscriptions/${initial.id}`);
    if (subscription.latest_invoice === downgraded.latest_invoice) return;
    const invoice = await stripe<StripeInvoice>(`invoices/${subscription.latest_invoice}`);
    return invoice.status === 'paid' ? invoice : undefined;
  }, 'paid renewal invoice');
  assert.equal(renewal.billing_reason, 'subscription_cycle');
  assert.equal(renewal.amount_paid, 24900);
  const event = await invoiceEvent('invoice.paid', renewal.id);
  await deliver(event);
  assert.equal((await deliver(event)).body.duplicate, true);
  assert.equal((await billing()).subscription.planId, 'branch');
  if (page && frontendUrl) {
    await page.goto(new URL('/pricing', frontendUrl).href);
    await page.getByRole('region', { name: 'Branch', exact: true }).getByText('Current plan').waitFor();
  }
  const grants = await prisma.$queryRaw<Array<{ allowance: number; remaining: number }>>`
    SELECT allowance, remaining FROM subscription_report_periods WHERE stripe_invoice_id = ${renewal.id}
  `;
  assert.deepEqual(grants, [{ allowance: 100, remaining: 100 }]);

  const declinedCard = await stripe<StripeObject>('payment_methods/pm_card_chargeCustomerFail/attach', 'POST', { customer: customerId });
  await stripe(`customers/${customerId}`, 'POST', { 'invoice_settings[default_payment_method]': declinedCard.id });
  const branch = await stripe<StripeSubscription>(`subscriptions/${initial.id}`, 'POST', { default_payment_method: declinedCard.id });
  await moveClock(clockId, branch.items.data[0].current_period_end + 86_400);
  const afterDecline = await stripe<StripeSubscription>(`subscriptions/${initial.id}`);
  assert.equal(afterDecline.status, 'past_due');
  const declinedInvoice = await stripe<StripeInvoice>(`invoices/${afterDecline.latest_invoice}`);
  assert.equal(declinedInvoice.billing_reason, 'subscription_cycle');
  assert.equal(declinedInvoice.amount_paid, 0);
  await deliver(await invoiceEvent('invoice.payment_failed', declinedInvoice.id));
  assert.equal((await billing()).subscription.status, 'PAST_DUE');
  const failedGrants = await prisma.$queryRaw<Array<{ allowance: number }>>`
    SELECT allowance FROM subscription_report_periods WHERE stripe_invoice_id = ${declinedInvoice.id}
  `;
  assert.deepEqual(failedGrants, []);
});
