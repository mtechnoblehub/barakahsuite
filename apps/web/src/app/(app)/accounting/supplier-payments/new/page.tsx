'use client';
import { PaymentMethodSelect, type PickedMethod } from '@/components/payment-method-select';
import {
  Alert,
  Button,
  Card,
  formatNaira,
  PageHead,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useRef, useState, useCallback } from 'react';
import { api, newIdempotencyKey } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { BankSelect } from '@/components/bank-select';
import { ContactModal } from '@/components/contact-modal';
import { CurrencyFields, useMoneyCurrency } from '@/components/currency-fields';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { BillRow, Contact, SupplierPayment } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

function NewPayment() {
  const { can } = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const suppliers = useApi<{ contacts: Contact[] }>('/accounting/contacts', {
    kind: 'supplier',
    active: 'true',
    limit: 200,
  });
  const [contactId, setContactId] = useState(params.get('contactId') ?? '');
  const [newSupplierOpen, setNewSupplierOpen] = useState(false);
  const preset = params.get('amount');
  const [amount, setAmount] = useState(
    preset && /^\d+$/.test(preset) ? formatNaira(preset, { symbol: false }) : '',
  );
  const [amountTyped, setAmountTyped] = useState(Boolean(preset));
  const cur = useMoneyCurrency(
    params.get('currency')
      ? { currency: params.get('currency')!, rate: params.get('rate') ?? '' }
      : null,
  );
  const openQ = useApi<{ bills: BillRow[] }>(
    '/accounting/bills',
    { contactId, limit: 100 },
    { enabled: Boolean(contactId) && can('accounting:bill:read') },
  );
  const owing = (openQ.data?.bills ?? [])
    .filter((b) => (b.foreign?.currency ?? 'NGN') === cur.code)
    .map((b) =>
      b.foreign ? { ...b, total: b.foreign.total, outstanding: b.foreign.outstanding } : b,
    )
    .filter(
      (b) => ['posted', 'partially_paid', 'overdue'].includes(b.status) && b.outstanding !== '0',
    )
    .sort(
      (a, b) =>
        a.dueDate.localeCompare(b.dueDate) || (a.number ?? '').localeCompare(b.number ?? ''),
    );

  const [applied, setApplied] = useState<Record<string, string>>({});
  const [allocTouched, setAllocTouched] = useState(false);

  const [method, setMethod] = useState('bank_transfer');
  const [methodId, setMethodId] = useState<string>('');
  const pickMethod = useCallback((m: PickedMethod) => {
    setMethodId(m.id);
    setMethod(m.kind);
  }, []);
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(lagosToday());
  const [reference, setReference] = useState('');
  const [wht, setWht] = useState('');
  const [tried, setTried] = useState(false);
  const key = useRef(newIdempotencyKey());
  const s = useSubmit();

  if (!can('accounting:payment:create'))
    return (
      <Alert tone="warning">
        You do not have permission to make payments. Ask the owner or an administrator.
      </Alert>
    );

  const kobo = parseNairaToKobo(amount);
  const whtKobo = wht.trim() === '' ? 0n : parseNairaToKobo(wht);
  const badWht =
    whtKobo === null || whtKobo < 0n || (kobo !== null && whtKobo >= kobo && whtKobo > 0n);

  const appliedKobo = (id: string) => {
    const t = applied[id]?.trim();
    return t ? parseNairaToKobo(t) : 0n;
  };
  const billError = (b: BillRow) => {
    const v = appliedKobo(b.id);
    if (v === null) return 'Enter an amount.';
    if (v > BigInt(b.outstanding)) return `Not more than ${cur.show(b.outstanding)}.`;
    return undefined;
  };
  const chosen = owing
    .map((b) => ({ billId: b.id, kobo: appliedKobo(b.id) }))
    .filter((x) => x.kobo !== null && x.kobo > 0n) as Array<{ billId: string; kobo: bigint }>;
  const allocSum = chosen.reduce((a, x) => a + x.kobo, 0n);
  const allocInvalid = owing.some((b) => Boolean(billError(b)));
  const overAllocated = kobo !== null && allocSum > kobo;

  const setBillAmount = (id: string, val: string) => {
    const next = { ...applied, [id]: val };
    setApplied(next);
    setAllocTouched(true);
    if (!amountTyped) {
      let total = 0n;
      for (const b of owing) {
        const v = next[b.id]?.trim();
        const k = v ? parseNairaToKobo(v) : 0n;
        if (k && k > 0n) total += k;
      }
      setAmount(total > 0n ? formatNaira(total.toString(), { symbol: false }) : '');
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (
      !contactId ||
      kobo === null ||
      kobo <= 0n ||
      badWht ||
      cur.invalid ||
      allocInvalid ||
      overAllocated
    )
      return;
    void s.run(async () => {
      const p = await api<SupplierPayment>('/accounting/supplier-payments', {
        method: 'POST',
        idempotencyKey: key.current,
        body: {
          contactId,
          paymentDate: date,
          method,
          ...(methodId ? { paymentMethodId: methodId } : {}),
          amount: kobo.toString(),
          ...cur.body,
          ...(whtKobo ? { whtAmount: whtKobo.toString() } : {}),
          ...(method !== 'cash' && bankId ? { bankAccountId: bankId } : {}),
          ...(allocTouched && chosen.length > 0
            ? { allocations: chosen.map((x) => ({ billId: x.billId, amount: x.kobo.toString() })) }
            : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
      });
      await qc.invalidateQueries();
      toast('Payment drafted. It now needs approval.');
      router.push(`/accounting/supplier-payments/${p.id}`);
    });
  };

  return (
    <>
      <PageHead
        title="New payment to a supplier"
        sub="Select a supplier and allocate this payment to specific bills, or leave blank to settle the oldest bills first."
      />
      <Card>
        <form onSubmit={submit} noValidate>
          <div className="form-grid">
            <div>
              <SelectField
                label="Supplier"
                value={contactId}
                onChange={(e) => {
                  setContactId(e.target.value);
                  setApplied({});
                  setAllocTouched(false);
                }}
                required
                error={tried && !contactId ? 'Choose who is being paid.' : undefined}
              >
                <option value="">Choose a supplier…</option>
                {suppliers.data?.contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectField>
              {can('accounting:contact:create') && (
                <div style={{ marginBlockStart: 6 }}>
                  <Button
                    type="button"
                    small
                    variant="secondary"
                    onClick={() => setNewSupplierOpen(true)}
                  >
                    + New supplier
                  </Button>
                </div>
              )}
            </div>
            <TextField
              label={`Amount (${cur.symbol.trim()})`}
              inputMode="decimal"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setAmountTyped(e.target.value.trim() !== '');
              }}
              required
              error={
                tried && (kobo === null || kobo <= 0n)
                  ? 'Enter an amount, for example 25,000.00.'
                  : undefined
              }
            />
            <TextField
              label={`Withholding tax to keep back (${cur.symbol.trim()})`}
              inputMode="decimal"
              value={wht}
              onChange={(e) => setWht(e.target.value)}
              hint={
                whtKobo && kobo && !badWht
                  ? `The supplier receives ${cur.show(kobo - whtKobo)}. You pay the rest to the tax authority.`
                  : 'Optional. Part of the amount above that you pay to the tax authority instead.'
              }
              error={
                badWht && wht.trim()
                  ? 'Enter an amount less than the one being settled.'
                  : undefined
              }
            />
            <CurrencyFields
              c={cur}
              tried={tried}
              hint="What the supplier is paid in. Their bills in this currency are settled."
              onSwitch={() => {
                setBankId('');
                setApplied({});
                setAllocTouched(false);
              }}
            />
            <PaymentMethodSelect value={methodId} kind={method} onChange={pickMethod} />
            <BankSelect
              label="Paid from"
              method={method}
              value={bankId}
              onChange={setBankId}
              onMethod={setMethod}
              currency={cur.code}
            />
            <TextField
              label="Payment date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
            <TextField
              label="Reference"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              hint="Optional: transfer reference or cheque number."
            />
          </div>

          {contactId && owing.length > 0 && (
            <div style={{ marginBlockStart: 16 }}>
              <h3 style={{ marginBlockEnd: 6 }}>Allocate to bills</h3>
              <p className="muted small" style={{ marginTop: 0 }}>
                Enter how much of this payment goes to each bill. Leave blank to settle the oldest
                bills automatically.
              </p>
              {overAllocated && (
                <Alert tone="danger">
                  Total allocated ({cur.show(allocSum)}) cannot exceed the payment amount (
                  {kobo !== null ? cur.show(kobo) : ''}).
                </Alert>
              )}
              <div className="table-wrap stack">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Bill</th>
                      <th>Due date</th>
                      <th className="num-col">Balance owed</th>
                      <th className="num-col">Pay now ({cur.symbol.trim()})</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {owing.map((b) => {
                      const err = billError(b);
                      return (
                        <tr key={b.id}>
                          <td>{b.number ?? 'Bill'}</td>
                          <td>{showDate(b.dueDate)}</td>
                          <td className="num-col">{cur.show(b.outstanding)}</td>
                          <td className="num-col">
                            <input
                              className="input"
                              inputMode="decimal"
                              aria-label={`Amount for bill ${b.number ?? b.id}`}
                              value={applied[b.id] ?? ''}
                              onChange={(e) => setBillAmount(b.id, e.target.value)}
                              placeholder="0.00"
                              aria-invalid={Boolean(err) || undefined}
                            />
                            {err && <div className="field-error small">{err}</div>}
                          </td>
                          <td>
                            <Button
                              type="button"
                              small
                              variant="secondary"
                              onClick={() =>
                                setBillAmount(b.id, formatNaira(b.outstanding, { symbol: false }))
                              }
                            >
                              Full
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="form-actions submit-first">
            <Button type="submit" loading={s.pending}>
              Save payment
            </Button>
            <Link className="btn btn-ghost" href="/accounting/supplier-payments">
              Cancel
            </Link>
          </div>
          <ContactModal
            kind="supplier"
            open={newSupplierOpen}
            onClose={() => setNewSupplierOpen(false)}
            onCreated={(c) => {
              setContactId(c.id);
              setApplied({});
              setAllocTouched(false);
            }}
          />
        </form>
      </Card>
    </>
  );
}

export default function NewPaymentPage() {
  return (
    <Suspense fallback={null}>
      <NewPayment />
    </Suspense>
  );
}
