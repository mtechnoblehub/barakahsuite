-- Accounting framework, phase 12: a cooperative's members, their money, Ajo/Esusu, surplus and group buying.
-- Only new tables: nothing already recorded is changed.

-- Whether shares are given back on demand decides if they are a debt or a stake in the cooperative.
CREATE TABLE coop_settings (
  tenant_id         UUID PRIMARY KEY REFERENCES tenants(id),
  shares_refundable BOOLEAN NOT NULL,
  share_price       BIGINT NOT NULL CHECK (share_price > 0),
  updated_by        UUID REFERENCES users(id),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE coop_members (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  contact_id UUID NOT NULL,
  number     TEXT NOT NULL,
  joined_on  DATE NOT NULL,
  left_on    DATE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, contact_id),
  CHECK (left_on IS NULL OR left_on >= joined_on),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);

-- What a member is saving for. A note only: the money stays in their savings.
CREATE TABLE coop_goals (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  member_id  UUID NOT NULL,
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  target     BIGINT NOT NULL CHECK (target > 0),
  set_aside  BIGINT NOT NULL DEFAULT 0 CHECK (set_aside >= 0),
  by_date    DATE,
  is_open    BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES coop_members (tenant_id, id)
);

CREATE TABLE coop_groups (
  id         UUID PRIMARY KEY,
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  every      TEXT NOT NULL CHECK (every IN ('week', 'fortnight', 'month')),
  starts_on  DATE NOT NULL,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
-- `turn` is both the order members collect in and the round they collect
CREATE TABLE coop_group_members (
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  group_id  UUID NOT NULL,
  member_id UUID NOT NULL,
  turn      INTEGER NOT NULL CHECK (turn > 0),
  PRIMARY KEY (tenant_id, group_id, member_id),
  UNIQUE (tenant_id, group_id, turn),
  FOREIGN KEY (tenant_id, group_id)  REFERENCES coop_groups (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES coop_members (tenant_id, id)
);

CREATE TABLE coop_distributions (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  as_of             DATE NOT NULL,
  basis             TEXT NOT NULL CHECK (basis IN ('shares', 'purchases', 'equal')),
  total             BIGINT NOT NULL CHECK (total > 0),
  status            TEXT NOT NULL CHECK (status IN ('requested', 'posted', 'rejected', 'reversed')),
  entry_id          UUID,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  requested_by      UUID REFERENCES users(id),
  decided_by        UUID REFERENCES users(id),
  decided_at        TIMESTAMPTZ,
  decision_note     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (status NOT IN ('posted', 'reversed') OR entry_id IS NOT NULL)
);
CREATE UNIQUE INDEX coop_distributions_one_open_idx ON coop_distributions (tenant_id) WHERE status = 'requested';
CREATE TABLE coop_distribution_lines (
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  distribution_id UUID NOT NULL,
  member_id       UUID NOT NULL,
  weight          BIGINT NOT NULL,
  amount          BIGINT NOT NULL CHECK (amount > 0),
  PRIMARY KEY (tenant_id, distribution_id, member_id),
  FOREIGN KEY (tenant_id, distribution_id) REFERENCES coop_distributions (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id)       REFERENCES coop_members (tenant_id, id)
);

-- Every payment by or to a member.
CREATE TABLE coop_payments (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  number            TEXT NOT NULL,
  member_id         UUID NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('fee', 'shares', 'contribution', 'savings', 'welfare', 'ajo',
                      'shares_back', 'contribution_back', 'savings_out', 'welfare_benefit', 'ajo_payout', 'surplus_paid')),
  paid_date         DATE NOT NULL,
  amount            BIGINT NOT NULL CHECK (amount > 0),
  group_id          UUID,
  round             INTEGER,
  method            TEXT CHECK (method IN ('cash', 'bank_transfer', 'cheque', 'card', 'pos', 'mobile_money')),
  bank_account_id   UUID,
  reference         TEXT,
  note              TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  -- none for money that was in the books before the member was registered here
  entry_id          UUID,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK ((kind IN ('ajo', 'ajo_payout')) = (group_id IS NOT NULL AND round IS NOT NULL)),
  CHECK (entry_id IS NULL OR method IS NOT NULL),
  FOREIGN KEY (tenant_id, member_id) REFERENCES coop_members (tenant_id, id),
  FOREIGN KEY (tenant_id, group_id)  REFERENCES coop_groups (tenant_id, id)
);
CREATE INDEX coop_payments_member_idx ON coop_payments (tenant_id, member_id, paid_date);
CREATE INDEX coop_payments_group_idx  ON coop_payments (tenant_id, group_id, round) WHERE group_id IS NOT NULL;

-- Members order together; each is then invoiced for their own part.
CREATE TABLE coop_orders (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  number      TEXT NOT NULL,
  title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 2 AND 120),
  unit_price  BIGINT NOT NULL CHECK (unit_price > 0),
  tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  item_id     UUID,
  closes_on   DATE NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'invoiced', 'cancelled')),
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number)
);
CREATE TABLE coop_order_lines (
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  order_id       UUID NOT NULL,
  member_id      UUID NOT NULL,
  quantity_milli BIGINT NOT NULL CHECK (quantity_milli > 0),
  invoice_id     UUID,
  PRIMARY KEY (tenant_id, order_id, member_id),
  FOREIGN KEY (tenant_id, order_id)   REFERENCES coop_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id)  REFERENCES coop_members (tenant_id, id)
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['coop_settings','coop_members','coop_goals','coop_groups','coop_group_members','coop_distributions',
                           'coop_distribution_lines','coop_payments','coop_orders','coop_order_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO barakah_app
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('CREATE POLICY platform_read ON %I FOR SELECT TO barakah_platform USING (true)', t);
    EXECUTE format('GRANT SELECT ON %I TO barakah_platform', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO barakah_app', t);
  END LOOP;
END $$;
GRANT DELETE ON coop_order_lines TO barakah_app;
