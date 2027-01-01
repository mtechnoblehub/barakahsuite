'use client';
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
import { useState } from 'react';
import { ActionForm, type FormAction, reverseAction } from '@/components/action-form';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Item {
  id: string;
  name: string;
  quantityMilli: string;
  costKobo: string;
  writtenDownKobo: string;
  unitValueKobo: string | null;
  reviewedOn: string | null;
  outOfDate: boolean;
}
interface StockValue {
  items: Item[];
  writtenDownKobo: string;
  reviews: Array<{
    id: string;
    number: string;
    item: string;
    date: string;
    changeKobo: string;
    reason: string;
    entryId: string;
    reversed: boolean;
  }>;
}

export default function StockValuePage() {
  const { can } = useSession();
  const q = useApi<StockValue>('/inventory/stock-value', undefined, {
    enabled: can('inventory:stock_entry:read'),
  });
  const [action, setAction] = useState<FormAction | null>(null);
  if (!can('inventory:stock_entry:read'))
    return <Alert tone="warning">You do not have permission to see the value of stock.</Alert>;
  const review = (i: Item): FormAction => {
    const quantity = Number(i.quantityMilli) / 1000;
    return {
      title: `What ${i.name} is worth now`,
      intro: `You have ${quantity}, which cost ${formatNaira(i.costKobo)}. If it will bring in less than that, the difference is recorded as a cost now. If it is worth more again, an earlier write-down is taken back.`,
      path: '/inventory/stock-value',
      extra: { itemId: i.id },
      submit: 'Record it',
      done: 'Stock value recorded',
      fields: [
        {
          name: 'unitValueKobo',
          label: 'What one will bring in (₦)',
          kind: 'money',
          hint: 'The price you expect, less what it costs to finish and sell it.',
          value: i.unitValueKobo ? formatNaira(i.unitValueKobo, { symbol: false }) : '',
        },
        { name: 'date', label: 'Date', kind: 'date' },
        { name: 'reason', label: 'Reason', min: 3 },
      ],
    };
  };
  return (
    <>
      <PageHead
        title="Stock value"
        sub="Stock that will sell for less than it cost is written down to what it will bring in."
      />
      {q.isPending ? (
        <Skeleton lines={6} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : (
        <>
          <div className="stats">
            <Stat
              icon="package"
              label="Written down now"
              value={<Money kobo={q.data.writtenDownKobo} />}
              hint="Taken off the value of stock in your balance sheet"
            />
          </div>
          <Card title="Items">
            {q.data.items.length === 0 ? (
              <EmptyState icon="package" title="Nothing in stock">
                Items you hold show here with what they cost.
              </EmptyState>
            ) : (
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Value of stock">
                <table className="table">
                  <caption className="visually-hidden">Value of stock</caption>
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th className="num-col">Quantity</th>
                      <th className="num-col">Cost</th>
                      <th className="num-col">Written down</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.items.map((i) => (
                      <tr key={i.id}>
                        <td>
                          {i.name}
                          {i.reviewedOn && (
                            <div className="muted small">Reviewed {showDate(i.reviewedOn)}</div>
                          )}
                          {i.outOfDate && (
                            <Badge tone="warning">Stock has changed since. Review again</Badge>
                          )}
                        </td>
                        <td className="num-col">{Number(i.quantityMilli) / 1000}</td>
                        <td className="num-col">
                          <Money kobo={i.costKobo} />
                        </td>
                        <td className="num-col">
                          <Money kobo={i.writtenDownKobo} />
                        </td>
                        <td>
                          {can('inventory:stock_entry:approve') && (
                            <Button
                              small
                              variant="secondary"
                              aria-label={`Review ${i.name}`}
                              onClick={() => setAction(review(i))}
                            >
                              Review
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          {q.data.reviews.length > 0 && (
            <Card title="Changes recorded">
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Changes recorded">
                <table className="table">
                  <caption className="visually-hidden">Changes recorded</caption>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Item</th>
                      <th>Reason</th>
                      <th className="num-col">Written down</th>
                      <th className="num-col">Taken back</th>
                      <th>
                        <span className="visually-hidden">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.reviews.map((r) => {
                      const down = !r.changeKobo.startsWith('-');
                      return (
                        <tr key={r.id} className={r.reversed ? 'muted' : undefined}>
                          <td>
                            {showDate(r.date)}
                            <div className="muted small">{r.number}</div>
                          </td>
                          <td>{r.item}</td>
                          <td>{r.reason}</td>
                          <td className="num-col">{down && <Money kobo={r.changeKobo} />}</td>
                          <td className="num-col">
                            {!down && <Money kobo={r.changeKobo.slice(1)} />}
                          </td>
                          <td>
                            {r.reversed ? (
                              <Badge tone="danger">Reversed</Badge>
                            ) : (
                              can('accounting:journal:approve') && (
                                <Button
                                  small
                                  variant="ghost"
                                  aria-label={`Reverse ${r.number}`}
                                  onClick={() =>
                                    setAction(
                                      reverseAction(
                                        `Reverse ${r.number}`,
                                        `/accounting/journal-entries/${r.entryId}/reverse`,
                                        'The record stays in your history, and the books go back to how they were.',
                                        'Reversed',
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
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </>
  );
}
