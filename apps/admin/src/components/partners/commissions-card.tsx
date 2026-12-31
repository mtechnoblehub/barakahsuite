'use client';

import {
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  RowActions,
  Skeleton,
  StatusBadge,
  TextAreaField,
  useToast,
} from '@barakah/ui';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { PAGE_SIZE, Pager } from '@/components/console';
import { act, get } from '@/lib/api';

interface CommissionRow {
  id: string;
  agent_name: string;
  referral_code: string;
  company_name: string;
  gross_amount_kobo: string;
  commission_amount_kobo: string;
  status: string;
}

/** Every commission earned, and the way to take one back when the business got its money back. */
export function CommissionsCard({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<CommissionRow[] | null>(null);
  const [total, setTotal] = useState<number>();
  const [offset, setOffset] = useState(0);
  const [target, setTarget] = useState<CommissionRow | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await get<{ commissions: CommissionRow[]; total: number }>(
        `/admin/agents/commissions?limit=${PAGE_SIZE}&offset=${offset}`,
      );
      setRows(r.commissions);
      setTotal(r.total);
    } catch (err) {
      setRows([]);
      toast((err as Error).message, 'danger');
    }
  }, [offset, toast]);
  useEffect(() => void load(), [load]);

  async function onReverse(e: FormEvent) {
    e.preventDefault();
    if (!target) return;
    setBusy(true);
    try {
      await act('POST', `/admin/partner-hub/commissions/${target.id}/reverse`, {
        reason: reason.trim(),
      });
      toast('Commission reversed', 'success');
      setTarget(null);
      await load();
      onChanged();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Commissions">
      {!rows ? (
        <Skeleton lines={4} />
      ) : rows.length === 0 ? (
        <EmptyState icon="banknote" title="No commissions yet" />
      ) : (
        <div className="table-wrap stack">
          <table className="table">
            <thead>
              <tr>
                <th>Partner</th>
                <th>Business</th>
                <th className="num-col">Payment</th>
                <th className="num-col">Commission</th>
                <th>Status</th>
                <th className="num-col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td>
                    <strong>{c.agent_name}</strong> ({c.referral_code})
                  </td>
                  <td>{c.company_name}</td>
                  <td className="num num-col">{formatNaira(c.gross_amount_kobo)}</td>
                  <td className="num num-col">{formatNaira(c.commission_amount_kobo)}</td>
                  <td>
                    <StatusBadge status={c.status} />
                  </td>
                  <td className="num-col">
                    <RowActions
                      title={c.agent_name}
                      sub={c.company_name}
                      actions={[
                        {
                          label: 'Reverse',
                          danger: true,
                          hidden: c.status === 'reversed',
                          onSelect: () => {
                            setTarget(c);
                            setReason('');
                          },
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pager total={total} offset={offset} onChange={setOffset} noun="commissions" />

      <Modal open={Boolean(target)} title="Reverse this commission" onClose={() => setTarget(null)}>
        <form onSubmit={onReverse} className="stack-form">
          <p className="small muted">
            Use this when {target?.company_name} got their money back. It takes the commission off
            the partner&rsquo;s balance, and the recruiting partner&rsquo;s share of the same
            payment. If it was already paid out, it comes off what they earn next.
          </p>
          <TextAreaField
            label="Reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            minLength={4}
            maxLength={400}
            required
          />
          <Button type="submit" variant="danger" loading={busy}>
            Reverse commission
          </Button>
        </form>
      </Modal>
    </Card>
  );
}
