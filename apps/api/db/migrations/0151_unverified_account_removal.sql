-- Staff can remove an account whose e-mail was never confirmed. Its business is deleted (restorable for 30 days);
-- the person's details are erased after the same 30 days, unless the business is restored or the e-mail confirmed.
ALTER TABLE users ADD COLUMN IF NOT EXISTS unverified_removed_at TIMESTAMPTZ;
GRANT UPDATE (unverified_removed_at) ON users TO barakah_platform;
CREATE INDEX IF NOT EXISTS users_unverified_idx ON users (created_at)
  WHERE email_verified_at IS NULL AND deleted_at IS NULL;
