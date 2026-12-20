-- Pinned announcements: a banner staff publish from the Admin Console that stays at the top of every page for the
-- audience (businesses, partners or both) until staff end it. For promotions, maintenance and upgrades. Kept apart
-- from notifications, so payments, KYC decisions and other everyday messages never push it out of sight.
CREATE TABLE pinned_announcements (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  audience    TEXT        NOT NULL CHECK (audience IN ('businesses', 'partners', 'everyone')),
  style       TEXT        NOT NULL DEFAULT 'news' CHECK (style IN ('news', 'warning', 'update')),
  title       TEXT        NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 120),
  body        TEXT        NOT NULL CHECK (length(btrim(body)) BETWEEN 2 AND 600),
  link_url    TEXT        CHECK (link_url IS NULL OR link_url ~ '^(https://|/)'),
  link_label  TEXT        CHECK (link_label IS NULL OR length(btrim(link_label)) BETWEEN 2 AND 40),
  created_by  UUID        REFERENCES platform_users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_by    UUID        REFERENCES platform_users(id),
  ended_at    TIMESTAMPTZ,
  CHECK ((link_url IS NULL) = (link_label IS NULL))
);
CREATE INDEX pinned_announcements_live_idx ON pinned_announcements (created_at DESC) WHERE ended_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON pinned_announcements TO barakah_platform;
-- businesses read the live ones; nothing in it is private
GRANT SELECT ON pinned_announcements TO barakah_app;
