'use client';
import { Alert, Card, Money } from '@barakah/ui';
import Link from 'next/link';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

type Kind =
  | 'returned_goods'
  | 'donation'
  | 'disbursement'
  | 'zakah_due'
  | 'zakah_payment'
  | 'purification'
  | 'qard_loan'
  | 'qard_repayment';
interface Gap {
  kind: Kind;
  id: string;
  reference: string;
  date: string;
  amount: string;
}
const ABOUT: Record<Kind, { what: string; missing: string; href: (id: string) => string }> = {
  returned_goods: {
    what: 'Goods returned',
    missing: 'What the goods cost was not put back into stock or taken off cost of sales.',
    href: (id) => `/accounting/credit-notes/${id}`,
  },
  donation: {
    what: 'Donation',
    missing: 'The money received is not in the books.',
    href: () => '/halal-finance/funds',
  },
  disbursement: {
    what: 'Payment from a fund',
    missing: 'The money paid out is not in the books.',
    href: () => '/halal-finance/disbursements',
  },
  zakah_due: {
    what: 'Zakah due',
    missing: 'What the business still owes is not in the books.',
    href: () => '/halal-finance/zakah',
  },
  zakah_payment: {
    what: 'Zakah payment',
    missing: 'The money paid is not in the books.',
    href: () => '/halal-finance/zakah',
  },
  purification: {
    what: 'Income to purify',
    missing: 'The money received or given away is not in the books.',
    href: () => '/halal-finance/overview',
  },
  qard_loan: {
    what: 'Qard Hasan loan',
    missing: 'What is still owed is not in the books. Open the loan to bring it in.',
    href: () => '/halal-finance/qard-hasan',
  },
  qard_repayment: {
    what: 'Qard Hasan repayment',
    missing: 'The money repaid is not in the books.',
    href: () => '/halal-finance/qard-hasan',
  },
};

/** Records from before 29 December 2026 that the books missed. Listed only: an accountant decides what to do. */
export function OldGaps() {
  const { can } = useSession();
  const allowed = can('accounting:journal:read');
  const q = useApi<{ gaps: Gap[]; total: number }>('/accounting/old-gaps', undefined, {
    enabled: allowed,
  });
  if (!allowed || q.isPending) return null;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  if (!q.data.gaps.length) return null;
  const { gaps, total } = q.data;
  return (
    <Card>
      <h2>Older records missing from the books</h2>
      <p className="muted">
        Before 29 December 2026, some records were saved without a full entry in the books. New
        records are not affected. Nothing here has been changed for you: ask your accountant whether
        a journal is needed. If one has already been made, there is nothing more to do, and the
        record stays on this list.
      </p>
      {total > gaps.length && (
        <p className="muted small">
          Showing the latest {gaps.length} of {total}.
        </p>
      )}
      <div
        className="table-wrap"
        tabIndex={0}
        role="region"
        aria-label="Older records missing from the books"
      >
        <table className="table">
          <caption className="visually-hidden">Older records missing from the books</caption>
          <thead>
            <tr>
              <th>Record</th>
              <th>Date</th>
              <th style={{ minWidth: 220 }}>What is missing</th>
              <th className="num-col">Amount</th>
            </tr>
          </thead>
          <tbody>
            {gaps.map((g) => (
              <tr key={`${g.kind}${g.id}`}>
                <td>
                  <Link className="link" href={ABOUT[g.kind].href(g.id)}>
                    {g.reference}
                  </Link>
                  <div className="muted small">{ABOUT[g.kind].what}</div>
                </td>
                <td>{showDate(g.date)}</td>
                <td>{ABOUT[g.kind].missing}</td>
                <td className="num-col">
                  <Money kobo={g.amount} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
