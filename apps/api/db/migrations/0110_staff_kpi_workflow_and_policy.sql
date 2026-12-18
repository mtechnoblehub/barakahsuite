-- 0110_staff_kpi_workflow_and_policy.sql
-- 1. Track explicit demo completions on public enquiries so implementation staff
--    who complete a demo from Demo requests automatically earn KPI credit.
-- 2. Add demos_target to staff_kpi_targets for implementation KPI evaluation.
-- 3. Add staff_sales_bonus_policy for Super Admin configurable sales bonus/commission
--    formula (review cycle: monthly / quarterly / 6 months / annual, rate, min revenue).

ALTER TABLE enquiries
  ADD COLUMN IF NOT EXISTS demo_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS demo_completed_by UUID REFERENCES platform_users(id);

CREATE INDEX IF NOT EXISTS enquiries_demo_completed_idx
  ON enquiries (demo_completed_by, demo_completed_at)
  WHERE demo_completed_at IS NOT NULL;

GRANT UPDATE (demo_completed_at, demo_completed_by) ON enquiries TO barakah_platform;

ALTER TABLE staff_kpi_targets
  ADD COLUMN IF NOT EXISTS demos_target INTEGER NOT NULL DEFAULT 0 CHECK (demos_target >= 0);

CREATE TABLE IF NOT EXISTS staff_sales_bonus_policy (
  id                     SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled                BOOLEAN     NOT NULL DEFAULT true,
  default_rate_bps       INTEGER     NOT NULL DEFAULT 500 CHECK (default_rate_bps BETWEEN 0 AND 5000),
  review_period          TEXT        NOT NULL DEFAULT 'biannual'
    CHECK (review_period IN ('monthly', 'quarterly', 'biannual', 'annual')),
  min_revenue_kobo       BIGINT      NOT NULL DEFAULT 0 CHECK (min_revenue_kobo >= 0),
  auto_accrue_on_payment BOOLEAN     NOT NULL DEFAULT true,
  notes                  TEXT,
  updated_by             UUID        REFERENCES platform_users(id),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO staff_sales_bonus_policy (id, enabled, default_rate_bps, review_period, min_revenue_kobo, auto_accrue_on_payment, notes)
VALUES (
  1,
  true,
  500,
  'biannual',
  0,
  true,
  'Salaried sales team performance bonus reviewed every 6 months on eligible collected revenue.'
)
ON CONFLICT (id) DO NOTHING;

GRANT SELECT, INSERT, UPDATE ON staff_sales_bonus_policy TO barakah_platform;
