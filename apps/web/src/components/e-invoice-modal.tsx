'use client';
import { Alert, Button, Modal, SelectField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import type { InvoiceRow } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

/** Prepares an issued invoice in the NRS layout. Sending it is a step of its own. */
export function EInvoiceModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [id, setId] = useState('');
  const q = useApi<{ invoices: InvoiceRow[] }>('/accounting/invoices', { limit: 100 });
  // a draft or a cancelled invoice cannot be one
  const rows = (q.data?.invoices ?? []).filter(
    (r) => r.number && !['draft', 'cancelled'].includes(r.status),
  );
  return (
    <Modal open onClose={onClose} title="Prepare an e-invoice">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void s.run(async () => {
            await api('/accounting/tax-compliance/e-invoices', {
              method: 'POST',
              body: { sourceType: 'sales_invoice', sourceId: id },
            });
            await qc.invalidateQueries();
            toast('E-invoice prepared', 'success');
            onClose();
          });
        }}
      >
        <p className="small muted">
          The document is written in the layout NRS asks for and kept under Tax compliance. Nothing
          is sent until you choose Send to NRS there.
        </p>
        {q.isError && <Alert tone="danger">Could not load your invoices.</Alert>}
        <SelectField
          label="Invoice"
          value={id}
          onChange={(e) => setId(e.target.value)}
          hint="Your latest issued invoices. For a credit note, open it and prepare it there."
          required
        >
          <option value="">Choose one</option>
          {rows.map((r) => (
            <option key={r.id} value={r.id}>
              {r.number} {r.contact.name}
            </option>
          ))}
        </SelectField>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending} disabled={!id}>
            Prepare
          </Button>
        </div>
      </form>
    </Modal>
  );
}
