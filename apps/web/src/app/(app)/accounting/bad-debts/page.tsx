'use client';
import { Button, Money, PageHead, Stat } from '@barakah/ui';
import { useState } from 'react';
import { AdjustmentList, AdjustmentModal, type NewAdjustment } from '@/components/adjustments';
import { BadDebtEstimate } from '@/components/bad-debt-estimate';
import { useSession } from '@/lib/session';

export default function BadDebtsPage() {
  const { can } = useSession();
  const [adding, setAdding] = useState<NewAdjustment | null>(null);
  return (
    <>
      <PageHead
        title="Bad debts"
        sub="Money customers owe that you may never get. To write one off, open the invoice and choose Write off."
        actions={
          can('accounting:payment:create') ? (
            <Button onClick={() => setAdding({ kind: 'bad_debt_allowance' })}>
              Set money aside
            </Button>
          ) : undefined
        }
      />
      <BadDebtEstimate />
      <AdjustmentList
        group="bad_debt"
        caption="Bad debts"
        empty={{
          title: 'No bad debts recorded',
          text: 'Debts you write off, and money you set aside for them, show here.',
        }}
      >
        {(d) => (
          <>
            <div className="stats">
              <Stat
                label="Set aside for bad debts"
                icon="shield-check"
                value={<Money kobo={d.allowance} />}
                hint="Used first when a debt is written off"
              />
            </div>
            {BigInt(d.allowance) > 0n && can('accounting:payment:create') && (
              <p>
                <Button
                  small
                  variant="secondary"
                  onClick={() => setAdding({ kind: 'bad_debt_release', max: d.allowance })}
                >
                  Set aside less
                </Button>
              </p>
            )}
          </>
        )}
      </AdjustmentList>
      {adding && <AdjustmentModal key={adding.kind} of={adding} onClose={() => setAdding(null)} />}
    </>
  );
}
