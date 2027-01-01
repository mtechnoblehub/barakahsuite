'use client';
import { Alert, PageHead } from '@barakah/ui';
import { useState } from 'react';
import { PostingRequests } from '@/components/posting-requests';
import { GoingConcernPanel, SegmentsPanel, SharesPanel } from '@/components/reporting-records';
import { useSession } from '@/lib/session';

const TABS = {
  concern: 'Going concern',
  segments: 'Segments',
  shares: 'Earnings per share',
} as const;

export default function YearEndRecordsPage() {
  const { can } = useSession();
  const [tab, setTab] = useState<keyof typeof TABS>('concern');
  if (!can('reports:report:read'))
    return <Alert tone="warning">You do not have permission to see this. Ask the owner.</Alert>;
  const manage = can('accounting:period:approve');
  return (
    <>
      <PageHead
        title="Segments, shares & going concern"
        sub="What the yearly statements need besides the books."
        actions={
          <div className="segmented" role="group" aria-label="Sections">
            {(Object.keys(TABS) as Array<keyof typeof TABS>).map((k) => (
              <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}>
                {TABS[k]}
              </button>
            ))}
          </div>
        }
      />
      <PostingRequests kinds={['going_concern', 'discontinued_operation']} />
      {tab === 'concern' && <GoingConcernPanel manage={manage} />}
      {tab === 'segments' && <SegmentsPanel manage={manage} />}
      {tab === 'shares' && <SharesPanel manage={manage} />}
    </>
  );
}
