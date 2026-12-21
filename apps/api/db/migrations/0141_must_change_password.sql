-- A business owner onboarded by Barakah Suite staff signs in with a password staff chose and e-mailed to them;
-- they must replace it the first time they sign in. Cleared when they change their password or reset it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
