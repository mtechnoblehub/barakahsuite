'use client';
import type { OwnerEntryKind } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Money,
  PageHead,
  Skeleton,
  Stat,
} from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import {
  ActionForm,
  type ActionField,
  type FormAction,
  reverseAction,
} from '@/components/action-form';
import { ExportRows } from '@/components/list-export';
import { PostingRequests } from '@/components/posting-requests';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Entry {
  id: string;
  number: string;
  kind: OwnerEntryKind;
  label: string;
  date: string;
  person: string | null;
  amount: string;
  wht: string;
  account: string | null;
  reference: string | null;
  status: 'posted' | 'reversed';
  owed: string;
}
interface Overview {
  capital: string;
  drawings: string;
  dividendsOwed: string;
  distributable: string;
  capitalAccounts: Array<{ id: string; name: string; main: boolean }>;
  entries: Entry[];
}

const PATH = '/accounting/owner-money';
const moneyFields = (which: 'Paid into' | 'Paid from'): ActionField[] => [
  {
    name: 'method',
    label: which === 'Paid into' ? 'How it came in' : 'How it was paid',
    kind: 'select',
    value: 'bank_transfer',
    options: [
      { value: 'bank_transfer', label: 'Bank transfer' },
      { value: 'cash', label: 'Cash' },
      { value: 'cheque', label: 'Cheque' },
    ],
  },
  { name: 'bankAccountId', label: which, kind: 'bank', when: (v) => v.method !== 'cash' },
];
const reference: ActionField = {
  name: 'reference',
  label: 'Reference',
  optional: true,
  hint: 'Transfer reference or cheque number.',
};

export default function OwnerMoneyPage() {
  const { can } = useSession();
  const mayRead = can('accounting:journal:read');
  const mayRecord = can('accounting:journal:approve');
  const q = useApi<Overview>(PATH, undefined, { enabled: mayRead });
  const [action, setAction] = useState<FormAction | null>(null);
  if (!mayRead)
    return <Alert tone="warning">You do not have permission to see the owner&rsquo;s money.</Alert>;
  const d = q.data;

  const moneyIn = (o: Overview): FormAction => ({
    title: 'Owner puts money in',
    intro: 'This is the owner’s own money, so it is not counted as sales or profit.',
    path: PATH,
    extra: { kind: 'money_in' },
    submit: 'Record money in',
    done: 'Money in recorded',
    fields: [
      { name: 'amount', label: 'Amount (₦)', kind: 'money' },
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'person', label: 'Who put it in', optional: true },
      ...moneyFields('Paid into'),
      {
        name: 'accountId',
        label: 'Kind of capital',
        kind: 'select',
        value: o.capitalAccounts.find((a) => a.main)?.id,
        options: o.capitalAccounts.map((a) => ({ value: a.id, label: a.name })),
        hint: 'For a company that sold shares, choose share capital.',
      },
      reference,
    ],
  });
  const moneyOut: FormAction = {
    title: 'Owner takes money out',
    intro:
      'For the owner’s personal use. It is not a business cost, so it does not reduce your profit. A company shares its profit as a dividend instead.',
    path: PATH,
    extra: { kind: 'money_out' },
    submit: 'Record money out',
    done: 'Money out recorded',
    fields: [
      { name: 'amount', label: 'Amount (₦)', kind: 'money' },
      { name: 'date', label: 'Date', kind: 'date' },
      { name: 'person', label: 'Who took it', optional: true },
      ...moneyFields('Paid from'),
      reference,
    ],
  };
  const declare = (o: Overview): FormAction => ({
    title: 'Declare a dividend',
    intro: `A dividend shares profit with shareholders. Your books show ${formatNaira(o.distributable)} of profit to share. This records what the company owes them; record the payment afterwards.`,
    path: PATH,
    extra: { kind: 'dividend' },
    submit: 'Declare dividend',
    done: 'Dividend declared',
    fields: [
      { name: 'amount', label: 'Total dividend (₦)', kind: 'money' },
      { name: 'date', label: 'Date declared', kind: 'date' },
      {
        name: 'person',
        label: 'For whom',
        optional: true,
        hint: 'A shareholder’s name, or leave blank for all of them.',
      },
      { ...reference, hint: 'For example, the date or number of the resolution.' },
    ],
  });
  const pay = (e: Entry): FormAction => ({
    title: `Pay dividend ${e.number}`,
    intro: `${formatNaira(e.owed)} is still to be paid. This records a payment you have made; it does not send any money.`,
    path: PATH,
    extra: { kind: 'dividend_payment', dividendId: e.id },
    submit: 'Record payment',
    done: 'Dividend payment recorded',
    fields: [
      {
        name: 'amount',
        label: 'Amount before tax (₦)',
        kind: 'money',
        value: formatNaira(e.owed, { symbol: false }),
      },
      {
        name: 'wht',
        label: 'Withholding tax kept back (₦)',
        kind: 'money',
        optional: true,
        hint: 'You pay this part to the tax authority. Ask your tax adviser for the rate.',
      },
      { name: 'date', label: 'Date paid', kind: 'date' },
      { name: 'person', label: 'Paid to', optional: true, value: e.person ?? '' },
      ...moneyFields('Paid from'),
      reference,
    ],
  });

  return (
    <>
      <PageHead
        title="Owner’s money"
        sub="Money the owners put in, take out, or receive as dividends. None of it is sales or a business cost."
        actions={
          d && (
            <div className="actions">
              <ExportRows
                fileName="owners-money"
                rows={d.entries}
                columns={[
                  { title: 'Number', value: (r) => r.number },
                  { title: 'Date', value: (r) => r.date },
                  { title: 'What', value: (r) => r.label },
                  { title: 'Who', value: (r) => r.person ?? '' },
                  { title: 'Amount (NGN)', value: (r) => Number(r.amount) / 100 },
                  { title: 'Tax kept back (NGN)', value: (r) => Number(r.wht) / 100 },
                  { title: 'Reference', value: (r) => r.reference ?? '' },
                  { title: 'Status', value: (r) => r.status },
                ]}
              />
              {mayRecord && (
                <>
                  <Button variant="secondary" onClick={() => setAction(declare(d))}>
                    Declare a dividend
                  </Button>
                  <Button variant="secondary" onClick={() => setAction(moneyOut)}>
                    Take money out
                  </Button>
                  <Button onClick={() => setAction(moneyIn(d))}>Put money in</Button>
                </>
              )}
            </div>
          )
        }
      />
      <PostingRequests kinds={['owner_money_out', 'dividend', 'dividend_payment']} />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats">
            <Stat icon="wallet" label="Put in by owners" value={<Money kobo={q.data.capital} />} />
            <Stat icon="banknote" label="Taken out" value={<Money kobo={q.data.drawings} />} />
            <Stat
              icon="trending-up"
              label="Profit that can be shared"
              value={<Money kobo={q.data.distributable} />}
            />
            <Stat
              icon="calculator"
              label="Dividends to pay"
              value={<Money kobo={q.data.dividendsOwed} />}
            />
          </div>
          <Card title="Records">
            {q.data.entries.length === 0 ? (
              <EmptyState icon="wallet" title="Nothing recorded here yet">
                When an owner puts money in or takes some out, record it here and not as a sale or
                an expense.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Owner’s money">
                <table className="table">
                  <caption className="visually-hidden">Owner’s money</caption>
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Date</th>
                      <th>What</th>
                      <th>Who</th>
                      <th className="num-col">Amount</th>
                      <th>
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.entries.map((e) => (
                      <tr key={e.id} className={e.status === 'reversed' ? 'muted' : undefined}>
                        <td>{e.number}</td>
                        <td>{showDate(e.date)}</td>
                        <td>
                          {e.label}
                          {e.owed !== '0' && (
                            <div className="muted small">{formatNaira(e.owed)} still to pay</div>
                          )}
                          {e.wht !== '0' && (
                            <div className="muted small">
                              {formatNaira(e.wht)} withholding tax kept back
                            </div>
                          )}
                        </td>
                        <td>{e.person ?? '—'}</td>
                        <td className="num-col">
                          <Money kobo={e.amount} />
                        </td>
                        <td>
                          {e.status === 'reversed' ? (
                            <Badge tone="neutral">Reversed</Badge>
                          ) : (
                            mayRecord && (
                              <span className="row" style={{ gap: 8 }}>
                                {e.owed !== '0' && (
                                  <Button
                                    small
                                    variant="secondary"
                                    aria-label={`Pay ${e.number}`}
                                    onClick={() => setAction(pay(e))}
                                  >
                                    Pay
                                  </Button>
                                )}
                                <Button
                                  small
                                  variant="ghost"
                                  aria-label={`Reverse ${e.number}`}
                                  onClick={() =>
                                    setAction(
                                      reverseAction(
                                        `Reverse ${e.number}`,
                                        `${PATH}/${e.id}/reverse`,
                                        'Your books go back to how they were before this was recorded. It stays in the list, marked as reversed.',
                                        `${e.number} reversed`,
                                      ),
                                    )
                                  }
                                >
                                  Reverse
                                </Button>
                              </span>
                            )
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted small">
              See how the owners&rsquo; share changed in{' '}
              <Link className="link" href="/accounting/reports?r=changes-in-equity">
                Changes in equity
              </Link>
              .
            </p>
          </Card>
        </>
      )}
      {action && <ActionForm action={action} onClose={() => setAction(null)} />}
    </>
  );
}
