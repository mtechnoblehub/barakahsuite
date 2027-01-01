'use client';
import { Button, Card, formatNaira, Money } from '@barakah/ui';
import Link from 'next/link';
import { useState } from 'react';
import { ActionForm, type FormAction } from '@/components/action-form';
import { useSession } from '@/lib/session';
import type { FixedAssetDetail } from '@/lib/assets-types';

/** Parts of an asset that wear out at their own pace, such as the lift in a building. */
export function AssetParts({ a, open }: { a: FixedAssetDetail; open: boolean }) {
  const { can } = useSession();
  const [action, setAction] = useState<FormAction | null>(null);
  const may = open && can('assets:asset:approve');
  if (a.parent || (!may && a.components.length === 0)) return null;
  const add: FormAction = {
    title: `Add a part of ${a.code}`,
    intro: `For a part that will need replacing sooner than the rest, such as the engine of a truck. Its cost comes out of the ${formatNaira(a.purchaseCost)} recorded for the asset, and its share of the depreciation goes with it.`,
    path: `/assets/${a.id}/components`,
    submit: 'Add part',
    done: 'Part added',
    fields: [
      {
        name: 'code',
        label: 'Asset code of the part',
        min: 2,
        value: `${a.code}-P${a.components.length + 1}`,
      },
      { name: 'name', label: 'Name', min: 2 },
      { name: 'cost', label: 'How much of the cost is this part (₦)', kind: 'money' },
      { name: 'monthsLeft', label: 'Months it will still be used', kind: 'number' },
    ],
  };
  return (
    <Card title="Parts with a life of their own">
      {a.components.length === 0 ? (
        <p className="muted">
          No parts yet. Add one when part of this asset wears out sooner or later than the rest.
        </p>
      ) : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Parts">
          <table className="table">
            <caption className="visually-hidden">Parts of {a.code}</caption>
            <thead>
              <tr>
                <th>Part</th>
                <th>Life</th>
                <th className="num-col">Cost</th>
                <th className="num-col">Worth now</th>
                <th>
                  <span className="visually-hidden">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {a.components.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link className="link" href={`/assets/${p.id}`}>
                      {p.code} {p.name}
                    </Link>
                  </td>
                  <td>{p.usefulLifeMonths} months</td>
                  <td className="num-col">
                    <Money kobo={p.purchaseCost} />
                  </td>
                  <td className="num-col">
                    <Money kobo={p.netBookValue} />
                  </td>
                  <td>
                    {may && p.status === 'active' && (
                      <Button
                        small
                        variant="ghost"
                        aria-label={`Join ${p.code} back`}
                        onClick={() =>
                          setAction({
                            title: `Join ${p.code} back`,
                            intro: `Its cost goes back to ${a.code}. This works until the part has been depreciated or changed.`,
                            path: `/assets/${a.id}/components/${p.id}/join`,
                            submit: 'Join it back',
                            done: 'Part joined back',
                            fields: [],
                          })
                        }
                      >
                        Join back
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {may && (
        <div className="actions">
          <Button small variant="secondary" onClick={() => setAction(add)}>
            Add a part
          </Button>
        </div>
      )}
      {action && <ActionForm key={action.title} action={action} onClose={() => setAction(null)} />}
    </Card>
  );
}
