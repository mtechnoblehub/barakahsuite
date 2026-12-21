'use client';
import { Alert, Button, Card, Skeleton, TextField, formatNaira } from '@barakah/ui';
import { useEffect, useState } from 'react';
import { ApiError, get } from '@/lib/api';

interface Revenue {
  from: string;
  to: string;
  total: string;
  payments: number;
  businesses: number;
  firstPayments: string;
  renewals: string;
  byPlan: Array<{ plan: string; total: string; payments: number }>;
}

/** today, and the first of months, on the Lagos calendar (UTC+1 all year), as YYYY-MM-DD */
const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const monthStart = (day: string, back = 0) => {
  const d = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - back);
  return d.toISOString().slice(0, 10);
};
const dayBefore = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const n = (v: number) => v.toLocaleString('en-NG');

/**
 * Subscription revenue received between two days the staff member picks, with quick choices for the usual
 * periods. Counts payments by the day they were paid.
 */
export function RevenueRange() {
  const today = lagosToday();
  const [from, setFrom] = useState(monthStart(today));
  const [to, setTo] = useState(today);
  const [data, setData] = useState<Revenue | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!from || !to || from > to) return;
    let alive = true;
    setError(null);
    setData(null);
    get<Revenue>(`/admin/analytics/revenue?from=${from}&to=${to}`)
      .then((d) => alive && setData(d))
      .catch(
        (e) => alive && setError(e instanceof ApiError ? e.message : 'Could not load revenue'),
      );
    return () => {
      alive = false;
    };
  }, [from, to]);

  const pick = (f: string, t: string) => {
    setFrom(f);
    setTo(t);
  };
  const presets: Array<[string, () => void]> = [
    ['This month', () => pick(monthStart(today), today)],
    ['Last month', () => pick(monthStart(today, 1), dayBefore(monthStart(today)))],
    ['Last 3 months', () => pick(monthStart(today, 2), today)],
    ['This year', () => pick(`${today.slice(0, 4)}-01-01`, today)],
  ];

  return (
    <Card title="Revenue received">
      <div style={{ display: 'grid', gap: 16 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <TextField
            label="From"
            type="date"
            value={from}
            max={to}
            onChange={(e) => setFrom(e.target.value)}
          />
          <TextField
            label="To"
            type="date"
            value={to}
            min={from}
            max={today}
            onChange={(e) => setTo(e.target.value)}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {presets.map(([label, go]) => (
              <Button key={label} small variant="secondary" onClick={go}>
                {label}
              </Button>
            ))}
          </div>
        </div>
        {from > to ? (
          <Alert tone="warning">The start must not be after the end.</Alert>
        ) : error ? (
          <Alert tone="danger">{error}</Alert>
        ) : !data ? (
          <Skeleton lines={2} />
        ) : (
          <>
            <div className="stats">
              <div>
                <span className="small muted">Total received</span>
                <div style={{ fontSize: 'var(--text-2xl)', fontWeight: 700 }}>
                  {formatNaira(data.total)}
                </div>
                <span className="small muted">
                  {n(data.payments)} payment{data.payments === 1 ? '' : 's'} from{' '}
                  {n(data.businesses)} business{data.businesses === 1 ? '' : 'es'}
                </span>
              </div>
              <div>
                <span className="small muted">First payments</span>
                <div style={{ fontSize: 'var(--text-xl)', fontWeight: 600 }}>
                  {formatNaira(data.firstPayments)}
                </div>
              </div>
              <div>
                <span className="small muted">Renewals</span>
                <div style={{ fontSize: 'var(--text-xl)', fontWeight: 600 }}>
                  {formatNaira(data.renewals)}
                </div>
              </div>
            </div>
            {data.byPlan.length > 0 ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Plan</th>
                      <th className="num-col">Payments</th>
                      <th className="num-col">Received</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byPlan.map((p) => (
                      <tr key={p.plan}>
                        <td>{p.plan}</td>
                        <td className="num-col">{n(p.payments)}</td>
                        <td className="num-col">{formatNaira(p.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="small muted" style={{ margin: 0 }}>
                No payments were received in these days.
              </p>
            )}
            <p className="small muted" style={{ margin: 0 }}>
              Payments are counted on the day they were paid (for a recorded bank transfer, the
              transfer's date), both days included.
            </p>
          </>
        )}
      </div>
    </Card>
  );
}
