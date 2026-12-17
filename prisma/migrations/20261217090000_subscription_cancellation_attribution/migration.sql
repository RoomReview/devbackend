ALTER TABLE billing_subscriptions
  ADD COLUMN cancellation_actor_id UUID,
  ADD COLUMN cancellation_actor_role TEXT CHECK (cancellation_actor_role IN ('customer', 'admin')),
  ADD COLUMN cancellation_scheduled_at TIMESTAMP(3);
