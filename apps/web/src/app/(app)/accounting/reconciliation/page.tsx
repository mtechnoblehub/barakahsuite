'use client';
import { Alert, Badge, Button, Card, EmptyState, Money, PageHead, Skeleton } from '@barakah/ui';
import Link from 'next/link';
import { EntriesToCheck } from '@/components/entry-review';
import { PostingExceptions } from '@/components/posting-exceptions';
import { OldGaps } from '@/components/old-gaps';
import { apiFile, saveFile } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Check {
  key: string;
  label: string;
  ledger: string;
  records: string;
  difference: string;
  agrees: boolean;
  source: string;
  href: string;
}
const PATH = '/accounting/control-checks';

export default function ReconciliationPage() {
  const { can } = useSession();
  const allowed = can('reports:report:read');
  const q = useApi<{ asOf: string; checks: Check[]; differences: number }>(PATH, undefined, {
    enabled: allowed,
  });
  const exp = useSubmit();
  if (!allowed)
    return <Alert tone="warning">You do not have permission to see reports. Ask the owner.</Alert>;
  const download = (format: 'xlsx' | 'pdf') =>
    void exp.run(async () => {
      const f = await apiFile(PATH, { query: { format } });
      saveFile(f.blob, f.fileName);
    });
  return (
    <>
      <PageHead
        title="Reconciliation"
        sub="Each register, such as what customers owe, added up and set beside what the books say. The two should agree."
        actions={
          can('reports:report:export') ? (
            <div className="actions">
              <Button
                allowReadOnly
                variant="secondary"
                loading={exp.pending}
                onClick={() => download('xlsx')}
              >
                Export Excel
              </Button>
              <Button
                allowReadOnly
                variant="secondary"
                loading={exp.pending}
                onClick={() => download('pdf')}
              >
                Export PDF
              </Button>
            </div>
          ) : undefined
        }
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : q.data.checks.length === 0 ? (
        <EmptyState title="Nothing to compare yet">
          Registers appear here once you record sales, purchases, stock or payroll.
        </EmptyState>
      ) : (
        <Card>
          {q.data.differences === 0 ? (
            <Badge tone="success">Everything agrees</Badge>
          ) : (
            <Alert tone="warning">
              {q.data.differences === 1
                ? 'One register does'
                : `${q.data.differences} registers do`}{' '}
              not agree with the books. A manual journal or a record changed outside its usual steps
              is the common cause.
            </Alert>
          )}
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Registers and books">
            <table className="table">
              <caption className="visually-hidden">Registers against the books</caption>
              <thead>
                <tr>
                  <th>Register</th>
                  <th>Added up from</th>
                  <th className="num-col">In the books</th>
                  <th className="num-col">In the register</th>
                  <th className="num-col">Difference</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {q.data.checks.map((c) => (
                  <tr key={c.key}>
                    <td>
                      <Link className="link" href={c.href}>
                        {c.label}
                      </Link>
                    </td>
                    <td className="muted">{c.source}</td>
                    <td className="num-col">
                      <Money kobo={c.ledger} />
                    </td>
                    <td className="num-col">
                      <Money kobo={c.records} />
                    </td>
                    <td className="num-col">
                      <Money kobo={c.difference} />
                    </td>
                    <td>
                      <Badge tone={c.agrees ? 'success' : 'warning'}>
                        {c.agrees ? 'Agrees' : 'Differs'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            To compare a bank account with its statement, use{' '}
            <Link className="link" href="/banking">
              Banking
            </Link>
            .
          </p>
        </Card>
      )}
      <PostingExceptions />
      <EntriesToCheck />
      <OldGaps />
    </>
  );
}
