'use client';
import { Alert, Badge, Button, Card, useToast } from '@barakah/ui';
import { useCallback, useEffect, useState } from 'react';
import { act, get } from '@/lib/api';

interface CompanyFeatures {
  tillCountEnabled: boolean;
  cooperativeEnabled: boolean;
}

export function CompanyFeaturesCard({ companyId }: { companyId: string }) {
  const toast = useToast();
  const [f, setF] = useState<CompanyFeatures | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void get<CompanyFeatures>(`/admin/companies/${companyId}/features`)
      .then((res) => {
        setF(res);
        setError(null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load feature flags'));
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  const toggle = async (patch: Partial<CompanyFeatures>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await act<CompanyFeatures>(
        'PATCH',
        `/admin/companies/${companyId}/features`,
        patch,
      );
      setF(next);
      toast('Feature settings updated');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update feature settings');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Feature toggles">
      <p className="muted small" style={{ marginTop: 0 }}>
        Control which optional features are turned on for this business.
      </p>
      {error && <Alert tone="danger">{error}</Alert>}
      {f && (
        <div style={{ display: 'grid', gap: 10 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <div>
              <strong>Till counts</strong>{' '}
              <Badge tone={f.tillCountEnabled ? 'success' : 'neutral'}>
                {f.tillCountEnabled ? 'On' : 'Off'}
              </Badge>
              <div className="muted small">Daily till float and cash-drawer reconciliation</div>
            </div>
            <Button
              type="button"
              small
              variant="secondary"
              loading={busy}
              onClick={() => void toggle({ tillCountEnabled: !f.tillCountEnabled })}
            >
              {f.tillCountEnabled ? 'Turn off' : 'Turn on'}
            </Button>
          </div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <div>
              <strong>Barakah Cooperative</strong>{' '}
              <Badge tone={f.cooperativeEnabled ? 'success' : 'neutral'}>
                {f.cooperativeEnabled ? 'On' : 'Off'}
              </Badge>
              <div className="muted small">
                Allow this business to join Barakah Cooperative and record Savings / Ajo
              </div>
            </div>
            <Button
              type="button"
              small
              variant="secondary"
              loading={busy}
              onClick={() => void toggle({ cooperativeEnabled: !f.cooperativeEnabled })}
            >
              {f.cooperativeEnabled ? 'Turn off' : 'Turn on'}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
