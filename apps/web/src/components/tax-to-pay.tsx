'use client';
import { ACCOUNT_MAPPING_KEYS, type AccountMappingKey } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  formatNaira,
  Modal,
  Money,
  parseNairaToKobo,
  TextField,
  useToast,
} from '@barakah/ui';
import { useState } from 'react';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { BankSelect } from '@/components/bank-select';
import { ReasonModal } from '@/components/credit-refund';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface TaxRow {
  tax: string;
  label: string;
  owed: string;
  credits: Array<{ key: AccountMappingKey; available: string }>;
}
interface TaxPayment {
  id: string;
  number: string;
  label: string;
  date: string;
  period: string | null;
  settled: string;
  amount: string;
  status: 'posted' | 'reversed';
}

interface TaxRefund {
  id: string;
  number: string;
  label: string;
  date: string;
  period: string | null;
  amount: string;
  status: 'posted' | 'reversed';
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** What the books say is owed to the tax authorities, and paying it over. */
export function TaxToPay() {
  const { can } = useSession();
  const toast = useToast();
  const act = useSubmit();
  const q = useApi<{
    taxes: TaxRow[];
    payments: TaxPayment[];
    refundable: Array<{ key: string; label: string; available: string }>;
    refunds: TaxRefund[];
  }>('/accounting/tax-payments', undefined, { enabled: can('accounting:payment:read') });
  const [action, setAction] = useState<FormAction | null>(null);
  const [row, setRow] = useState<TaxRow | null>(null);
  const [amount, setAmount] = useState('');
  const [credits, setCredits] = useState<Record<string, string>>({});
  const [method, setMethod] = useState('bank_transfer');
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [period, setPeriod] = useState('');
  const [reference, setReference] = useState('');
  const [undo, setUndo] = useState<TaxPayment | null>(null);
  const [reason, setReason] = useState('');
  if (!can('accounting:payment:read')) return null;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const taxes = q.data?.taxes.filter((t) => t.owed !== '0') ?? [];
  const payments = q.data?.payments ?? [];
  const mayPay = can('accounting:payment:approve');
  const refundable = q.data?.refundable ?? [];
  const refunds = q.data?.refunds ?? [];
  const recordRefund = (): FormAction => ({
    title: 'Record a tax refund',
    intro:
      'For money the tax authority has paid back to you. It is not income: it uses up the tax credit it came from.',
    path: '/accounting/tax-refunds',
    submit: 'Record refund',
    done: 'Tax refund recorded',
    fields: [
      {
        name: 'source',
        label: 'What was refunded',
        kind: 'select',
        value: refundable[0]?.key,
        options: refundable.map((r) => ({
          value: r.key,
          label: `${r.label} (${formatNaira(r.available)} available)`,
        })),
      },
      { name: 'amount', label: 'Amount received (₦)', kind: 'money' },
      { name: 'date', label: 'Date received', kind: 'date' },
      { name: 'bankAccountId', label: 'Paid into', kind: 'bank' },
      {
        name: 'period',
        label: 'For the period',
        optional: true,
        hint: 'For example, November 2026.',
      },
      { name: 'reference', label: 'Reference', optional: true },
    ],
    extra: { method: 'bank_transfer' },
  });

  const start = (t: TaxRow) => {
    // use up what can be claimed first, and pay the rest
    let left = BigInt(t.owed);
    const use: Record<string, string> = {};
    for (const c of t.credits) {
      const take = min(BigInt(c.available), left);
      use[c.key] = take > 0n ? formatNaira(take.toString(), { symbol: false }) : '';
      left -= take;
    }
    setCredits(use);
    setAmount(formatNaira(left.toString(), { symbol: false }));
    setPeriod('');
    setReference('');
    setRow(t);
  };
  const kobo = amount.trim() === '' ? 0n : parseNairaToKobo(amount);
  const used = row
    ? row.credits.map((c) => {
        const v = credits[c.key]?.trim() ? parseNairaToKobo(credits[c.key]!) : 0n;
        return { ...c, value: v, bad: v === null || v < 0n || v > BigInt(c.available) };
      })
    : [];
  const total = (kobo ?? 0n) + used.reduce((s, c) => s + (c.value ?? 0n), 0n);
  const tooMuch = row !== null && total > BigInt(row.owed);

  const pay = () =>
    void act.run(async () => {
      await api('/accounting/tax-payments', {
        method: 'POST',
        body: {
          tax: row!.tax,
          date,
          amount: kobo!.toString(),
          credits: Object.fromEntries(
            used.filter((c) => (c.value ?? 0n) > 0n).map((c) => [c.key, c.value!.toString()]),
          ),
          method,
          ...(method !== 'cash' && bankId ? { bankAccountId: bankId } : {}),
          ...(period.trim() ? { period: period.trim() } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
      });
      await q.refetch();
      setRow(null);
      toast('Tax payment recorded', 'success');
    });

  return (
    <>
      <Card title="Tax to pay over">
        {taxes.length === 0 ? (
          <p className="muted small">Your books show no tax waiting to be paid.</p>
        ) : (
          <ul className="list">
            {taxes.map((t) => (
              <li key={t.tax}>
                <strong>{t.label}</strong>
                <span style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <Money kobo={t.owed} />
                  {mayPay && (
                    <Button small variant="secondary" onClick={() => start(t)}>
                      Record payment
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        {payments.length > 0 && (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Tax payments">
            <table className="table">
              <caption className="visually-hidden">Tax payments</caption>
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Date</th>
                  <th>Tax</th>
                  <th>Period</th>
                  <th className="num-col">Tax cleared</th>
                  <th className="num-col">Money paid</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {payments.map((p) => (
                  <tr key={p.id}>
                    <td>{p.number}</td>
                    <td>{showDate(p.date)}</td>
                    <td>{p.label}</td>
                    <td>{p.period ?? '—'}</td>
                    <td className="num-col">
                      <Money kobo={p.settled} />
                    </td>
                    <td className="num-col">
                      <Money kobo={p.amount} />
                    </td>
                    <td>
                      {p.status === 'reversed' ? (
                        <Badge tone="neutral">Reversed</Badge>
                      ) : (
                        mayPay && (
                          <Button
                            small
                            variant="ghost"
                            onClick={() => {
                              setReason('');
                              setUndo(p);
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
        )}
        <Modal open={row !== null} onClose={() => setRow(null)} title={`Pay ${row?.label ?? ''}`}>
          <div className="stack">
            <p className="small muted">
              Your books show {formatNaira(row?.owed ?? '0')} to pay. This records a payment you
              have made; it does not send any money.
            </p>
            {used.map((c) => (
              <TextField
                key={c.key}
                label={`Use: ${ACCOUNT_MAPPING_KEYS[c.key].label} (₦)`}
                inputMode="decimal"
                value={credits[c.key] ?? ''}
                onChange={(e) => setCredits((v) => ({ ...v, [c.key]: e.target.value }))}
                hint={`${formatNaira(c.available)} available`}
                error={c.bad ? `Not more than ${formatNaira(c.available)}.` : undefined}
              />
            ))}
            <TextField
              label="Money paid (₦)"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              error={
                kobo === null
                  ? 'Enter an amount, for example 25,000.00.'
                  : tooMuch
                    ? `Together this is more than the ${formatNaira(row!.owed)} owed.`
                    : undefined
              }
            />
            <BankSelect
              label="Paid from"
              method={method}
              value={bankId}
              onChange={setBankId}
              onMethod={setMethod}
            />
            <TextField
              label="Payment date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
            <TextField
              label="For the period"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              hint="Optional, for example November 2026."
            />
            <TextField
              label="Reference"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              hint="Optional: the receipt or payment number."
            />
            <div className="actions" style={{ justifyContent: 'flex-end' }}>
              <Button variant="ghost" onClick={() => setRow(null)}>
                Cancel
              </Button>
              <Button
                loading={act.pending}
                disabled={
                  kobo === null || total <= 0n || tooMuch || used.some((c) => c.bad) || !date
                }
                onClick={pay}
              >
                Record payment
              </Button>
            </div>
          </div>
        </Modal>
        <ReasonModal
          open={undo !== null}
          title={`Reverse tax payment ${undo?.number ?? ''}`}
          text="The tax becomes owed again, and the money and credits go back where they came from in your books."
          reason={reason}
          onReason={setReason}
          onClose={() => setUndo(null)}
          pending={act.pending}
          onConfirm={() =>
            void act.run(async () => {
              await api(`/accounting/tax-payments/${undo!.id}/reverse`, {
                method: 'POST',
                body: { reason: reason.trim() },
              });
              await q.refetch();
              setUndo(null);
              toast('Tax payment reversed', 'success');
            })
          }
        />
      </Card>
      {(refundable.length > 0 || refunds.length > 0) && (
        <Card title="Tax refunds">
          <p className="muted small">
            Money the tax authority pays back to you. Record it here, not as income.
          </p>
          {mayPay && refundable.length > 0 && (
            <div className="actions">
              <Button small variant="secondary" onClick={() => setAction(recordRefund())}>
                Record tax refund
              </Button>
            </div>
          )}
          {refunds.length > 0 && (
            <div className="table-wrap" tabIndex={0} role="region" aria-label="Tax refunds">
              <table className="table">
                <caption className="visually-hidden">Tax refunds</caption>
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Date</th>
                    <th>What was refunded</th>
                    <th>Period</th>
                    <th className="num-col">Amount</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {refunds.map((r) => (
                    <tr key={r.id}>
                      <td>{r.number}</td>
                      <td>{showDate(r.date)}</td>
                      <td>{r.label}</td>
                      <td>{r.period ?? '—'}</td>
                      <td className="num-col">
                        <Money kobo={r.amount} />
                      </td>
                      <td>
                        {r.status === 'reversed' ? (
                          <Badge tone="neutral">Reversed</Badge>
                        ) : (
                          mayPay && (
                            <Button
                              small
                              variant="ghost"
                              aria-label={`Reverse ${r.number}`}
                              onClick={() =>
                                setAction(
                                  reverseAction(
                                    `Reverse tax refund ${r.number}`,
                                    `/accounting/tax-refunds/${r.id}/reverse`,
                                    'The money leaves your books again, and the tax credit comes back.',
                                    'Tax refund reversed',
                                  ),
                                )
                              }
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
          )}
        </Card>
      )}
      {action && <ActionForm action={action} onClose={() => setAction(null)} />}
    </>
  );
}
