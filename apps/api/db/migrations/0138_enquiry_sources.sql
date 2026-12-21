-- 0135_enquiry_sources.sql
-- Allows staff to manually log offline demo/contact enquiries (phone, WhatsApp, referral, salesperson, walk-in)
-- directly in the Admin Console so they are tracked and counted toward staff KPIs.

ALTER TABLE enquiries
  ALTER COLUMN email DROP NOT NULL;

ALTER TABLE enquiries
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'website'
    CHECK (source IN ('website', 'phone', 'whatsapp', 'referral', 'salesperson', 'walk_in', 'other')),
  ADD COLUMN IF NOT EXISTS referred_by TEXT,
  ADD COLUMN IF NOT EXISTS recorded_by UUID REFERENCES platform_users(id);

GRANT INSERT ON enquiries TO barakah_platform;
