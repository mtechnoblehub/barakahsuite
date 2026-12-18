-- Allow platform staff to deliver in-app notifications when sending platform broadcasts.
GRANT INSERT ON notifications TO barakah_platform;

DROP POLICY IF EXISTS platform_insert ON notifications;
CREATE POLICY platform_insert ON notifications FOR INSERT TO barakah_platform
  WITH CHECK (true);

-- Backfill already-sent in-app broadcasts from the last 30 days so users see them on their dashboard.
INSERT INTO notifications (id, tenant_id, user_id, category, title, body, data, created_at)
SELECT
  gen_random_uuid(),
  tu.tenant_id,
  tu.user_id,
  'system',
  pb.title,
  pb.body,
  jsonb_build_object('kind', 'platform_broadcast', 'broadcastId', pb.id::text),
  COALESCE(pb.sent_at, pb.created_at)
FROM platform_broadcasts pb
JOIN tenants t ON t.status <> 'closed'
LEFT JOIN subscriptions s ON s.tenant_id = t.id
LEFT JOIN plan_versions pv ON pv.id = s.plan_version_id
LEFT JOIN plans p ON p.id = pv.plan_id
JOIN tenant_users tu ON tu.tenant_id = t.id AND tu.status = 'active'
WHERE pb.status = 'sent'
  AND pb.channel IN ('in_app', 'both')
  AND COALESCE(pb.sent_at, pb.created_at) >= now() - interval '30 days'
  AND (
    NULLIF(btrim(pb.audience_filter->>'status'), '') IS NULL
    OR t.status = NULLIF(btrim(pb.audience_filter->>'status'), '')
    OR s.status = NULLIF(btrim(pb.audience_filter->>'status'), '')
  )
  AND (
    NULLIF(btrim(pb.audience_filter->>'planKey'), '') IS NULL
    OR p.key = NULLIF(btrim(pb.audience_filter->>'planKey'), '')
  )
  AND NOT EXISTS (
    SELECT 1
      FROM notifications n
     WHERE n.tenant_id = tu.tenant_id
       AND n.user_id = tu.user_id
       AND n.data->>'broadcastId' = pb.id::text
  )
GROUP BY pb.id, pb.title, pb.body, pb.sent_at, pb.created_at, tu.tenant_id, tu.user_id;
