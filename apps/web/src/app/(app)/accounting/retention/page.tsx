'use client';
import { Money, PageHead, Stat } from '@barakah/ui';
import { type Adjustment, AdjustmentList } from '@/components/adjustments';

const open = (rows: Adjustment[]) =>
  rows
    .filter((a) => a.kind === 'retention_held' && a.invoice)
    .reduce((s, a) => s + BigInt(a.left), 0n)
    .toString();

export default function RetentionReceivablePage() {
  return (
    <>
      <PageHead
        title="Receivable (Retention)"
        sub="Part of a customer invoice kept back until work is accepted. Open an invoice to hold or release retention."
      />
      <AdjustmentList
        group="retention"
        caption="Retention receivable"
        filterFn={(a) => Boolean(a.invoice)}
        empty={{
          title: 'Nothing is kept back by customers',
          text: 'Retention held back by customers on sales invoices shows here.',
        }}
      >
        {(d) => (
          <div className="stats">
            <Stat
              label="Retention receivable"
              icon="hourglass"
              value={<Money kobo={open(d.adjustments)} />}
            />
          </div>
        )}
      </AdjustmentList>
    </>
  );
}
