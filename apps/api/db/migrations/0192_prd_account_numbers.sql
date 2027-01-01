-- Version 2 of the accounting specification gives numbers to accounts this chart had numbered itself, and uses some of
-- its numbers for other accounts. Businesses on the new chart get the specification's numbers. Entries point at the
-- account, not its number, so no balance and no posted entry changes. Signed-off reports keep the numbers they had.

-- The migrator owns these tables but is not a superuser, and forced row security would hide every row from it.
ALTER TABLE accounts              NO FORCE ROW LEVEL SECURITY;
ALTER TABLE account_mappings      NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings       NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines         NO FORCE ROW LEVEL SECURITY;
ALTER TABLE posting_rule_versions NO FORCE ROW LEVEL SECURITY;

CREATE TEMP TABLE renumber (old TEXT PRIMARY KEY, new TEXT NOT NULL UNIQUE, old_name TEXT, new_name TEXT) ON COMMIT DROP;
INSERT INTO renumber VALUES
  ('1209.1', '1221',   'Input VAT', 'Recoverable input VAT'),
  ('1209.2', '1222',   'Withholding tax receivable', 'Withholding tax recoverable'),
  ('1209.3', '1222.1', NULL, NULL),
  ('1215',   '1225',   NULL, NULL),
  ('1514',   '1516',   'Other property, plant and equipment', 'Other qualifying fixed assets'),
  ('1516',   '1514',   NULL, NULL),
  ('1608',   '1611',   NULL, NULL),
  ('1611',   '1608',   NULL, NULL),
  ('1713',   '1716',   NULL, NULL),
  ('1807',   '1809',   NULL, NULL),
  ('4304',   '4305',   NULL, NULL),
  ('6217',   '6218',   NULL, NULL),
  ('6609',   '6611',   NULL, NULL);

CREATE TEMP TABLE moving ON COMMIT DROP AS
SELECT a.id, a.tenant_id, r.old, r.new, r.old_name, r.new_name
  FROM accounts a
  JOIN tenant_settings s ON s.tenant_id = a.tenant_id AND s.chart_version = 'framework_v1'
  JOIN renumber r ON r.old = a.code;

-- An account the business added itself under one of the new numbers moves to a number below "other" of its kind.
DO $$
DECLARE
  o RECORD;
  stem TEXT;
  n INT;
BEGIN
  FOR o IN
    SELECT a.id, a.tenant_id, a.code, a.type FROM accounts a
      JOIN tenant_settings s ON s.tenant_id = a.tenant_id AND s.chart_version = 'framework_v1'
     WHERE a.code IN (SELECT new FROM renumber) AND a.id NOT IN (SELECT id FROM moving)
     ORDER BY a.tenant_id, a.code
  LOOP
    stem := CASE o.type WHEN 'asset' THEN '1903' WHEN 'liability' THEN '2114' WHEN 'equity' THEN '3502'
                        WHEN 'income' THEN '4401' ELSE '6703' END;
    n := 1;
    WHILE EXISTS (SELECT 1 FROM accounts WHERE tenant_id = o.tenant_id AND code = stem || '.' || lpad(n::text, 2, '0')) LOOP
      n := n + 1;
    END LOOP;
    UPDATE accounts SET code = stem || '.' || lpad(n::text, 2, '0'), former_code = o.code, updated_at = now() WHERE id = o.id;
  END LOOP;
END $$;

-- aside first, so no number is held by two accounts on the way
UPDATE accounts a SET code = '~' || a.code FROM moving m WHERE a.id = m.id;
UPDATE accounts a
   SET code = m.new, former_code = m.old, updated_at = now(),
       name = CASE WHEN a.name = m.old_name THEN m.new_name ELSE a.name END
  FROM moving m WHERE a.id = m.id;

-- A business on its old chart keeps its numbers; only the account each one stands for is named by the new number.
CREATE TEMP TABLE standing ON COMMIT DROP AS
SELECT a.id, r.new FROM accounts a JOIN renumber r ON r.old = a.framework_code;
UPDATE accounts a SET framework_code = '~' || a.framework_code FROM standing m WHERE a.id = m.id;
UPDATE accounts a SET framework_code = m.new FROM standing m WHERE a.id = m.id;

-- the accounts the specification has under the numbers that came free
INSERT INTO accounts (id, tenant_id, code, name, type, subtype, parent_id, is_active, is_contra)
SELECT gen_random_uuid(), s.tenant_id, v.code, v.name, v.type, v.subtype,
       (SELECT p.id FROM accounts p WHERE p.tenant_id = s.tenant_id AND p.code = v.parent), v.active, v.contra
  FROM tenant_settings s
 CROSS JOIN (VALUES
   ('1215', 'Retention receivable', 'asset', 'current_asset', '1200', true, false),
   ('1713', 'Deferred Murabaha margin', 'asset', 'islamic_receivable', '1700', false, true),
   ('1807', 'Restricted grant cash', 'asset', 'restricted_cash', '1800', true, false),
   ('4304', 'Other eligible grant income', 'income', 'grant_income', '4300', true, false),
   ('6217', 'Other professional and administrative expenses', 'expense', 'operating', '6200', true, false),
   ('6609', 'Approved purification-related adjustment', 'expense', 'charitable', '6600', true, false)
 ) AS v(code, name, type, subtype, parent, active, contra)
 WHERE s.chart_version = 'framework_v1'
ON CONFLICT (tenant_id, code) DO NOTHING;

-- Retention moves to its own account where none has been recorded yet. Elsewhere it stays with contract assets, so the
-- balance customers are holding is never split between two accounts.
WITH moved AS (
  UPDATE account_mappings m SET account_id = n.id
    FROM accounts o, accounts n, tenant_settings s
   WHERE m.key = 'RETENTION_RECEIVABLE' AND o.id = m.account_id AND o.code = '1212'
     AND s.tenant_id = m.tenant_id AND s.chart_version = 'framework_v1'
     AND n.tenant_id = m.tenant_id AND n.code = '1215'
     AND NOT EXISTS (SELECT 1 FROM journal_lines l WHERE l.tenant_id = m.tenant_id AND l.account_id = o.id)
     AND NOT EXISTS (SELECT 1 FROM posting_rule_versions v WHERE v.tenant_id = m.tenant_id AND v.key = m.key)
  RETURNING o.id AS was, n.id AS now
)
UPDATE accounts a SET is_control = (a.id = moved.now) FROM moved WHERE a.id IN (moved.was, moved.now);

ALTER TABLE accounts              FORCE ROW LEVEL SECURITY;
ALTER TABLE account_mappings      FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings       FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines         FORCE ROW LEVEL SECURITY;
ALTER TABLE posting_rule_versions FORCE ROW LEVEL SECURITY;
