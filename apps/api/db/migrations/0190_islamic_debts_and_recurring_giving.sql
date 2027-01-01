-- Guarantees, pledges and transfers of debt settle what a customer owes or a supplier is owed: keep whose it was.
ALTER TABLE financing_events ADD COLUMN customer_id UUID;
ALTER TABLE financing_events ADD COLUMN supplier_id UUID;
ALTER TABLE financing_events ADD FOREIGN KEY (tenant_id, customer_id) REFERENCES contacts (tenant_id, id);
ALTER TABLE financing_events ADD FOREIGN KEY (tenant_id, supplier_id) REFERENCES contacts (tenant_id, id);

-- Donations promised again and again. A promise is not money: nothing is posted until a donation arrives.
CREATE TABLE giving_plans (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  donor_id    UUID NOT NULL,
  fund_id     UUID NOT NULL,
  campaign_id UUID,
  amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
  method      TEXT NOT NULL,
  frequency   TEXT NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  first_date  DATE NOT NULL,
  end_date    DATE,
  counts_from DATE NOT NULL,                 -- donations expected while it was paused are not asked for
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  notes       TEXT,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (end_date IS NULL OR end_date >= first_date),
  FOREIGN KEY (tenant_id, donor_id)    REFERENCES islamic_donors (tenant_id, id),
  FOREIGN KEY (tenant_id, fund_id)     REFERENCES islamic_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, campaign_id) REFERENCES islamic_campaigns (tenant_id, id)
);
CREATE INDEX giving_plans_donor_idx ON giving_plans (tenant_id, donor_id);

CREATE TABLE giving_plan_dues (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  plan_id     UUID NOT NULL,
  due_date    DATE NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('received', 'missed')),
  donation_id UUID,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plan_id, due_date),
  CHECK ((outcome = 'received') = (donation_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, plan_id)     REFERENCES giving_plans (tenant_id, id),
  FOREIGN KEY (tenant_id, donation_id) REFERENCES islamic_donations (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['giving_plans', 'giving_plan_dues']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;
