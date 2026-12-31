'use client';
import { Money, PageHead, Stat } from '@barakah/ui';
import { type Adjustment, AdjustmentList } from '@/components/adjustments';

const open = (rows: Adjustment[]) =>
  rows
    .filter((a) => a.kind === 'retention_held' && a.bill)
    .reduce((s, a) => s + BigInt(a.left), 0n)
    .toString();

export default function RetentionPayablePage() {
  return (
    <>
      <PageHead
        title="Payable (Retention)"
        sub="Part of a supplier bill you are keeping back until work is accepted. Open a bill to hold or release retention."
      />
      <AdjustmentList
        group="retention"
        caption="Retention payable"
        filterFn={(a) => Boolean(a.bill)}
        empty={{
          title: 'Nothing is kept back from suppliers',
          text: 'Retention you hold back on supplier bills shows here.',
        }}
      >
        {(d) => (
          <div className="stats">
            <Stat
              label="Retention payable"
              icon="wallet"
              value={<Money kobo={open(d.adjustments)} />}
            />
          </div>
        )}
      </AdjustmentList>
    </>
  );
}
