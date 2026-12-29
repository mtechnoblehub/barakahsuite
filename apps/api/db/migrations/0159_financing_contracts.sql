-- Accounting framework, phase 6: financiers, Islamic contracts, and profit shared from an approved basis.
-- Nothing recorded before is changed.

CREATE TABLE financing_parties (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id),
  name       TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 200),
  kind       TEXT NOT NULL CHECK (kind IN ('friend', 'relative', 'customer', 'business', 'bank', 'organisation', 'other')),
  contact_id UUID,                             -- also a customer or supplier; the balances stay apart
  phone      TEXT,
  email      TEXT,
  notes      TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id)
);
CREATE UNIQUE INDEX financing_parties_name_idx ON financing_parties (tenant_id, lower(btrim(name)));

CREATE TABLE financing_contracts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  contract_no         TEXT NOT NULL,
  type                TEXT NOT NULL,
  side                TEXT NOT NULL CHECK (side IN ('received', 'provided')),
  party_id            UUID NOT NULL,
  title               TEXT NOT NULL,
  project_id          UUID,
  start_date          DATE NOT NULL,
  end_date            DATE,
  amount_kobo         BIGINT NOT NULL CHECK (amount_kobo > 0),        -- what was agreed; money counts only when it moves
  profit_kobo         BIGINT NOT NULL DEFAULT 0 CHECK (profit_kobo >= 0),
  share_bp            INTEGER NOT NULL DEFAULT 0 CHECK (share_bp BETWEEN 0 AND 10000),
  capital_treatment   TEXT CHECK (capital_treatment IN ('equity', 'liability')),
  loss_rule           TEXT,
  terms               TEXT,
  collateral          TEXT,
  agreement_status    TEXT NOT NULL DEFAULT 'none' CHECK (agreement_status IN ('none', 'to_sign', 'signed')),
  signing_method      TEXT CHECK (signing_method IN ('electronic', 'physical', 'mixed')),
  agreement_ref       TEXT,
  shariah_approved_by TEXT,
  shariah_reference   TEXT,
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'closed', 'cancelled')),
  close_reason        TEXT,
  created_by          UUID REFERENCES users(id),
  approved_by         UUID REFERENCES users(id),
  approved_at         TIMESTAMPTZ,
  closed_at           TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, contract_no),
  CHECK (status NOT IN ('active', 'closed') OR shariah_reference IS NOT NULL),
  FOREIGN KEY (tenant_id, party_id)   REFERENCES financing_parties (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);
CREATE INDEX financing_contracts_party_idx ON financing_contracts (tenant_id, party_id);

CREATE TABLE financing_changes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  contract_id UUID NOT NULL,
  changes     JSONB NOT NULL,
  reason      TEXT NOT NULL,
  created_by  UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES financing_contracts (tenant_id, id)
);

-- A period's profit or loss, approved before it is shared. The same days of the same business or project count once.
CREATE TABLE profit_bases (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  basis_no            TEXT NOT NULL,
  project_id          UUID,
  from_date           DATE NOT NULL,
  to_date             DATE NOT NULL CHECK (to_date >= from_date),
  result_kobo         BIGINT NOT NULL CHECK (result_kobo <> 0),
  books_kobo          BIGINT NOT NULL,                                 -- what the ledger said when it was asked for
  own_capital_kobo    BIGINT NOT NULL DEFAULT 0 CHECK (own_capital_kobo >= 0),
  business_bears_loss BOOLEAN NOT NULL DEFAULT false,
  note                TEXT,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'reversed')),
  decision_note       TEXT,
  requested_by        UUID REFERENCES users(id),
  decided_by          UUID REFERENCES users(id),
  decided_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, basis_no),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id)
);

CREATE TABLE financing_events (
  id           UUID PRIMARY KEY,
  tenant_id    UUID NOT NULL REFERENCES tenants(id),
  contract_id  UUID NOT NULL,
  kind         TEXT NOT NULL,
  amount_kobo  BIGINT NOT NULL CHECK (amount_kobo > 0),
  carry_delta  BIGINT NOT NULL DEFAULT 0,      -- change in what is outstanding
  asset_delta  BIGINT NOT NULL DEFAULT 0,      -- change in the asset held for the contract
  profit_delta BIGINT NOT NULL DEFAULT 0,      -- change in profit owed to the financier
  agreed_used  BIGINT NOT NULL DEFAULT 0,      -- agreed profit counted, or given up as a rebate
  event_date   DATE NOT NULL,
  method       TEXT,
  reference    TEXT,
  proof        TEXT,
  note         TEXT,
  basis_id     UUID,
  entry_id     UUID,                           -- none when nothing in the books changes
  reverses_id  UUID,
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES financing_contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, basis_id)    REFERENCES profit_bases (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id)    REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES financing_events (tenant_id, id)
);
CREATE INDEX financing_events_contract_idx ON financing_events (tenant_id, contract_id, event_date);
CREATE UNIQUE INDEX financing_events_reversed_once ON financing_events (tenant_id, reverses_id) WHERE reverses_id IS NOT NULL;

-- a Qard Hasan received can belong to a financier too
ALTER TABLE qard_received ADD COLUMN party_id UUID,
  ADD CONSTRAINT qard_received_party_fk FOREIGN KEY (tenant_id, party_id) REFERENCES financing_parties (tenant_id, id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['financing_parties', 'financing_contracts', 'financing_changes', 'profit_bases', 'financing_events']
  LOOP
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
-- records of what happened are only ever added to
REVOKE UPDATE ON financing_events, financing_changes FROM barakah_app;

-- The new permissions for companies that already exist; an owner holds every permission already. The migrator is not
-- a superuser, so forced row security is lifted for it here and put back once this is done.
ALTER TABLE roles            NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permissions NO FORCE ROW LEVEL SECURITY;
INSERT INTO role_permissions (tenant_id, role_id, permission)
SELECT r.tenant_id, r.id, 'islamic:financing:' || a.action
  FROM roles r
  JOIN (VALUES ('admin', 'read'), ('admin', 'create'), ('admin', 'edit'), ('admin', 'export'),
               ('accountant', 'read'), ('accountant', 'create'), ('accountant', 'edit'), ('accountant', 'export'),
               ('foundation_admin', 'read'), ('foundation_admin', 'create'), ('foundation_admin', 'edit'),
               ('foundation_admin', 'approve'), ('foundation_admin', 'export'),
               ('read_only', 'read')) AS a(role, action) ON a.role = r.key
ON CONFLICT DO NOTHING;
ALTER TABLE roles            FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permissions FORCE ROW LEVEL SECURITY;
