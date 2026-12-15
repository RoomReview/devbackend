ALTER TABLE billing_subscriptions
  ADD COLUMN paused_at TIMESTAMP(3),
  ADD COLUMN cancel_at TIMESTAMP(3),
  ADD COLUMN ended_at TIMESTAMP(3);

UPDATE billing_subscriptions
SET cancel_at = current_period_end
WHERE cancel_at_period_end AND status IN ('ACTIVE', 'PAST_DUE');
