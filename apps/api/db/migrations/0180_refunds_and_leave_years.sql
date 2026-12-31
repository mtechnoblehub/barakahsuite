-- Money given back on a subscription payment. It counts against the month it was returned in, so a month that has
-- already been settled and approved does not change.
CREATE TABLE billing_refunds (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  payment_id    UUID NOT NULL,
  provider_ref  TEXT NOT NULL UNIQUE,                    -- the provider's own refund: one refund is never counted twice
  amount        BIGINT NOT NULL CHECK (amount > 0),
  refunded_at   TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES billing_payments (tenant_id, id)
);
CREATE INDEX billing_refunds_payment_idx ON billing_refunds (payment_id);
CREATE INDEX billing_refunds_date_idx ON billing_refunds (refunded_at);
ALTER TABLE billing_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing_refunds FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_read ON billing_refunds FOR SELECT TO barakah_platform USING (true);
GRANT SELECT, INSERT ON billing_refunds TO barakah_app;
GRANT SELECT ON billing_refunds TO barakah_platform;

ALTER TABLE settlement_batches ADD COLUMN refunds_amount_kobo BIGINT NOT NULL DEFAULT 0;

-- How many days of a leave fall in one year. Leave that runs over the new year uses some of each year's allowance,
-- shared by the working days on each side. The shares always add up to the days of the leave.
CREATE FUNCTION leave_days_in_year(s DATE, e DATE, days NUMERIC, working SMALLINT[], y INT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN EXTRACT(YEAR FROM s) = EXTRACT(YEAR FROM e) OR c.total = 0
      THEN CASE WHEN EXTRACT(YEAR FROM s) = y THEN days ELSE 0 END
    -- rounded to half days, as a running total, so nothing is lost between the years
    ELSE round(days * c.upto / c.total * 2) / 2 - round(days * c.before / c.total * 2) / 2
  END
  FROM (SELECT count(*)::numeric AS total,
               count(*) FILTER (WHERE EXTRACT(YEAR FROM d) <= y)::numeric AS upto,
               count(*) FILTER (WHERE EXTRACT(YEAR FROM d) < y)::numeric AS before
          FROM generate_series(s::timestamp, e::timestamp, interval '1 day') d
         WHERE EXTRACT(ISODOW FROM d)::smallint = ANY (working)) c
$$;
