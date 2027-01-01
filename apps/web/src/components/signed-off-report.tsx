'use client';
import { Alert, Badge, Modal, Money, Skeleton } from '@barakah/ui';
import { BalanceSheet, CashFlow, ProfitAndLoss, TrialBalance } from '@/components/statement-views';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';

interface TotalIncome {
  netProfitKobo: string;
  otherComprehensiveIncome: Array<{ code: string; name: string; amountKobo: string }>;
  totalOciKobo: string;
  totalComprehensiveIncomeKobo: string;
}

interface Snapshot {
  number: string;
  statementType: string;
  periodLabel: string;
  asOf: string;
  version: number;
  status: 'signed_off' | 'restated';
  restates: { id: string; number: string } | null;
  restatementReason: string | null;
  signedOffBy: string | null;
  signedOffAt: string;
  /** the statement as the server worked it out on the day it was signed off */
  payload: unknown;
}

function TotalIncomeTable({ d }: { d: TotalIncome }) {
  const rows: Array<[string, string]> = [
    ['Profit or loss for the period', d.netProfitKobo],
    ...d.otherComprehensiveIncome.map((x): [string, string] => [
      `${x.code} ${x.name}`,
      x.amountKobo,
    ]),
    ['Other income not in profit', d.totalOciKobo],
    ['Total income for the period', d.totalComprehensiveIncomeKobo],
  ];
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Total income">
      <table className="table">
        <tbody>
          {rows.map(([label, kobo]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num-col">
                <Money kobo={kobo} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Statement({ s }: { s: Snapshot }) {
  const d = s.payload as Parameters<typeof ProfitAndLoss>[0]['d'];
  if (s.statementType === 'profit_and_loss') return <ProfitAndLoss d={d} />;
  if (s.statementType === 'balance_sheet') return <BalanceSheet d={d} />;
  if (s.statementType === 'cash_flow') return <CashFlow d={d} />;
  if (s.statementType === 'trial_balance') return <TrialBalance d={d} />;
  return <TotalIncomeTable d={s.payload as TotalIncome} />;
}

/** A report exactly as it was signed off, whatever has been posted since. */
export function SignedOffReport({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useApi<Snapshot>(`/accounting/v2-extras/snapshots/${id}`);
  return (
    <Modal open wide onClose={onClose} title={q.data ? q.data.number : 'Signed-off report'}>
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <div className="stack">
          <p className="muted small">
            {q.data.periodLabel}, version {q.data.version}. Signed off
            {q.data.signedOffBy ? ` by ${q.data.signedOffBy}` : ''} on{' '}
            {showDate(q.data.signedOffAt)}.{' '}
            {q.data.status === 'restated' && <Badge tone="warning">Corrected since</Badge>}
          </p>
          {q.data.restates && (
            <Alert tone="info">
              This corrects {q.data.restates.number}: {q.data.restatementReason}
            </Alert>
          )}
          <Statement s={q.data} />
        </div>
      )}
    </Modal>
  );
}
