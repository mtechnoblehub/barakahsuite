-- 0113_partner_alert_reads.sql
-- Track per-partner read status for broadcast alerts (where partner_alerts.partner_id IS NULL)
-- so each partner can mark announcements as read independently without affecting other partners.

CREATE TABLE IF NOT EXISTS partner_alert_reads (
  partner_id UUID        NOT NULL REFERENCES platform_agents(id) ON DELETE CASCADE,
  alert_id   UUID        NOT NULL REFERENCES partner_alerts(id) ON DELETE CASCADE,
  read_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, alert_id)
);

CREATE INDEX IF NOT EXISTS partner_alert_reads_alert_idx
  ON partner_alert_reads (alert_id);

GRANT SELECT, INSERT, DELETE ON partner_alert_reads TO barakah_platform;
