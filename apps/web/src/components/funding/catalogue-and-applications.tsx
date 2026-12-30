'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Icon,
  Modal,
  RowActions,
  Skeleton,
  useToast,
  plainLabel,
} from '@barakah/ui';
import {
  FUNDING_DISCRETION_NOTICE,
  type FundingApplicationStatus,
  type FundingProductKey,
} from '@barakah/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { invalidateApi, useApi } from '@/lib/queries';

interface FundingAppRow {
  id: string;
  reference: string | null;
  productKey: FundingProductKey;
  productName: string;
  status: FundingApplicationStatus;
  requestedAmountKobo: number;
  materialCorrectionPending: boolean;
  submittedAt: string | null;
  createdAt: string;
}

const STATUS_TONE: Record<
  FundingApplicationStatus,
  'neutral' | 'info' | 'warning' | 'success' | 'danger'
> = {
  draft: 'neutral',
  submitted: 'info',
  under_review: 'info',
  additional_info_required: 'warning',
  approved: 'success',
  declined: 'danger',
  withdrawn: 'neutral',
};

export function FundingCatalogueModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const router = useRouter();
  const [starting, setStarting] = useState(false);

  const startApplication = async () => {
    setStarting(true);
    try {
      const res = await api<{ application: { id: string } }>('/funding/applications', {
        method: 'POST',
        body: { productKey: 'murabaha' as FundingProductKey },
      });
      await invalidateApi(qc, '/funding/applications');
      onClose();
      router.push(`/halal-finance/funding/applications/${res.application.id}`);
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setStarting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Apply for Financing">
      <div style={{ display: 'grid', gap: 16 }}>
        <Alert tone="info">{FUNDING_DISCRETION_NOTICE}</Alert>
        <p className="small muted" style={{ margin: 0 }}>
          Complete the financing application form and our team will review your submission and
          recommend the most suitable Shari’ah-compliant financing option for your business.
        </p>
        <div className="actions" style={{ justifyContent: 'flex-end', marginBlockStart: 4 }}>
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="button" loading={starting} onClick={startApplication}>
            Start Application
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function MyFundingApplicationsCard({
  canApply,
  onOpenCatalogue,
}: {
  canApply: boolean;
  onOpenCatalogue: () => void;
}) {
  const router = useRouter();
  const appsQ = useApi<{ applications: FundingAppRow[] }>('/funding/applications');

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2>My Financing Applications</h2>
          <p className="small muted">
            Track drafts, submitted references, information requests, and financing review
            decisions.
          </p>
        </div>
        {canApply && (
          <Button small onClick={onOpenCatalogue}>
            <Icon name="plus" size="sm" /> Apply for Funding
          </Button>
        )}
      </div>
      {!appsQ.data ? (
        <Skeleton lines={3} />
      ) : appsQ.data.applications.length === 0 ? (
        <EmptyState icon="hand-coins" title="No financing applications yet">
          {canApply
            ? 'Click Apply for Funding to start a financing application.'
            : 'Meet the funding eligibility requirements (see your Amanah Index) to apply.'}
        </EmptyState>
      ) : (
        <div className="table-wrap stack">
          <table className="table">
            <thead>
              <tr>
                <th>Reference</th>
                <th>Product</th>
                <th className="num-col">Requested / Estimated</th>
                <th>Status</th>
                <th>Submitted</th>
                <th className="num-col">Action</th>
              </tr>
            </thead>
            <tbody>
              {appsQ.data.applications.map((a) => (
                <tr key={a.id}>
                  <td className="num">
                    <strong>{a.reference ?? 'Draft'}</strong>
                  </td>
                  <td>{a.productName}</td>
                  <td className="num-col money">
                    {a.requestedAmountKobo > 0 ? formatNaira(String(a.requestedAmountKobo)) : '—'}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Badge tone={STATUS_TONE[a.status]}>{plainLabel(a.status)}</Badge>
                      {a.materialCorrectionPending && <Badge tone="warning">Confirm change</Badge>}
                    </div>
                  </td>
                  <td>{a.submittedAt ? showDate(a.submittedAt) : showDate(a.createdAt)}</td>
                  <td className="num-col">
                    <RowActions
                      title={a.reference ?? 'Draft application'}
                      sub={a.productName}
                      actions={[
                        {
                          label:
                            a.status === 'draft'
                              ? 'Continue'
                              : a.status === 'additional_info_required' ||
                                  a.materialCorrectionPending
                                ? 'Respond'
                                : 'View',
                          onSelect: () =>
                            router.push(`/halal-finance/funding/applications/${a.id}`),
                        },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
