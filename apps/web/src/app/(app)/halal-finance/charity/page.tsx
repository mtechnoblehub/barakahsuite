'use client';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  TextField,
} from '@barakah/ui';
import { type FormEvent, useState } from 'react';
import { PaidFromFields } from '@/components/foundation/fund-fields';
import { Actions, formStyle, useSave } from '@/components/foundation/forms';
import { ExportRows, nairaCell } from '@/components/list-export';
import { api } from '@/lib/api';
import { today } from '@/lib/foundation';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Payment {
  id: string;
  payment_no: string;
  kind: 'sadaqah' | 'waqf';
  recipient: string;
  amount_kobo: string;
  paid_date: string;
  method: string;
  reference: string | null;
  notes: string | null;
}
const KIND = { sadaqah: 'Sadaqah', waqf: 'Waqf' } as const;

export default function CharityGivenPage() {
  const { can } = useSession();
  const allowed = can('islamic:donation:read');
  const q = useApi<{ payments: Payment[] }>('/islamic/charity', undefined, { enabled: allowed });
  const [open, setOpen] = useState(false);
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see this. Ask the owner.</Alert>;
  return (
    <>
      <PageHead
        title="Charity given"
        sub="Sadaqah and Waqf the business gives from its own money. Each is recorded as an expense."
        actions={
          <div className="actions">
            <ExportRows
              fileName="charity-given"
              rows={q.data?.payments}
              columns={[
                { title: 'Number', value: (r) => r.payment_no },
                { title: 'Date', value: (r) => r.paid_date },
                { title: 'Kind', value: (r) => KIND[r.kind] },
                { title: 'Given to', value: (r) => r.recipient },
                { title: 'Amount', value: (r) => nairaCell(r.amount_kobo) },
                { title: 'Reference', value: (r) => r.reference ?? '' },
              ]}
            />
            {can('islamic:disbursement:approve') && (
              <Button onClick={() => setOpen(true)}>Record charity given</Button>
            )}
          </div>
        }
      />
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.payments.length === 0 ? (
        <EmptyState icon="heart-handshake" title="Nothing given yet">
          Money given to people in need, a mosque or a Waqf appears here.
        </EmptyState>
      ) : (
        <Card>
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Given to</th>
                  <th>Kind</th>
                  <th className="num-col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {q.data.payments.map((p) => (
                  <tr key={p.id}>
                    <td>
                      {p.paid_date}
                      <div className="small muted num">{p.payment_no}</div>
                    </td>
                    <td>
                      {p.recipient}
                      {(p.reference || p.notes) && (
                        <div className="small muted">
                          {[p.reference, p.notes].filter(Boolean).join(', ')}
                        </div>
                      )}
                    </td>
                    <td>{KIND[p.kind]}</td>
                    <td className="num num-col">
                      <Money kobo={p.amount_kobo} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {open && <GiveModal onClose={() => setOpen(false)} />}
    </>
  );
}

function GiveModal({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<'sadaqah' | 'waqf'>('sadaqah');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today());
  const [method, setMethod] = useState<'cash' | 'bank_transfer'>('bank_transfer');
  const [bank, setBank] = useState('');
  const [reference, setReference] = useState('');
  const { busy, run } = useSave();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(
      () =>
        api('/islamic/charity', {
          method: 'POST',
          body: {
            kind,
            recipient,
            amountKobo: (parseNairaToKobo(amount) ?? 0n).toString(),
            date,
            method,
            bankAccountId: method === 'bank_transfer' && bank ? bank : undefined,
            reference: reference.trim() || undefined,
          },
        }),
      'Recorded in your books',
    );
    if (ok) onClose();
  };
  return (
    <Modal open onClose={onClose} title="Record charity given">
      <form onSubmit={submit} style={formStyle}>
        <SelectField
          label="Kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as 'sadaqah' | 'waqf')}
        >
          <option value="sadaqah">Sadaqah</option>
          <option value="waqf">Waqf given to another organisation</option>
        </SelectField>
        <TextField
          label="Given to"
          required
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
        />
        <div className="form-row">
          <MoneyField
            label="Amount"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <TextField
            label="Date"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <PaidFromFields
          label="Paid by"
          method={method}
          onMethod={setMethod}
          bankAccountId={bank}
          onBank={setBank}
        />
        <TextField
          label="Reference (optional)"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
        />
        <Actions onCancel={onClose} busy={busy} label="Record" />
      </form>
    </Modal>
  );
}
