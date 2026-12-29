'use client';
import { Money, PageHead, Stat } from '@barakah/ui';
import { type Adjustment, AdjustmentList } from '@/components/adjustments';

const open = (rows: Adjustment[], on: 'invoice' | 'bill') =>
  rows
    .filter((a) => a.kind === 'retention_held' && a[on])
    .reduce((s, a) => s + BigInt(a.left), 0n)
    .toString();

export default function RetentionPage() {
  return (
    <>
      <PageHead
        title="Retention"
        sub="Part of an invoice or bill kept back until the work is accepted. Open the invoice or bill to keep some back."
      />
      <AdjustmentList
        group="retention"
        caption="Retention"
        empty={{
          title: 'Nothing is kept back',
          text: 'What customers keep back from you, and what you keep back from suppliers, shows here.',
        }}
      >
        {(d) => (
          <div className="stats">
            <Stat
              label="Customers are keeping back"
              icon="hourglass"
              value={<Money kobo={open(d.adjustments, 'invoice')} />}
            />
            <Stat
              label="You are keeping back"
              icon="wallet"
              value={<Money kobo={open(d.adjustments, 'bill')} />}
            />
          </div>
        )}
      </AdjustmentList>
    </>
  );
}
