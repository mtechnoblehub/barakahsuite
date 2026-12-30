-- Accounting module v2.0, phase 15: J43-J52 journal types, entity profile & framework settings,
-- 6-year tax retention & legal hold, memorandum registers (M01-M09), and petty cash imprest.

-- ------------------------------------------------------------------ journal types J01-J52
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname, t.relname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname IN ('journal_entries', 'manual_journals')
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%journal_type%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.relname, r.conname);
  END LOOP;
END $$;

ALTER TABLE journal_entries
  ADD CONSTRAINT journal_entries_journal_type_check
    CHECK (journal_type ~ '^J(0[1-9]|[1-4][0-9]|5[0-2])$');

ALTER TABLE manual_journals
  ADD CONSTRAINT manual_journals_journal_type_check
    CHECK (journal_type ~ '^J(0[1-9]|[1-4][0-9]|5[0-2])$');

-- ------------------------------------------------------------------ entity profile, framework & retention
ALTER TABLE tenant_settings
  ADD COLUMN IF NOT EXISTS entity_profile TEXT NOT NULL DEFAULT 'limited_company'
    CHECK (entity_profile IN (
      'sole_proprietor',
      'partnership',
      'limited_company',
      'cooperative',
      'nonprofit',
      'waqf_zakah_admin',
      'investment_vehicle',
      'corporate_group',
      'regulated_fi'
    )),
  ADD COLUMN IF NOT EXISTS accounting_framework TEXT NOT NULL DEFAULT 'ifrs_sme_2027'
    CHECK (accounting_framework IN (
      'ifrs_sme_2027',
      'ifrs_full',
      'ifrs_18',
      'ifrs_19',
      'aaoifi',
      'simplified_cash'
    )),
  -- Nigeria Tax Administration Act 2025 s.31: retain accounting records for at least 6 years
  ADD COLUMN IF NOT EXISTS tax_retention_years SMALLINT NOT NULL DEFAULT 6
    CHECK (tax_retention_years >= 6 AND tax_retention_years <= 25),
  ADD COLUMN IF NOT EXISTS legal_hold BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS legal_hold_reason TEXT,
  ADD COLUMN IF NOT EXISTS legal_hold_set_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS legal_hold_set_by UUID REFERENCES users(id);

-- ------------------------------------------------------------------ memorandum registers (M01-M09, off-ledger)
CREATE TABLE memorandum_records (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  register_code   TEXT NOT NULL CHECK (register_code IN (
                    'M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09'
                  )),
  reference       TEXT NOT NULL,
  title           TEXT NOT NULL,
  counterparty    TEXT,
  contact_id      UUID,
  record_date     DATE NOT NULL,
  maturity_date   DATE,
  currency        TEXT NOT NULL DEFAULT 'NGN',
  amount_minor    BIGINT NOT NULL CHECK (amount_minor >= 0),
  status          TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'cleared', 'expired', 'cancelled', 'recognised')),
  linked_entry_id UUID,
  notes           TEXT,
  created_by      UUID REFERENCES users(id),
  closed_by       UUID REFERENCES users(id),
  closed_at       TIMESTAMPTZ,
  close_reason    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, reference),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id, id),
  FOREIGN KEY (tenant_id, linked_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX memorandum_records_tenant_reg_idx
  ON memorandum_records (tenant_id, register_code, status, record_date DESC);

ALTER TABLE memorandum_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE memorandum_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memorandum_records FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON memorandum_records FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON memorandum_records TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON memorandum_records TO barakah_app;

-- ------------------------------------------------------------------ petty cash imprest (TX043-TX045)
CREATE TABLE petty_cash_funds (
  id                        UUID PRIMARY KEY,
  tenant_id                 UUID NOT NULL REFERENCES tenants(id),
  name                      TEXT NOT NULL,
  account_id                UUID NOT NULL,
  custodian_id              UUID REFERENCES users(id),
  float_limit_kobo          BIGINT NOT NULL CHECK (float_limit_kobo > 0),
  single_voucher_limit_kobo BIGINT CHECK (single_voucher_limit_kobo IS NULL OR single_voucher_limit_kobo > 0),
  is_active                 BOOLEAN NOT NULL DEFAULT true,
  created_by                UUID REFERENCES users(id),
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts (tenant_id, id)
);

CREATE INDEX petty_cash_funds_tenant_idx ON petty_cash_funds (tenant_id, is_active);

ALTER TABLE petty_cash_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_funds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON petty_cash_funds FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON petty_cash_funds FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON petty_cash_funds TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON petty_cash_funds TO barakah_app;

CREATE TABLE petty_cash_vouchers (
  id                UUID PRIMARY KEY,
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  fund_id           UUID NOT NULL,
  number            TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('fund', 'expense', 'replenish')),
  voucher_date      DATE NOT NULL,
  payee             TEXT,
  description       TEXT NOT NULL,
  amount_kobo       BIGINT NOT NULL CHECK (amount_kobo > 0),
  offset_account_id UUID NOT NULL,
  bank_account_id   UUID,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  entry_id          UUID NOT NULL,
  reversal_entry_id UUID,
  reversal_reason   TEXT,
  created_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES petty_cash_funds (tenant_id, id),
  FOREIGN KEY (tenant_id, offset_account_id) REFERENCES accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_entry_id) REFERENCES journal_entries (tenant_id, id)
);

CREATE INDEX petty_cash_vouchers_fund_idx
  ON petty_cash_vouchers (tenant_id, fund_id, voucher_date DESC, created_at DESC);

ALTER TABLE petty_cash_vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE petty_cash_vouchers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON petty_cash_vouchers FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON petty_cash_vouchers FOR SELECT TO barakah_platform USING (true);
GRANT SELECT ON petty_cash_vouchers TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON petty_cash_vouchers TO barakah_app;
