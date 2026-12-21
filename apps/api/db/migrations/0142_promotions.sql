-- Promotions: codes staff create in the Admin Console (Promotions) that a business enters when it pays for a plan.
-- A code gives a percentage off, a fixed amount off, or free time added to the period paid for (for example pay for
-- a year, get three months free). It can be limited to some plans or billing periods, to new or existing customers,
-- to a date range, to a number of uses in all and per business, and it can belong to a partner, whose referrals
-- and commissions it then counts towards.

CREATE TABLE promo_codes (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code               TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'),
  name               TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),   -- the campaign, e.g. Ramadan 2027
  description        TEXT CHECK (description IS NULL OR length(description) <= 500),
  kind               TEXT NOT NULL CHECK (kind IN ('percent', 'amount', 'free_time')),
  percent_bps        INTEGER CHECK (percent_bps IS NULL OR percent_bps BETWEEN 1 AND 10000),
  amount_kobo        BIGINT CHECK (amount_kobo IS NULL OR amount_kobo > 0),
  bonus_months       INTEGER NOT NULL DEFAULT 0 CHECK (bonus_months BETWEEN 0 AND 24),
  bonus_days         INTEGER NOT NULL DEFAULT 0 CHECK (bonus_days BETWEEN 0 AND 366),
  plan_keys          TEXT[] NOT NULL DEFAULT '{}',            -- empty: every paid plan
  periods            TEXT[] NOT NULL DEFAULT '{}',            -- empty: monthly and yearly
  audience           TEXT NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'new', 'existing')),
  starts_at          TIMESTAMPTZ,
  ends_at            TIMESTAMPTZ,
  max_redemptions    INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  per_business_limit INTEGER NOT NULL DEFAULT 1 CHECK (per_business_limit BETWEEN 1 AND 100),
  redeemed_count     INTEGER NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0),
  partner_id         UUID REFERENCES platform_agents(id) ON DELETE SET NULL,
  partner_code       TEXT,                                   -- that partner's referral code, credited on redemption
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'inactive')),
  created_by         UUID REFERENCES platform_users(id),
  updated_by         UUID REFERENCES platform_users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'percent') = (percent_bps IS NOT NULL)),
  CHECK ((kind = 'amount') = (amount_kobo IS NOT NULL)),
  CHECK (kind <> 'free_time' OR bonus_months > 0 OR bonus_days > 0),
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX promo_codes_partner_idx ON promo_codes (partner_id) WHERE partner_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON promo_codes TO barakah_platform;
-- a business's checkout reads codes, and counts a use when its payment goes through
GRANT SELECT ON promo_codes TO barakah_app;
GRANT UPDATE (redeemed_count, updated_at) ON promo_codes TO barakah_app;

-- One use of a code, tied to the invoice it priced. 'pending' while the invoice is open, 'applied' once paid.
CREATE TABLE promo_redemptions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  promo_id      UUID NOT NULL REFERENCES promo_codes(id),
  invoice_id    UUID NOT NULL UNIQUE,
  list_amount   BIGINT NOT NULL CHECK (list_amount >= 0),
  discount_kobo BIGINT NOT NULL DEFAULT 0 CHECK (discount_kobo >= 0),
  bonus_months  INTEGER NOT NULL DEFAULT 0,
  bonus_days    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at    TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES billing_invoices (tenant_id, id)
);
CREATE INDEX promo_redemptions_promo_idx ON promo_redemptions (promo_id, status);
CREATE INDEX promo_redemptions_tenant_idx ON promo_redemptions (tenant_id, promo_id);

ALTER TABLE promo_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE promo_redemptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON promo_redemptions FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON promo_redemptions FOR SELECT TO barakah_platform USING (true);
GRANT SELECT, INSERT, UPDATE ON promo_redemptions TO barakah_app;
GRANT SELECT ON promo_redemptions TO barakah_platform;

-- What a code did to an invoice: the amount charged stays in amount/total; these say how it got there.
ALTER TABLE billing_invoices
  ADD COLUMN IF NOT EXISTS promo_code      TEXT,
  ADD COLUMN IF NOT EXISTS discount_amount BIGINT NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  ADD COLUMN IF NOT EXISTS bonus_months    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bonus_days      INTEGER NOT NULL DEFAULT 0;
