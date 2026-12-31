-- The older admin routes kept partner commissions and payouts out of the ledger that a partner's balance is read from.
-- Every commission and payout made that way is written into it here, so no earnings are lost and none are paid twice.
-- The migrator is not a superuser, so forced row security is lifted for the copy and put back once it is done.
ALTER TABLE agent_commissions         NO FORCE ROW LEVEL SECURITY;
ALTER TABLE partner_commission_ledger NO FORCE ROW LEVEL SECURITY;

-- commissions the ledger never saw
INSERT INTO partner_commission_ledger
  (partner_id, entry_type, bucket, amount_kobo, level, source_partner_id, tenant_id, payment_id, commission_id,
   rate_version_id, reference, actor_type, notes, created_at)
SELECT c.agent_id, 'accrual', CASE WHEN c.status = 'pending' THEN 'pending' ELSE 'available' END,
       c.commission_amount_kobo, c.level, c.source_partner_id, c.tenant_id, c.payment_id, c.id,
       c.rate_version_id, 'ACC-O-' || upper(left(c.id::text, 8)), 'system',
       'Commission recorded before the ledger', c.created_at
  FROM agent_commissions c
 WHERE c.status <> 'reversed' AND c.commission_amount_kobo > 0
   AND NOT EXISTS (SELECT 1 FROM partner_commission_ledger l WHERE l.commission_id = c.id)
ON CONFLICT DO NOTHING;

-- commissions approved outside a settlement batch: still pending in the ledger
INSERT INTO partner_commission_ledger
  (partner_id, entry_type, bucket, amount_kobo, level, tenant_id, commission_id, reference, actor_type, notes)
SELECT x.agent_id, 'settlement', b.bucket, b.sign * x.left_pending, x.level, x.tenant_id, x.id,
       'STL-O-' || upper(left(x.id::text, 8)), 'system', 'Approved by staff before the ledger recorded it'
  FROM (SELECT c.id, c.agent_id, c.tenant_id, c.level, SUM(l.amount_kobo)::bigint AS left_pending
          FROM agent_commissions c
          JOIN partner_commission_ledger l ON l.commission_id = c.id AND l.bucket = 'pending'
         WHERE c.status IN ('approved', 'paid')
         GROUP BY c.id HAVING SUM(l.amount_kobo) > 0) x
 CROSS JOIN (VALUES ('pending', -1), ('available', 1)) AS b(bucket, sign);

-- commissions reversed outside the ledger
INSERT INTO partner_commission_ledger
  (partner_id, entry_type, bucket, amount_kobo, level, tenant_id, payment_id, commission_id, reference, actor_type, notes)
SELECT c.agent_id, 'reversal', l.bucket, -SUM(l.amount_kobo)::bigint, c.level, c.tenant_id, c.payment_id, c.id,
       'REV-O-' || upper(left(c.id::text, 8)), 'system', 'Reversed by staff before the ledger recorded it'
  FROM agent_commissions c
  JOIN partner_commission_ledger l ON l.commission_id = c.id
 WHERE c.status = 'reversed'
 GROUP BY c.id, l.bucket HAVING SUM(l.amount_kobo) > 0;

-- payouts that never set the money aside
INSERT INTO partner_commission_ledger
  (partner_id, entry_type, bucket, amount_kobo, payout_id, reference, actor_type, notes, created_at)
SELECT p.agent_id, 'reservation', b.bucket, b.sign * p.amount_kobo, p.id,
       'RSV-O-' || upper(left(p.id::text, 8)), 'system', 'Payout recorded before the ledger', p.created_at
  FROM agent_payouts p
 CROSS JOIN (VALUES ('available', -1), ('reserved', 1)) AS b(bucket, sign)
 WHERE p.status IN ('pending', 'approved', 'paid')
   AND NOT EXISTS (SELECT 1 FROM partner_commission_ledger l WHERE l.payout_id = p.id AND l.entry_type = 'reservation');

-- payouts finished without closing what was set aside
INSERT INTO partner_commission_ledger
  (partner_id, entry_type, bucket, amount_kobo, payout_id, reference, actor_type, notes)
SELECT p.agent_id, CASE WHEN p.status = 'paid' THEN 'payout' ELSE 'release' END,
       CASE WHEN b.side = 'out' THEN 'reserved' WHEN p.status = 'paid' THEN 'paid' ELSE 'available' END,
       CASE WHEN b.side = 'out' THEN -p.amount_kobo ELSE p.amount_kobo END, p.id,
       COALESCE(NULLIF(p.bank_reference, ''), 'PAY-O-' || upper(left(p.id::text, 8))), 'system',
       'Payout decided before the ledger recorded it'
  FROM agent_payouts p
 CROSS JOIN (VALUES ('out'), ('in')) AS b(side)
 WHERE p.status IN ('paid', 'rejected')
   AND EXISTS (SELECT 1 FROM partner_commission_ledger l WHERE l.payout_id = p.id AND l.entry_type = 'reservation')
   AND NOT EXISTS (SELECT 1 FROM partner_commission_ledger l
                    WHERE l.payout_id = p.id AND l.entry_type IN ('payout', 'release'));

ALTER TABLE agent_commissions         FORCE ROW LEVEL SECURITY;
ALTER TABLE partner_commission_ledger FORCE ROW LEVEL SECURITY;

-- A business can only see its own quotation requests, so the directory could not work out how often a vendor answers.
-- The counts are kept on the vendor's profile, as its rating already is.
ALTER TABLE vendor_profiles
  ADD COLUMN enquiry_count  INTEGER NOT NULL DEFAULT 0 CHECK (enquiry_count >= 0),
  ADD COLUMN answered_count INTEGER NOT NULL DEFAULT 0 CHECK (answered_count >= 0);

-- When the buyer accepted. A request that is only closed proves no deal, so it cannot support a verified review.
ALTER TABLE vendor_enquiries ADD COLUMN accepted_at TIMESTAMPTZ;

ALTER TABLE vendor_profiles  NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vendor_enquiries NO FORCE ROW LEVEL SECURITY;
UPDATE vendor_profiles vp
   SET enquiry_count = x.total, answered_count = x.answered
  FROM (SELECT vendor_id, COUNT(*)::int AS total,
               (COUNT(*) FILTER (WHERE status IN ('responded', 'accepted', 'declined')
                                    OR quoted_amount IS NOT NULL OR vendor_reply IS NOT NULL))::int AS answered
          FROM vendor_enquiries GROUP BY vendor_id) x
 WHERE x.vendor_id = vp.id;
-- a closed request the vendor had answered may have been accepted first; the record did not say, so it is allowed
UPDATE vendor_enquiries SET accepted_at = updated_at
 WHERE status = 'accepted' OR (status = 'closed' AND (quoted_amount IS NOT NULL OR vendor_reply IS NOT NULL));
ALTER TABLE vendor_profiles  FORCE ROW LEVEL SECURITY;
ALTER TABLE vendor_enquiries FORCE ROW LEVEL SECURITY;
