'use client';
import { RELATED_PARTY_TYPES, type RelatedPartyType } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  MoneyField,
  PageHead,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  parseNairaToKobo,
  plainLabel,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface RelatedParty {
  id: string;
  partyName: string;
  relationshipType: RelatedPartyType;
  effectiveDate: string;
  transactionType: string;
  description: string;
  amountKobo: string;
  outstandingBalanceKobo: string;
  disclosureNotes: string | null;
  status: 'active' | 'closed';
}

export default function RelatedPartiesPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const allowed = can('reports:report:read');
  const canEdit = can('accounting:period:approve');

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [partyName, setPartyName] = useState('');
  const [relationshipType, setRelationshipType] = useState<RelatedPartyType>('director');
  const [effectiveDate, setEffectiveDate] = useState(lagosToday());
  const [transactionType, setTransactionType] = useState('');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [outstanding, setOutstanding] = useState('');
  const [disclosureNotes, setDisclosureNotes] = useState('');

  const q = useApi<{ relatedParties: RelatedParty[] }>(
    '/accounting/reports/related-parties',
    undefined,
    { enabled: allowed },
  );

  if (!allowed) {
    return (
      <Alert tone="warning">You do not have permission to view the Related Parties register.</Alert>
    );
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const amtKobo = amount.trim() ? parseNairaToKobo(amount) : 0n;
    const outKobo = outstanding.trim() ? parseNairaToKobo(outstanding) : 0n;
    if (amtKobo === null || outKobo === null) {
      toast('Enter valid monetary amounts', 'danger');
      return;
    }
    setBusy(true);
    try {
      await api('/accounting/reports/related-parties', {
        method: 'POST',
        body: {
          partyName: partyName.trim(),
          relationshipType,
          effectiveDate,
          transactionType: transactionType.trim(),
          description: description.trim(),
          amountKobo: amtKobo.toString(),
          outstandingBalanceKobo: outKobo.toString(),
          disclosureNotes: disclosureNotes.trim() || undefined,
        },
      });
      toast('Related party record saved', 'success');
      setOpen(false);
      setPartyName('');
      setTransactionType('');
      setDescription('');
      setAmount('');
      setOutstanding('');
      setDisclosureNotes('');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function closeRecord(id: string) {
    setBusy(true);
    try {
      await api(`/accounting/reports/related-parties/${id}`, {
        method: 'PUT',
        body: { status: 'closed', outstandingBalanceKobo: '0' },
      });
      toast('Related party disclosure marked closed', 'success');
      await qc.invalidateQueries();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        title="Related Parties Register (IAS 24)"
        sub="Track directors, shareholders, key management, subsidiaries, associates, and family transactions/loans/guarantees for statutory disclosure."
        actions={
          canEdit ? (
            <Button small onClick={() => setOpen(true)}>
              Add related party
            </Button>
          ) : undefined
        }
      />

      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.relatedParties.length === 0 ? (
        <EmptyState title="No related party disclosures recorded">
          Record directors’ loans, guarantees, or affiliate transactions required under IAS 24.
        </EmptyState>
      ) : (
        <Card title="Disclosures register">
          <div className="table-wrap" tabIndex={0}>
            <table className="table">
              <thead>
                <tr>
                  <th>Party</th>
                  <th>Relationship</th>
                  <th>Effective</th>
                  <th>Transaction / Description</th>
                  <th className="num-col">Amount</th>
                  <th className="num-col">Outstanding</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.relatedParties.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.partyName}</strong>
                    </td>
                    <td>{plainLabel(r.relationshipType)}</td>
                    <td>{showDate(r.effectiveDate)}</td>
                    <td>
                      <strong>{r.transactionType}</strong>
                      <div className="muted small">{r.description}</div>
                      {r.disclosureNotes && (
                        <div className="muted small">Note: {r.disclosureNotes}</div>
                      )}
                    </td>
                    <td className="num-col">
                      <Money kobo={r.amountKobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={r.outstandingBalanceKobo} />
                    </td>
                    <td>
                      <Badge tone={r.status === 'active' ? 'warning' : 'neutral'}>
                        {plainLabel(r.status)}
                      </Badge>
                    </td>
                    <td>
                      {r.status === 'active' && canEdit && (
                        <Button
                          small
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void closeRecord(r.id)}
                        >
                          Close
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Add Related Party Disclosure">
        <form onSubmit={handleCreate} style={{ display: 'grid', gap: 12 }}>
          <TextField
            label="Party name"
            required
            value={partyName}
            onChange={(e) => setPartyName(e.target.value)}
          />
          <SelectField
            label="Relationship type"
            value={relationshipType}
            onChange={(e) => setRelationshipType(e.target.value as RelatedPartyType)}
          >
            {RELATED_PARTY_TYPES.map((t) => (
              <option key={t} value={t}>
                {plainLabel(t)}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Effective date"
            type="date"
            required
            value={effectiveDate}
            onChange={(e) => setEffectiveDate(e.target.value)}
          />
          <TextField
            label="Transaction / arrangement type"
            required
            placeholder="e.g. Director loan, Personal guarantee, Affiliate supply"
            value={transactionType}
            onChange={(e) => setTransactionType(e.target.value)}
          />
          <TextAreaField
            label="Description"
            required
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <MoneyField
            label="Transaction amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <MoneyField
            label="Outstanding balance"
            value={outstanding}
            onChange={(e) => setOutstanding(e.target.value)}
          />
          <TextAreaField
            label="Statutory disclosure notes"
            rows={2}
            value={disclosureNotes}
            onChange={(e) => setDisclosureNotes(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Save disclosure
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
