'use client';
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  EmptyState,
  formatNaira,
  Icon,
  Modal,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  Stat,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface VirtualAccountView {
  account: null | {
    id: string;
    bankKey: string;
    bankName: string;
    status: 'pending' | 'active' | 'failed' | 'suspended' | 'closed';
    accountName: string;
    accountNumber: string | null;
    problem: string | null;
    openedAt: string | null;
    requestedAt: string;
  };
  banks: Array<{ key: string; name: string }>;
  payments: Array<{
    id: string;
    payerName: string | null;
    reference: string | null;
    amount: string;
    currency: string;
    status: 'received' | 'review' | 'reversed';
    receivedAt: string;
    canAssign: boolean;
    receipt: { id: string; number: string; customer: string } | null;
  }>;
  totals: null | { received: string; inReview: string; count: number };
}

const STATUS: Record<
  string,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral' }
> = {
  active: { label: 'Active', tone: 'success' },
  pending: { label: 'Being opened', tone: 'info' },
  failed: { label: 'Not opened', tone: 'danger' },
  suspended: { label: 'Suspended', tone: 'warning' },
  closed: { label: 'Closed', tone: 'neutral' },
};
const PAYMENT: Record<string, { label: string; tone: 'success' | 'warning' | 'neutral' }> = {
  received: { label: 'Received', tone: 'success' },
  review: { label: 'Being checked', tone: 'warning' },
  reversed: { label: 'Reversed', tone: 'neutral' },
};

/** Choose a partner bank: for a business that has no account yet, or whose account could not be opened. */
function ChooseBank({
  banks,
  again,
  onDone,
}: {
  banks: VirtualAccountView['banks'];
  again: boolean;
  onDone: () => void;
}) {
  const [bank, setBank] = useState('');
  const s = useSubmit();
  const toast = useToast();
  const err = s.error instanceof ApiError ? s.error : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void s.run(async () => {
      const r = await api<VirtualAccountView>('/virtual-account', {
        method: 'POST',
        body: { bankKey: bank },
      });
      toast(
        r.account?.status === 'active'
          ? 'Your virtual account is ready'
          : 'We have asked the bank for your account. It will appear here shortly',
        'success',
      );
      onDone();
    });
  };
  return (
    <form method="post" onSubmit={submit} noValidate className="stack">
      {s.message && !err?.errors.length && <Alert tone="danger">{s.message}</Alert>}
      <SelectField
        label="Bank"
        name="bankKey"
        value={bank}
        onChange={(e) => setBank(e.target.value)}
        required
        hint="Your customers pay into an account number at this Islamic bank."
        error={err?.field('bankKey')}
      >
        <option value="" disabled>
          Choose a bank
        </option>
        {banks.map((b) => (
          <option key={b.key} value={b.key}>
            {b.name}
          </option>
        ))}
      </SelectField>
      <div>
        <Button type="submit" loading={s.pending} disabled={!bank}>
          {again ? 'Try again with this bank' : 'Open my virtual account'}
        </Button>
      </div>
    </form>
  );
}

/** Names the customer a payment came from, which pays their oldest invoices first. */
function AssignPayment({
  payment,
  onClose,
  onDone,
}: {
  payment: VirtualAccountView['payments'][number] | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [contactId, setContactId] = useState('');
  const s = useSubmit();
  const toast = useToast();
  const customers = useApi<{ contacts: Array<{ id: string; name: string }> }>(
    '/accounting/contacts',
    { kind: 'customer', active: 'true', limit: 200 },
    { enabled: payment !== null },
  );
  return (
    <Modal open={payment !== null} onClose={onClose} title="Who paid this?">
      <div className="stack">
        <p className="small muted">
          {formatNaira(payment?.amount ?? '0')}
          {payment?.payerName ? ` from ${payment.payerName}` : ''}. It becomes a receipt for the
          customer you choose and pays their oldest invoices first. Anything over stays as their
          credit.
        </p>
        <SelectField
          label="Customer"
          value={contactId}
          onChange={(e) => setContactId(e.target.value)}
          required
        >
          <option value="">Choose a customer…</option>
          {customers.data?.contacts.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </SelectField>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={s.pending}
            disabled={!contactId}
            onClick={() =>
              void s.run(async () => {
                await api(`/virtual-account/payments/${payment!.id}/assign`, {
                  method: 'POST',
                  body: { contactId },
                });
                toast('Payment matched to the customer', 'success');
                setContactId('');
                onDone();
              })
            }
          >
            Match payment
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export default function VirtualAccountPage() {
  const { can } = useSession();
  const toast = useToast();
  const va = useApi<VirtualAccountView>('/virtual-account', undefined, { refetchMs: 30_000 });
  const reload = () => void va.refetch();
  const canOpen = can('accounting:account:create');
  const [matching, setMatching] = useState<VirtualAccountView['payments'][number] | null>(null);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Account number copied', 'success');
    } catch {
      toast('Could not copy. Select the number and copy it instead', 'danger');
    }
  };

  const head = (
    <PageHead
      title="Virtual account"
      sub="A dedicated account number at a partner Islamic bank. Money your customers transfer to it is recorded here."
    />
  );
  if (va.isLoading)
    return (
      <>
        {head}
        <Skeleton lines={4} />
      </>
    );
  if (va.isError)
    return (
      <>
        {head}
        <Alert tone="danger">{va.error.message}</Alert>
      </>
    );
  const { account, banks, payments, totals } = va.data!;

  if (!account)
    return (
      <>
        {head}
        {banks.length === 0 ? (
          <EmptyState icon="landmark" title="Virtual accounts are not available yet">
            We are still connecting our partner banks. Meanwhile, import your bank statements and
            match them in Cash and bank.
          </EmptyState>
        ) : canOpen ? (
          <Card title="Open your virtual account">
            <ChooseBank banks={banks} again={false} onDone={reload} />
          </Card>
        ) : (
          <EmptyState icon="landmark" title="No virtual account yet">
            Ask the business owner or an administrator to open one.
          </EmptyState>
        )}
      </>
    );

  const st = STATUS[account.status] ?? STATUS.pending!;
  return (
    <>
      {head}
      <Card>
        <div className="stack">
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 12,
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div>
              <span className="muted small">{account.bankName}</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong
                  className="money"
                  style={{ fontSize: '1.6rem', letterSpacing: '0.06em' }}
                  dir="ltr"
                >
                  {account.accountNumber ?? '— — — —'}
                </strong>
                {account.accountNumber && (
                  <button
                    type="button"
                    className={buttonClass('ghost', true)}
                    onClick={() => void copy(account.accountNumber!)}
                    aria-label="Copy the account number"
                  >
                    <Icon name="copy" size="sm" />
                  </button>
                )}
              </div>
              <span className="small">{account.accountName}</span>
            </div>
            <Badge tone={st.tone}>{st.label}</Badge>
          </div>
          {account.status === 'pending' && (
            <Alert tone="info" live>
              We are opening this account with {account.bankName}. It usually takes a few minutes;
              this page updates on its own.
            </Alert>
          )}
          {account.status === 'suspended' && (
            <Alert tone="warning">
              This account is suspended and cannot receive payments right now. Contact support.
            </Alert>
          )}
          {account.status === 'closed' && (
            <Alert tone="warning">This account is closed. Contact support.</Alert>
          )}
          {account.status === 'failed' && (
            <>
              <Alert tone="danger">
                {account.problem} You can try again, with the same bank or another one. If it keeps
                failing, contact support.
              </Alert>
              {canOpen && banks.length > 0 && <ChooseBank banks={banks} again onDone={reload} />}
            </>
          )}
          {account.status === 'active' && (
            <p className="muted small">
              Share this number on your invoices and with customers. Payments made to it appear
              below within a few minutes.
            </p>
          )}
        </div>
      </Card>

      {account.status !== 'failed' && account.status !== 'pending' && totals && (
        <div className="stats">
          <Stat
            label="Received"
            icon="banknote"
            value={<Money kobo={totals.received} />}
            hint={`${totals.count} payment${totals.count === 1 ? '' : 's'}`}
          />
          <Stat
            label="Being checked"
            icon="hourglass"
            chip="gold"
            value={<Money kobo={totals.inReview} />}
            hint="Not yet confirmed by the bank"
          />
        </div>
      )}

      {account.status === 'active' || payments.length > 0 ? (
        <Card title="Payments received">
          {payments.length === 0 ? (
            <EmptyState icon="wallet" title="No payments yet">
              When a customer transfers money to {account.accountNumber}, it shows here.
            </EmptyState>
          ) : (
            <div
              className="table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Payments into the virtual account"
            >
              <table className="table">
                <caption className="visually-hidden">Payments into the virtual account</caption>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>From</th>
                    <th>Reference</th>
                    <th>Status</th>
                    <th>Customer</th>
                    <th className="num-col">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td>{showDate(p.receivedAt)}</td>
                      <td>{p.payerName ?? '—'}</td>
                      <td>{p.reference ?? '—'}</td>
                      <td>
                        <Badge tone={PAYMENT[p.status]?.tone ?? 'neutral'}>
                          {PAYMENT[p.status]?.label ?? p.status}
                        </Badge>
                      </td>
                      <td>
                        {p.receipt ? (
                          <Link className="link" href={`/accounting/receipts/${p.receipt.id}`}>
                            {p.receipt.customer} · {p.receipt.number}
                          </Link>
                        ) : p.canAssign && can('accounting:payment:create') ? (
                          <Button small variant="secondary" onClick={() => setMatching(p)}>
                            Match to a customer
                          </Button>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="num-col">
                        <Money kobo={p.amount} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : null}
      <AssignPayment
        payment={matching}
        onClose={() => setMatching(null)}
        onDone={() => {
          setMatching(null);
          reload();
        }}
      />
    </>
  );
}
