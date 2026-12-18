-- Vendor plans are paid for. Until now signing up, or choosing a tier, made the plan active for 30 days with no
-- payment at all. A new vendor now gets a 14-day trial, and a tier becomes active only once the payment provider
-- confirms the payment.

-- A vendor in their free trial. The vendor profile stays 'active' meanwhile, so it is listed as before.
ALTER TABLE vendor_subscriptions DROP CONSTRAINT vendor_subscriptions_status_check;
ALTER TABLE vendor_subscriptions ADD CONSTRAINT vendor_subscriptions_status_check CHECK (status IN (
  'inactive', 'trialing', 'active', 'grace', 'expired', 'suspended'
));
-- the period end a "your plan ends soon" reminder was sent for, so each period gets one
ALTER TABLE vendor_subscriptions ADD COLUMN reminded_for TIMESTAMPTZ;

-- One row per payment started for a vendor plan. Applied once, when the provider confirms it.
CREATE TABLE vendor_subscription_payments (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  tier         TEXT NOT NULL REFERENCES vendor_subscription_plans(tier),
  reference    TEXT NOT NULL UNIQUE,
  amount       BIGINT NOT NULL CHECK (amount > 0),
  currency     TEXT NOT NULL DEFAULT 'NGN',
  discount_bps INTEGER NOT NULL DEFAULT 0,
  payer_email  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','rejected')),
  provider_ref TEXT UNIQUE, -- the provider's own transaction id: one payment can never be applied twice
  note         TEXT,
  created_by   UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at   TIMESTAMPTZ
);
CREATE INDEX vendor_subscription_payments_tenant_idx
  ON vendor_subscription_payments (tenant_id, created_at DESC);

ALTER TABLE vendor_subscription_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendor_subscription_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vendor_subscription_payments FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON vendor_subscription_payments FOR SELECT TO barakah_platform USING (true);
GRANT SELECT, INSERT, UPDATE ON vendor_subscription_payments TO barakah_app;
GRANT SELECT ON vendor_subscription_payments TO barakah_platform;

-- The background job finds the vendor plans whose period has ended across companies, then updates each
-- company's own rows as that company.
CREATE POLICY worker_scan ON vendor_subscriptions FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON vendor_subscriptions TO barakah_worker;
-- and the payments still waiting for the provider's answer, to check them when its webhook never came
CREATE POLICY worker_scan ON vendor_subscription_payments FOR SELECT TO barakah_worker USING (true);
GRANT SELECT ON vendor_subscription_payments TO barakah_worker;
-- and which companies have a vendor profile, to start the trial of one made before vendor plans were paid for
CREATE POLICY worker_scan ON vendor_profiles FOR SELECT TO barakah_worker USING (true);
GRANT SELECT (tenant_id) ON vendor_profiles TO barakah_worker;
