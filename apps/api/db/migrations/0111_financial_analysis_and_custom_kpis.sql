-- 0111_financial_analysis_and_custom_kpis.sql
-- Flexible KPI definitions for any position, department, or staff member,
-- including live Financial Analysis KPIs linked to user investments (1.5B/yr)
-- and approved MSME funding (5B/yr).

CREATE TABLE IF NOT EXISTS staff_custom_kpis (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id       UUID        REFERENCES platform_users(id) ON DELETE CASCADE,
  department     TEXT        NOT NULL DEFAULT 'finance',
  position_label TEXT        NOT NULL,
  kpi_name       TEXT        NOT NULL,
  metric_source  TEXT        NOT NULL DEFAULT 'manual'
    CHECK (metric_source IN (
      'manual',
      'auto_investments',
      'auto_approved_funding',
      'auto_sales_revenue',
      'auto_implementations',
      'auto_demos',
      'auto_tickets_resolved'
    )),
  unit           TEXT        NOT NULL DEFAULT 'count'
    CHECK (unit IN ('currency_kobo', 'count', 'percent', 'hours')),
  period_type    TEXT        NOT NULL DEFAULT 'annual'
    CHECK (period_type IN ('monthly', 'quarterly', 'biannual', 'annual')),
  target_value   BIGINT      NOT NULL DEFAULT 0 CHECK (target_value >= 0),
  actual_value   BIGINT      NOT NULL DEFAULT 0 CHECK (actual_value >= 0),
  notes          TEXT,
  is_active      BOOLEAN     NOT NULL DEFAULT true,
  updated_by     UUID        REFERENCES platform_users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_custom_kpis_dept_idx
  ON staff_custom_kpis (department, staff_id)
  WHERE is_active = true;

-- Default Financial Analysis annual KPIs (1.5B NGN investments, 5B NGN approved MSME funding)
INSERT INTO staff_custom_kpis (
  staff_id, department, position_label, kpi_name, metric_source, unit, period_type, target_value, notes
)
SELECT NULL, 'finance', 'Financial Analysis', 'Annual User Investments (Barakah Suite Users)',
       'auto_investments', 'currency_kobo', 'annual', 150000000000,
       'Linked automatically to approved investments from Barakah Suite users (target: ₦1.5B / year).'
WHERE NOT EXISTS (
  SELECT 1 FROM staff_custom_kpis WHERE metric_source = 'auto_investments' AND staff_id IS NULL
);

INSERT INTO staff_custom_kpis (
  staff_id, department, position_label, kpi_name, metric_source, unit, period_type, target_value, notes
)
SELECT NULL, 'finance', 'Financial Analysis', 'Annual Approved MSME Funding',
       'auto_approved_funding', 'currency_kobo', 'annual', 500000000000,
       'Linked automatically to approved MSME funding & financing applications (target: ₦5B / year).'
WHERE NOT EXISTS (
  SELECT 1 FROM staff_custom_kpis WHERE metric_source = 'auto_approved_funding' AND staff_id IS NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON staff_custom_kpis TO barakah_platform;
