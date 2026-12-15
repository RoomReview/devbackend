CREATE TABLE subscription_promo_codes (
  promo_code_id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  percent_off INTEGER NOT NULL CHECK (percent_off BETWEEN 1 AND 100),
  eligible_emails TEXT[] NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT true,
  imported BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE subscription_promo_redemptions (
  promo_redemption_id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(user_id) ON DELETE CASCADE,
  promo_code_id UUID NOT NULL REFERENCES subscription_promo_codes(promo_code_id),
  stripe_subscription_id TEXT NOT NULL UNIQUE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX subscription_promo_redemptions_promo_code_id_idx ON subscription_promo_redemptions(promo_code_id);

CREATE TABLE subscription_checkout_attempts (
  checkout_attempt_id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(user_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  promo_code_id UUID REFERENCES subscription_promo_codes(promo_code_id),
  stripe_session_id TEXT UNIQUE,
  expires_at TIMESTAMP(3) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
