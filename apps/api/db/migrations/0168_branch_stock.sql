-- Each branch has its own stock. Stock follows its warehouse, and a warehouse belongs to a branch (none: head office).
-- Everything here only narrows what a session limited to some branches can see. A session that sees every branch is
-- not affected: active_branch_ids() is NULL there and is read once per query.

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['stock_balances', 'stock_layers', 'stock_movements'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS branch_isolation ON %I', tbl);
    -- warehouses has its own branch policy, so the inner query finds only the ones this session may see
    EXECUTE format(
      'CREATE POLICY branch_isolation ON %1$I AS RESTRICTIVE FOR ALL TO barakah_app
         USING ((SELECT active_branch_ids()) IS NULL
                OR EXISTS (SELECT 1 FROM warehouses w WHERE w.id = %1$I.warehouse_id))',
      tbl
    );
  END LOOP;
END $$;

-- An item is on one price list, but a branch that has been sent some of it can see and sell it.
-- Changing the item itself stays with the branch it belongs to.
DROP POLICY IF EXISTS branch_isolation ON items;
DROP POLICY IF EXISTS branch_isolation_read ON items;
DROP POLICY IF EXISTS branch_isolation_insert ON items;
DROP POLICY IF EXISTS branch_isolation_update ON items;
DROP POLICY IF EXISTS branch_isolation_delete ON items;
CREATE POLICY branch_isolation_read ON items AS RESTRICTIVE FOR SELECT TO barakah_app
  USING ((SELECT active_branch_ids()) IS NULL OR branch_visible(branch_id)
         OR EXISTS (SELECT 1 FROM stock_balances sb WHERE sb.tenant_id = items.tenant_id AND sb.item_id = items.id));
CREATE POLICY branch_isolation_insert ON items AS RESTRICTIVE FOR INSERT TO barakah_app
  WITH CHECK (branch_visible(branch_id));
CREATE POLICY branch_isolation_update ON items AS RESTRICTIVE FOR UPDATE TO barakah_app
  USING (branch_visible(branch_id)) WITH CHECK (branch_visible(branch_id));
CREATE POLICY branch_isolation_delete ON items AS RESTRICTIVE FOR DELETE TO barakah_app
  USING (branch_visible(branch_id));

-- Tills carry a branch already, but nothing kept them to it. A person always sees their own.
DROP POLICY IF EXISTS branch_isolation ON till_sessions;
CREATE POLICY branch_isolation ON till_sessions AS RESTRICTIVE FOR ALL TO barakah_app
  USING (branch_visible(branch_id) OR user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (branch_visible(branch_id));

-- An entry can touch more than one branch (stock sent from one to another). The entry names the others, so each
-- branch sees the entry and, of its lines, only its own.
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS other_branch_ids UUID[];

DROP POLICY IF EXISTS branch_isolation ON journal_entries;
CREATE POLICY branch_isolation ON journal_entries AS RESTRICTIVE FOR ALL TO barakah_app
  USING (branch_visible(branch_id) OR COALESCE(other_branch_ids && active_branch_ids(), false))
  WITH CHECK (branch_visible(branch_id));

DROP POLICY IF EXISTS branch_isolation ON journal_lines;
CREATE POLICY branch_isolation ON journal_lines AS RESTRICTIVE FOR SELECT TO barakah_app
  USING ((SELECT active_branch_ids()) IS NULL
         OR EXISTS (SELECT 1 FROM journal_entries e
                     WHERE e.tenant_id = journal_lines.tenant_id AND e.id = journal_lines.entry_id
                       AND branch_visible(COALESCE(journal_lines.branch_id, e.branch_id))));
