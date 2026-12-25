-- 0149_owner_two_factor.sql
-- Owners and admins must turn on two-step sign-in. Each membership has a date by which it is due: 14 days after it
-- starts, after this release for the members there already are, or after a change of role (a member made an admin gets
-- the same time). Until then the app reminds them; after it, it asks for two-step sign-in before anything else.
ALTER TABLE tenant_users ADD COLUMN two_factor_due_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days');

CREATE FUNCTION tenant_users_two_factor_due() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role_id IS DISTINCT FROM OLD.role_id THEN
    NEW.two_factor_due_at := now() + interval '14 days';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_users_two_factor_due
  BEFORE UPDATE OF role_id ON tenant_users
  FOR EACH ROW EXECUTE FUNCTION tenant_users_two_factor_due();
