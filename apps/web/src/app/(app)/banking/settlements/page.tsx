'use client';
import { SETTLEMENT_CHANNELS, type SettlementChannel } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  PageHead,
  parseNairaToKobo,
  SelectField,
  Skeleton,
  Stat,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { AdjustmentsTable, useAdjustments } from '@/components/adjustments';
import { BankSelect } from '@/components/bank-select';
import { ReasonModal } from '@/components/credit-refund';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Payout {
  id: string;
  number: string;
  channel: SettlementChannel;
  date: string;
  bank: string | null;
  gross: string;
  fee: string;
  net: string;
  status: 'posted' | 'reversed';
  receipts: number;
}
interface Overview {
  enabled: boolean;
  totals: Record<SettlementChannel, string>;
  waiting: Array<{
    id: string;
    number: string;
    date: string;
    amount: string;
    channel: SettlementChannel;
    contact: string;
  }>;
  settlements: Payout[];
}

export default function SettlementsPage() {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const act = useSubmit();
  const q = useApi<Overview>('/accounting/settlements', undefined, {
    enabled: can('accounting:payment:read'),
  });
  const disputes = useAdjustments({ group: 'chargeback' });
  const [pickedChannel, setChannel] = useState<SettlementChannel | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [received, setReceived] = useState('');
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [reference, setReference] = useState('');
  const [undo, setUndo] = useState<Payout | null>(null);
  const [reason, setReason] = useState('');

  const head = (
    <PageHead
      title="Card and online payouts"
      sub="Card, POS and online payments wait here until the bank pays them out to you, less its fee."
      actions={
        q.data && can('accounting:account:edit') ? (
          <Button
            variant="secondary"
            loading={act.pending}
            onClick={() =>
              void act.run(async () => {
                await api('/accounting/settlements/setting', {
                  method: 'PUT',
                  body: { enabled: !q.data!.enabled },
                });
                await qc.invalidateQueries();
                toast(q.data!.enabled ? 'Payout tracking is off' : 'Payout tracking is on');
              })
            }
          >
            {q.data.enabled ? 'Turn tracking off' : 'Turn tracking on'}
          </Button>
        ) : undefined
      }
    />
  );
  if (!can('accounting:payment:read'))
    return (
      <>
        {head}
        <Alert tone="warning">You do not have permission to see payments.</Alert>
      </>
    );
  if (q.isPending)
    return (
      <>
        {head}
        <Skeleton lines={5} />
      </>
    );
  if (q.isError)
    return (
      <>
        {head}
        <Alert tone="danger">{q.error.message}</Alert>
      </>
    );
  const o = q.data;
  const channel: SettlementChannel =
    pickedChannel ?? (o.totals.pos === '0' && o.totals.gateway !== '0' ? 'gateway' : 'pos');
  const waiting = o.waiting.filter((r) => r.channel === channel);
  const chosen = waiting.filter((r) => picked.has(r.id));
  const gross = chosen.reduce((s, r) => s + BigInt(r.amount), 0n);
  const net = parseNairaToKobo(received);
  const tooMuch = net !== null && net > gross;
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const all = waiting.length > 0 && chosen.length === waiting.length;

  return (
    <>
      {head}
      {!o.enabled && (
        <Alert tone="info">
          Tracking is off, so card and online payments are recorded straight into your bank account.
          Turn it on if your bank pays them out later, or takes a fee first.
        </Alert>
      )}
      <div className="stats">
        {(Object.keys(SETTLEMENT_CHANNELS) as SettlementChannel[]).map((c) => (
          <Stat
            key={c}
            label={SETTLEMENT_CHANNELS[c]}
            icon="hourglass"
            value={<Money kobo={o.totals[c]} />}
            hint="Waiting to be paid out"
          />
        ))}
      </div>
      <Card title="Waiting to be paid out">
        <SelectField
          label="Type of payment"
          value={channel}
          onChange={(e) => {
            setChannel(e.target.value as SettlementChannel);
            setPicked(new Set());
          }}
        >
          {Object.entries(SETTLEMENT_CHANNELS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </SelectField>
        {waiting.length === 0 ? (
          <EmptyState icon="wallet" title="Nothing is waiting">
            Payments of this type show here until you record the payout.
          </EmptyState>
        ) : (
          <>
            <div
              className="table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Receipts waiting to be paid out"
            >
              <table className="table">
                <caption className="visually-hidden">Receipts waiting to be paid out</caption>
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        aria-label="Choose all"
                        checked={all}
                        onChange={() =>
                          setPicked(all ? new Set() : new Set(waiting.map((r) => r.id)))
                        }
                      />
                    </th>
                    <th>Receipt</th>
                    <th>Date</th>
                    <th>Customer</th>
                    <th className="num-col">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {waiting.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Choose ${r.number}`}
                          checked={picked.has(r.id)}
                          onChange={() => toggle(r.id)}
                        />
                      </td>
                      <td>
                        <Link className="link" href={`/accounting/receipts/${r.id}`}>
                          {r.number}
                        </Link>
                      </td>
                      <td>{showDate(r.date)}</td>
                      <td>{r.contact}</td>
                      <td className="num-col">
                        <Money kobo={r.amount} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {can('accounting:payment:create') && (
              <Button
                disabled={!chosen.length}
                onClick={() => {
                  setReceived(formatNaira(gross.toString(), { symbol: false }));
                  setReference('');
                  setOpen(true);
                }}
              >
                Record payout{chosen.length ? ` of ${formatNaira(gross.toString())}` : ''}
              </Button>
            )}
          </>
        )}
      </Card>
      {o.settlements.length > 0 && (
        <Card title="Payouts recorded">
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Payouts recorded">
            <table className="table">
              <caption className="visually-hidden">Payouts recorded</caption>
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Date</th>
                  <th>Type</th>
                  <th className="num-col">Payments</th>
                  <th className="num-col">Fee</th>
                  <th className="num-col">Received</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {o.settlements.map((s) => (
                  <tr key={s.id}>
                    <td>{s.number}</td>
                    <td>{showDate(s.date)}</td>
                    <td>{SETTLEMENT_CHANNELS[s.channel]}</td>
                    <td className="num-col">
                      <Money kobo={s.gross} />
                    </td>
                    <td className="num-col">
                      <Money kobo={s.fee} />
                    </td>
                    <td className="num-col">
                      <Money kobo={s.net} />
                    </td>
                    <td>
                      {s.status === 'reversed' ? (
                        <Badge tone="neutral">Reversed</Badge>
                      ) : (
                        can('accounting:payment:approve') && (
                          <Button
                            small
                            variant="ghost"
                            onClick={() => {
                              setReason('');
                              setUndo(s);
                            }}
                          >
                            Reverse
                          </Button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {(disputes.data?.adjustments.length ?? 0) > 0 && (
        <Card title="Disputed payments">
          <p className="muted small">
            Payments the bank took back after a customer complained. To add one, open its receipt.
          </p>
          <AdjustmentsTable rows={disputes.data!.adjustments} caption="Disputed payments" />
        </Card>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="Record a payout">
        <div className="stack">
          <p className="small muted">
            {chosen.length} payment{chosen.length === 1 ? '' : 's'}, {formatNaira(gross.toString())}{' '}
            in all.
          </p>
          <TextField
            label="Amount that reached your bank (₦)"
            inputMode="decimal"
            value={received}
            onChange={(e) => setReceived(e.target.value)}
            required
            hint={
              net !== null && !tooMuch
                ? `Fee: ${formatNaira((gross - net).toString())}`
                : 'The difference is recorded as the fee.'
            }
            error={tooMuch ? `Not more than ${formatNaira(gross.toString())}.` : undefined}
          />
          <BankSelect
            label="Paid into"
            method="bank_transfer"
            value={bankId}
            onChange={setBankId}
          />
          <TextField
            label="Payout date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            required
          />
          <TextField
            label="Reference"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            hint="Optional: from your bank statement."
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={act.pending}
              disabled={net === null || net < 0n || tooMuch || !date}
              onClick={() =>
                void act.run(async () => {
                  await api('/accounting/settlements', {
                    method: 'POST',
                    body: {
                      channel,
                      receiptIds: chosen.map((r) => r.id),
                      date,
                      received: net!.toString(),
                      ...(bankId ? { bankAccountId: bankId } : {}),
                      ...(reference.trim() ? { reference: reference.trim() } : {}),
                    },
                  });
                  await qc.invalidateQueries();
                  setPicked(new Set());
                  setOpen(false);
                  toast('Payout recorded', 'success');
                })
              }
            >
              Record payout
            </Button>
          </div>
        </div>
      </Modal>
      <ReasonModal
        open={undo !== null}
        title={`Reverse payout ${undo?.number ?? ''}`}
        text="The payments go back to waiting to be paid out."
        reason={reason}
        onReason={setReason}
        onClose={() => setUndo(null)}
        pending={act.pending}
        onConfirm={() =>
          void act.run(async () => {
            await api(`/accounting/settlements/${undo!.id}/reverse`, {
              method: 'POST',
              body: { reason: reason.trim() },
            });
            await qc.invalidateQueries();
            setUndo(null);
            toast('Payout reversed', 'success');
          })
        }
      />
    </>
  );
}
