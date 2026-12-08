ALTER TABLE billing_subscriptions ADD COLUMN cycle_allowance BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX billing_credit_grants_stripe_invoice_id_idx ON billing_credit_grants(stripe_invoice_id);

CREATE TABLE subscription_report_periods (
  subscription_report_period_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  stripe_subscription_id TEXT NOT NULL,
  stripe_invoice_id TEXT NOT NULL UNIQUE,
  period_start TIMESTAMP(3) NOT NULL,
  period_end TIMESTAMP(3) NOT NULL,
  allowance INTEGER NOT NULL CHECK (allowance > 0),
  remaining INTEGER NOT NULL CHECK (remaining >= 0 AND remaining <= allowance),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (stripe_subscription_id, period_start),
  CHECK (period_end > period_start)
);

ALTER TABLE report_credit_consumptions ADD COLUMN subscription_report_period_id UUID
  REFERENCES subscription_report_periods(subscription_report_period_id) ON DELETE SET NULL;
