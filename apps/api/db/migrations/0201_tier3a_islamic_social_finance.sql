-- Tier 3A: Islamic Social Finance Depth (Qard Hasan intake/hardship, Zakah Nisab override & Hawl tracker)

-- 1. Qard Hasan Applicant Intake & Eligibility Workflow
CREATE TABLE IF NOT EXISTS qard_hasan_applications (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  application_no     TEXT        NOT NULL,
  beneficiary_id     UUID        NOT NULL,
  fund_id            UUID,
  requested_kobo     BIGINT      NOT NULL CHECK (requested_kobo > 0),
  tenure_months      INTEGER     NOT NULL CHECK (tenure_months BETWEEN 1 AND 120),
  purpose            TEXT        NOT NULL,
  eligibility_score  INTEGER     CHECK (eligibility_score BETWEEN 0 AND 100),
  eligibility_notes  TEXT,
  guarantor_name     TEXT,
  guarantor_phone    TEXT,
  status             TEXT        NOT NULL DEFAULT 'submitted' CHECK (status IN (
                       'submitted', 'under_review', 'approved', 'rejected', 'disbursed'
                     )),
  decision_note      TEXT,
  decided_by         UUID        REFERENCES users(id),
  decided_at         TIMESTAMPTZ,
  loan_id            UUID,
  created_by         UUID        REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, beneficiary_id) REFERENCES islamic_beneficiaries(tenant_id, id),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES islamic_funds(tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES qard_hasan_loans(tenant_id, id),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, application_no)
);

ALTER TABLE qard_hasan_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE qard_hasan_applications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON qard_hasan_applications;
CREATE POLICY tenant_isolation ON qard_hasan_applications FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
DROP POLICY IF EXISTS platform_all ON qard_hasan_applications;
CREATE POLICY platform_all ON qard_hasan_applications FOR ALL TO barakah_platform
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON qard_hasan_applications TO barakah_app;
GRANT SELECT ON qard_hasan_applications TO barakah_platform;

-- 2. Qard Hasan Hardship & Deferral Tracking
ALTER TABLE qard_hasan_loans
  ADD COLUMN IF NOT EXISTS hardship_status TEXT NOT NULL DEFAULT 'none'
    CHECK (hardship_status IN ('none', 'requested', 'approved_deferral', 'waived_to_sadaqah')),
  ADD COLUMN IF NOT EXISTS hardship_reason TEXT,
  ADD COLUMN IF NOT EXISTS hardship_deferred_until DATE,
  ADD COLUMN IF NOT EXISTS hardship_updated_at TIMESTAMPTZ;

-- 3. Zakah Tenant Nisab Override & Automated Hawl Tracker
ALTER TABLE zakah_settings
  ADD COLUMN IF NOT EXISTS nisab_override_kobo BIGINT CHECK (nisab_override_kobo IS NULL OR nisab_override_kobo > 0),
  ADD COLUMN IF NOT EXISTS nisab_override_reason TEXT,
  ADD COLUMN IF NOT EXISTS hawl_start_date DATE,
  ADD COLUMN IF NOT EXISTS last_hawl_completed_date DATE;
