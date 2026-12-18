-- 0114_admin_sales_crm.sql
-- Dedicated Sales CRM for Barakah Suite Admin Console:
-- Tracks sales leads through New Lead -> Contacted -> Demo Scheduled -> Negotiation -> Converted / Lost,
-- logs interaction history & follow-up reminders, enforces rep-level ownership vs Super Admin full visibility,
-- and links converted leads directly to tenant customer records & Staff Performance KPIs.

CREATE TABLE IF NOT EXISTS admin_sales_leads (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_name        TEXT        NOT NULL,
  contact_name         TEXT        NOT NULL,
  contact_email        TEXT,
  contact_phone        TEXT,
  contact_consent      BOOLEAN     NOT NULL DEFAULT false,
  business_category    TEXT        NOT NULL DEFAULT 'other',
  location             TEXT,
  pain_point           TEXT,
  current_tool         TEXT,
  relevant_workflow    TEXT,
  budget_fit           TEXT,
  timing               TEXT,
  next_action          TEXT,
  source               TEXT        NOT NULL DEFAULT 'outbound'
    CHECK (source IN ('inbound', 'outbound', 'referral', 'demo_request', 'event', 'other')),
  stage                TEXT        NOT NULL DEFAULT 'new_lead'
    CHECK (stage IN ('new_lead', 'contacted', 'demo_scheduled', 'negotiation', 'converted', 'lost')),
  estimated_value_kobo BIGINT      NOT NULL DEFAULT 0 CHECK (estimated_value_kobo >= 0),
  assigned_staff_id    UUID        NOT NULL REFERENCES platform_users(id),
  created_by           UUID        NOT NULL REFERENCES platform_users(id),
  next_follow_up_at    TIMESTAMPTZ,
  reminder_note        TEXT,
  lost_reason          TEXT,
  converted_tenant_id  UUID        REFERENCES tenants(id) ON DELETE SET NULL,
  converted_at         TIMESTAMPTZ,
  notes                TEXT,
  last_contacted_at    TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_sales_leads_staff_stage_idx
  ON admin_sales_leads (assigned_staff_id, stage, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_sales_leads_followup_idx
  ON admin_sales_leads (next_follow_up_at)
  WHERE next_follow_up_at IS NOT NULL AND stage NOT IN ('converted', 'lost');
CREATE INDEX IF NOT EXISTS admin_sales_leads_category_idx
  ON admin_sales_leads (business_category, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_sales_lead_activities (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id           UUID        NOT NULL REFERENCES admin_sales_leads(id) ON DELETE CASCADE,
  staff_id          UUID        NOT NULL REFERENCES platform_users(id),
  activity_type     TEXT        NOT NULL DEFAULT 'note'
    CHECK (activity_type IN ('call', 'email', 'whatsapp', 'meeting', 'demo', 'follow_up', 'note', 'stage_change', 'reassigned')),
  summary           TEXT        NOT NULL,
  next_follow_up_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_sales_lead_activities_lead_idx
  ON admin_sales_lead_activities (lead_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON admin_sales_leads TO barakah_platform;
GRANT SELECT, INSERT, DELETE ON admin_sales_lead_activities TO barakah_platform;
