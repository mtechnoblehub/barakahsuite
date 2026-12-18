-- 0118_admin_vendor_onboarding.sql
-- Enables Admin Console staff to directly onboard standalone (vendor-only) businesses onto the
-- Barakah Vendor Network — e.g., suppliers who do not use Barakah Suite ERP or paid via direct
-- bank transfer into the company account.

ALTER TABLE vendor_profiles
  ADD COLUMN IF NOT EXISTS onboarded_by_staff_id UUID REFERENCES platform_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_reference     TEXT,
  ADD COLUMN IF NOT EXISTS onboarding_notes      TEXT;

-- Allow barakah_platform to create lightweight vendor-only tenant containers when onboarding
-- standalone vendors from the Admin Console.
GRANT INSERT ON tenants TO barakah_platform;
GRANT SELECT, INSERT, UPDATE ON vendor_products TO barakah_platform;
