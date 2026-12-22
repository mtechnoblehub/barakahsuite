-- Staff delete a business with a reason. For 30 days it can be restored as it was; after that a job closes it for good.
-- Its records are never erased: a closed business keeps its ledgers, invoices and payroll for record-keeping.

ALTER TABLE tenants DROP CONSTRAINT tenants_status_check;
ALTER TABLE tenants ADD CONSTRAINT tenants_status_check
  CHECK (status IN ('active', 'suspended', 'deleted', 'closed'));

ALTER TABLE tenants
  -- the last moment it can be restored; set only while deleted
  ADD COLUMN restore_until        TIMESTAMPTZ,
  -- what a restore puts back, so deleting a suspended business and restoring it does not lift the suspension
  ADD COLUMN status_before_delete TEXT CHECK (status_before_delete IN ('active', 'suspended')),
  ADD CONSTRAINT tenants_deleted_restorable
    CHECK ((status = 'deleted') = (restore_until IS NOT NULL AND status_before_delete IS NOT NULL));

CREATE INDEX tenants_restore_until_idx ON tenants (restore_until) WHERE status = 'deleted';

GRANT UPDATE (restore_until, status_before_delete) ON tenants TO barakah_platform;

-- Delete replaces "Close for good" in the console. A close request still waiting for approval is withdrawn.
UPDATE platform_approvals
   SET status = 'cancelled',
       decision_note = 'Withdrawn: closing a business was replaced by Delete, which can be restored for 30 days'
 WHERE action = 'close_company' AND status = 'pending';
