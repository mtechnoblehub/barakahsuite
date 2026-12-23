-- 0145_engagement_nudges.sql
-- Activity-based nudges for every plan, free included: a push notification on the person's phone or computer and
-- the same message in the app's bell, sent when a business goes quiet or has something waiting for it. Staff set
-- each nudge's wording, trigger, frequency and hour in the Admin Console.

-- 1. The devices a person allowed notifications on ---------------------------------------------------------------
CREATE TABLE push_subscriptions (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint     TEXT        NOT NULL UNIQUE CHECK (endpoint LIKE 'https://%' AND char_length(endpoint) <= 1000),
  p256dh       TEXT        NOT NULL CHECK (char_length(p256dh) BETWEEN 20 AND 200),
  auth         TEXT        NOT NULL CHECK (char_length(auth) BETWEEN 8 AND 100),
  user_agent   TEXT        CHECK (user_agent IS NULL OR char_length(user_agent) <= 300),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_sent_at TIMESTAMPTZ
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY own_devices ON push_subscriptions FOR ALL TO barakah_app
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
-- the nudge job sends to them, notes when, and drops the ones the push service says are gone
CREATE POLICY platform_send ON push_subscriptions FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO barakah_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO barakah_platform;

-- 2. A person can turn the nudges off (the bell's other notifications stay) --------------------------------------
ALTER TABLE users ADD COLUMN nudges_muted_at TIMESTAMPTZ;
GRANT UPDATE (nudges_muted_at) ON users TO barakah_app;

-- 3. The nudges, as staff set them ------------------------------------------------------------------------------
CREATE TABLE nudge_rules (
  key          TEXT        PRIMARY KEY CHECK (key IN ('no_sales', 'no_payments', 'financing_ready', 'new_investment')),
  enabled      BOOLEAN     NOT NULL DEFAULT true,
  title        TEXT        NOT NULL CHECK (char_length(btrim(title)) BETWEEN 3 AND 80),
  body         TEXT        NOT NULL CHECK (char_length(btrim(body)) BETWEEN 3 AND 240),
  link         TEXT        NOT NULL CHECK (link LIKE '/%' AND link NOT LIKE '//%'),
  -- the trigger: how many days without the activity before the nudge is due (unused by new_investment)
  quiet_days   SMALLINT    NOT NULL CHECK (quiet_days BETWEEN 1 AND 60),
  -- the frequency: a business gets this nudge at most once in this many days
  repeat_days  SMALLINT    NOT NULL CHECK (repeat_days BETWEEN 1 AND 90),
  -- the timing: the hour of the day it goes out, Lagos time
  send_hour    SMALLINT    NOT NULL CHECK (send_hour BETWEEN 0 AND 23),
  last_run_on  DATE,
  updated_by   UUID        REFERENCES platform_users(id),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO nudge_rules (key, title, body, link, quiet_days, repeat_days, send_hour) VALUES
  ('no_sales', 'No sales recorded lately',
   'Nothing sold in {business} for {days} days? Record today''s sales in a minute to keep your books and financing score up to date.',
   '/accounting/quick-sale', 2, 3, 9),
  ('no_payments', 'Any money in or out?',
   'No payments received or made in {business} for {days} days. Record them now so your cash position stays right.',
   '/accounting/receipts/new', 3, 4, 13),
  ('financing_ready', 'Your business can apply for financing',
   '{business} meets the financing requirements. Apply in a few minutes and see what you can get.',
   '/halal-finance/funding', 1, 7, 10),
  ('new_investment', 'New investment opportunity',
   '{opportunity} is open for investment. Take a look before it fills up.',
   '/halal-finance/investments', 1, 7, 11);

-- How many nudges one person can get in a day, all kinds together, and a switch that stops them all.
CREATE TABLE nudge_settings (
  id          BOOLEAN     PRIMARY KEY DEFAULT true CHECK (id),
  daily_limit SMALLINT    NOT NULL DEFAULT 1 CHECK (daily_limit BETWEEN 1 AND 5),
  paused      BOOLEAN     NOT NULL DEFAULT false,
  updated_by  UUID        REFERENCES platform_users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO nudge_settings DEFAULT VALUES;

-- 4. What was sent, to whom: the frequency and the daily limit are read from here ---------------------------------
CREATE TABLE nudge_sends (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_key   TEXT        NOT NULL REFERENCES nudge_rules(key),
  tenant_id  UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  devices    SMALLINT    NOT NULL DEFAULT 0,
  -- an investment listing the nudge was about, so the same one is never announced twice
  subject_id UUID,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX nudge_sends_tenant_idx ON nudge_sends (tenant_id, rule_key, sent_at DESC);
CREATE INDEX nudge_sends_user_idx ON nudge_sends (user_id, sent_at DESC);
CREATE INDEX nudge_sends_recent_idx ON nudge_sends (sent_at DESC);

GRANT SELECT, UPDATE ON nudge_rules TO barakah_platform;
GRANT SELECT, UPDATE ON nudge_settings TO barakah_platform;
GRANT SELECT, INSERT ON nudge_sends TO barakah_platform;

-- The log names businesses, so it is closed to each other like every per-business table: the app may only see a
-- business's own rows (it reads none today); the nudge job, on the platform role, reads and writes them all.
ALTER TABLE nudge_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE nudge_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON nudge_sends FOR ALL TO barakah_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY platform_send ON nudge_sends FOR ALL TO barakah_platform USING (true) WITH CHECK (true);
