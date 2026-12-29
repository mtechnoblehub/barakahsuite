-- Accounting framework, phase 11: balances kept in a foreign currency.
-- The books stay in naira. A foreign document or bank account also keeps its foreign amount and the rate of its day.
-- Nothing recorded before is changed: everything already in the books is naira at a rate of 1.

-- Changing the naira value of a foreign bank balance moves no foreign money, so such a line has a foreign amount of 0.
ALTER TABLE journal_lines DROP CONSTRAINT journal_lines_fx_amount_check;
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_fx_amount_check CHECK (fx_amount >= 0);

-- The total in the document's own currency, in its smallest unit. Null: a naira document.
ALTER TABLE sales_invoices ADD COLUMN foreign_total BIGINT CHECK (foreign_total > 0);
ALTER TABLE bills          ADD COLUMN foreign_total BIGINT CHECK (foreign_total > 0);
ALTER TABLE sales_invoice_lines ADD COLUMN fx_unit_price BIGINT CHECK (fx_unit_price >= 0);
ALTER TABLE bill_lines          ADD COLUMN fx_unit_price BIGINT CHECK (fx_unit_price >= 0);

-- `amount` stays the naira taken off what is owed. The bank moved fx_amount at fx_rate; fx_difference is what that made
-- (above zero) or lost (below zero) against the rate of the invoice or bill.
ALTER TABLE receipts
  ADD COLUMN currency      CHAR(3) NOT NULL DEFAULT 'NGN',
  ADD COLUMN fx_amount     BIGINT CHECK (fx_amount > 0),
  ADD COLUMN fx_rate       NUMERIC(18,8) CHECK (fx_rate > 0),
  ADD COLUMN fx_difference BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT receipts_fx_whole CHECK (
    (currency = 'NGN') = (fx_amount IS NULL) AND (fx_amount IS NULL) = (fx_rate IS NULL)
    AND (currency <> 'NGN' OR fx_difference = 0));
ALTER TABLE supplier_payments
  ADD COLUMN currency      CHAR(3) NOT NULL DEFAULT 'NGN',
  ADD COLUMN fx_amount     BIGINT CHECK (fx_amount > 0),
  ADD COLUMN fx_rate       NUMERIC(18,8) CHECK (fx_rate > 0),
  ADD COLUMN fx_wht        BIGINT NOT NULL DEFAULT 0 CHECK (fx_wht >= 0),   -- of fx_amount, kept back for the tax authority
  ADD COLUMN fx_difference BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT supplier_payments_fx_whole CHECK (
    (currency = 'NGN') = (fx_amount IS NULL) AND (fx_amount IS NULL) = (fx_rate IS NULL)
    AND (currency <> 'NGN' OR fx_difference = 0));

-- A transfer's amount stays in naira; these are what left and what arrived, for an account in another currency.
ALTER TABLE transfers
  ADD COLUMN from_fx_amount BIGINT CHECK (from_fx_amount > 0),
  ADD COLUMN to_fx_amount   BIGINT CHECK (to_fx_amount > 0);

-- One run brings every open foreign balance to the rates of a day.
CREATE TABLE fx_revaluations (
  id              UUID PRIMARY KEY,
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  as_of           DATE NOT NULL,
  rates           JSONB NOT NULL,                       -- {"USD": "1550.25"}
  detail          JSONB NOT NULL,                       -- what each balance was, and became
  difference      BIGINT NOT NULL,                      -- above zero: a gain
  entry_id        UUID,                                 -- null when nothing had to change
  status          TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','reversed')),
  created_by      UUID NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  reversed_by     UUID REFERENCES users(id),
  reversed_at     TIMESTAMPTZ,
  reversal_reason TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  CHECK ((status = 'reversed') = (reversed_at IS NOT NULL AND reversal_reason IS NOT NULL))
);
CREATE UNIQUE INDEX fx_revaluations_one_a_day ON fx_revaluations (tenant_id, as_of) WHERE status = 'posted';

ALTER TABLE fx_revaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE fx_revaluations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON fx_revaluations FOR ALL TO barakah_app, barakah_worker
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON fx_revaluations FOR SELECT TO barakah_platform USING (true);
GRANT SELECT, INSERT, UPDATE ON fx_revaluations TO barakah_app;
GRANT SELECT ON fx_revaluations TO barakah_platform;
