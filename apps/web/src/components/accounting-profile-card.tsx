'use client';
import {
  ACCOUNTING_FRAMEWORK_KEYS,
  ACCOUNTING_FRAMEWORKS,
  ENTITY_PROFILE_KEYS,
  ENTITY_PROFILES,
  type AccountingFramework,
  type EntityProfile,
} from '@barakah/contracts';
import { Alert, Badge, Button, Card, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

interface ProfileSettings {
  entityProfile: EntityProfile;
  accountingFramework: AccountingFramework;
  taxRetentionYears: number;
  legalHold: boolean;
  legalHoldReason: string | null;
  companyTaxId: string | null;
}

/** Entity profile, reporting framework, 6-year statutory retention and legal hold (Module v2.0). */
export function AccountingProfileCard({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useApi<ProfileSettings>('/org/settings');
  const save = useSubmit();

  const [profile, setProfile] = useState<EntityProfile>('limited_company');
  const [framework, setFramework] = useState<AccountingFramework>('ifrs_sme_2027');
  const [retention, setRetention] = useState('6');
  const [legalHold, setLegalHold] = useState(false);
  const [holdReason, setHoldReason] = useState('');
  const [taxId, setTaxId] = useState('');

  useEffect(() => {
    if (!q.data) return;
    setProfile(q.data.entityProfile);
    setFramework(q.data.accountingFramework);
    setRetention(String(q.data.taxRetentionYears ?? 6));
    setLegalHold(q.data.legalHold === true);
    setHoldReason(q.data.legalHoldReason ?? '');
    setTaxId(q.data.companyTaxId ?? '');
  }, [q.data]);

  return (
    <Card title="Accounting profile, framework & retention">
      <p className="muted small">
        Configure your legal entity profile, reporting framework, and statutory record retention
        (Nigeria Tax Administration Act 2025 requires at least 6 years).
      </p>
      {q.isError && <Alert tone="danger">{q.error.message}</Alert>}
      {save.message && <Alert tone="danger">{save.message}</Alert>}
      {q.data && (
        <div className="stack">
          <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
            <Badge tone="info">
              {ENTITY_PROFILES[q.data.entityProfile] ?? q.data.entityProfile}
            </Badge>
            <Badge tone="neutral">
              {ACCOUNTING_FRAMEWORKS[q.data.accountingFramework] ?? q.data.accountingFramework}
            </Badge>
            <Badge tone={q.data.legalHold ? 'warning' : 'success'}>
              {q.data.legalHold
                ? 'Legal hold active'
                : `Retention: ${q.data.taxRetentionYears} yrs`}
            </Badge>
          </div>
          {canEdit && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void save.run(async () => {
                  const years = Math.max(6, Math.min(25, Number(retention) || 6));
                  await api('/org/settings', {
                    method: 'PATCH',
                    body: {
                      entityProfile: profile,
                      accountingFramework: framework,
                      taxRetentionYears: years,
                      legalHold,
                      legalHoldReason: legalHold ? holdReason.trim() || null : null,
                      companyTaxId: taxId.trim() || null,
                    },
                  });
                  await qc.invalidateQueries();
                  toast('Accounting profile saved', 'success');
                });
              }}
            >
              <label className="field" htmlFor="acct-entity-profile">
                <span>Entity profile</span>
                <select
                  id="acct-entity-profile"
                  className="input"
                  value={profile}
                  onChange={(e) => setProfile(e.target.value as EntityProfile)}
                >
                  {ENTITY_PROFILE_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {ENTITY_PROFILES[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="acct-tax-id">
                <span>Company tax number (TIN)</span>
                <input
                  id="acct-tax-id"
                  className="input"
                  value={taxId}
                  minLength={5}
                  maxLength={30}
                  onChange={(e) => setTaxId(e.target.value)}
                />
                <span className="muted small">Needed before an e-invoice can be prepared</span>
              </label>
              <label className="field" htmlFor="acct-framework">
                <span>Accounting framework</span>
                <select
                  id="acct-framework"
                  className="input"
                  value={framework}
                  onChange={(e) => setFramework(e.target.value as AccountingFramework)}
                >
                  {ACCOUNTING_FRAMEWORK_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {ACCOUNTING_FRAMEWORKS[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="acct-retention">
                <span>Tax record retention (years, minimum 6)</span>
                <input
                  id="acct-retention"
                  className="input"
                  type="number"
                  min={6}
                  max={25}
                  value={retention}
                  onChange={(e) => setRetention(e.target.value)}
                />
              </label>
              <label className="row" style={{ gap: '0.5rem', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={legalHold}
                  onChange={(e) => setLegalHold(e.target.checked)}
                />
                <span>Place accounting records on legal hold</span>
              </label>
              {legalHold && (
                <label className="field" htmlFor="acct-hold-reason">
                  <span>Legal hold reason</span>
                  <input
                    id="acct-hold-reason"
                    className="input"
                    value={holdReason}
                    onChange={(e) => setHoldReason(e.target.value)}
                    placeholder="e.g. Ongoing FIRS/NRS tax audit for 2025 assessment year"
                    required
                  />
                </label>
              )}
              <div>
                <Button type="submit" variant="primary" loading={save.pending}>
                  Save accounting profile
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </Card>
  );
}
