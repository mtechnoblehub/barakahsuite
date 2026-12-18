-- 0112_partner_auth_lockout.sql
-- Track failed Partner Hub login attempts and temporary account lockouts
-- (matching tenant user and platform staff brute-force protections).

ALTER TABLE platform_agents
  ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until          TIMESTAMPTZ;
