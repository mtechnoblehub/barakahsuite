-- Partners can reset a forgotten password by e-mail. Only a hash of each link's token is kept; a link works once and
-- for 30 minutes, and asking for a new one cancels the older ones.
CREATE TABLE partner_password_resets (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id  UUID        NOT NULL REFERENCES platform_agents(id) ON DELETE CASCADE,
  token_hash  TEXT        NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX partner_password_resets_partner_idx ON partner_password_resets (partner_id) WHERE used_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON partner_password_resets TO barakah_platform;
