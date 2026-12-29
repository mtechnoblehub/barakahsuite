-- Accounting framework, phase 8: the fields the framework asks of every entry, account, tax rate and Waqf asset.
-- Everything is optional and nothing recorded before is changed.

-- What part of the business a line belongs to, and the foreign amount behind a naira one.
ALTER TABLE journal_lines
  ADD COLUMN department_id UUID,
  ADD COLUMN currency      CHAR(3),                              -- null: naira
  ADD COLUMN fx_amount     BIGINT CHECK (fx_amount > 0),         -- in the smallest unit of that currency
  ADD CONSTRAINT journal_lines_department_fk FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id),
  ADD CONSTRAINT journal_lines_fx_whole CHECK ((currency IS NULL) = (fx_amount IS NULL) AND (currency IS NULL OR fx_rate > 0));
CREATE INDEX journal_lines_department_idx ON journal_lines (tenant_id, department_id) WHERE department_id IS NOT NULL;

ALTER TABLE manual_journals
  ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'NGN',
  ADD COLUMN fx_rate  NUMERIC(18,8) CHECK (fx_rate > 0),
  ADD CONSTRAINT manual_journals_fx CHECK ((currency = 'NGN') = (fx_rate IS NULL));
ALTER TABLE tenant_settings ADD COLUMN journal_evidence_required BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE bills          ADD COLUMN department_id UUID,
  ADD CONSTRAINT bills_department_fk          FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id);
ALTER TABLE expense_claims ADD COLUMN department_id UUID,
  ADD CONSTRAINT expense_claims_department_fk FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id);
ALTER TABLE requisitions   ADD COLUMN department_id UUID,
  ADD CONSTRAINT requisitions_department_fk   FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id);

-- The department of an entry whose lines do not name one: that of the document behind it.
CREATE VIEW entry_departments WITH (security_invoker = true) AS
  SELECT tenant_id, 'bill'::text AS source_type, id AS source_id, department_id FROM bills WHERE department_id IS NOT NULL
  UNION ALL SELECT n.tenant_id, 'supplier_credit_note', n.id, b.department_id FROM supplier_credit_notes n
    JOIN bills b ON b.tenant_id = n.tenant_id AND b.id = n.bill_id WHERE b.department_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'expense', id, department_id FROM expense_claims WHERE department_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'expense_reimbursement', id, department_id FROM expense_claims WHERE department_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'requisition', id, department_id FROM requisitions WHERE department_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'payroll_run', id, department_id FROM payroll_runs WHERE department_id IS NOT NULL
  UNION ALL SELECT tenant_id, 'payroll_payment', id, department_id FROM payroll_runs WHERE department_id IS NOT NULL;
GRANT SELECT ON entry_departments TO barakah_app, barakah_platform;

-- A rate applies between two dates. Blank: always.
ALTER TABLE tax_rates
  ADD COLUMN effective_from DATE,
  ADD COLUMN effective_to   DATE,
  ADD CONSTRAINT tax_rates_dates CHECK (effective_to >= effective_from),
  ADD CONSTRAINT tax_rates_tenant_id_key UNIQUE (tenant_id, id);

-- accounts.currency has been there since the start: the only currency the account takes. Null: any.
ALTER TABLE accounts
  ADD COLUMN tax_rate_id UUID,
  ADD COLUMN fund_id     UUID,                                   -- the only fund whose money it may hold
  ADD COLUMN valid_from  DATE,
  ADD COLUMN valid_to    DATE,
  ADD CONSTRAINT accounts_dates   CHECK (valid_to >= valid_from),
  ADD CONSTRAINT accounts_tax_fk  FOREIGN KEY (tenant_id, tax_rate_id) REFERENCES tax_rates (tenant_id, id),
  ADD CONSTRAINT accounts_fund_fk FOREIGN KEY (tenant_id, fund_id) REFERENCES islamic_funds (tenant_id, id);

-- Who is finding out about a line the books do not explain. The line itself stays as the bank wrote it.
ALTER TABLE bank_statement_lines
  ADD COLUMN assigned_to   UUID REFERENCES users(id),
  ADD COLUMN assigned_note TEXT CHECK (char_length(assigned_note) <= 300),
  ADD COLUMN assigned_at   TIMESTAMPTZ;

ALTER TABLE waqf_assets
  ADD COLUMN deed_reference TEXT CHECK (char_length(deed_reference) <= 120),
  ADD COLUMN deed_date      DATE,
  ADD COLUMN beneficiaries  JSONB NOT NULL DEFAULT '[]';         -- [{name, sharePercent?}]
