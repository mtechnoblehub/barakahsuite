'use client';

import { Alert, Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { BUSINESS_CATEGORIES } from '@/lib/ng-states';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { CompanyProfile } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

const DISMISS_PREFIX = 'barakah.profile-reminder-dismissed:';

export function clearProfileReminderDismissal() {
  if (typeof window === 'undefined') return;
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(DISMISS_PREFIX)) sessionStorage.removeItem(k);
    }
  } catch {
    // ignore storage errors in private browsing
  }
}

export function ProfileCompletionReminder() {
  const { state, can, reload } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const save = useSubmit();

  const ready = state.status === 'ready';
  const me = ready ? state.me : null;
  const canEditCompany = can('org:settings:edit');
  const profileQ = useApi<CompanyProfile>('/org/profile', undefined, {
    enabled: ready && can('org:settings:read'),
    staleTime: 5 * 60_000,
  });

  const dismissKey = me ? `${DISMISS_PREFIX}${me.id}` : null;
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);

  const [personalPhone, setPersonalPhone] = useState('');
  const [companyPhone, setCompanyPhone] = useState('');
  const [companyAddress, setCompanyAddress] = useState('');
  const [companyEmail, setCompanyEmail] = useState('');
  const [companyCategory, setCompanyCategory] = useState('');

  useEffect(() => {
    if (!dismissKey) return;
    try {
      setDismissed(sessionStorage.getItem(dismissKey) === '1');
    } catch {
      setDismissed(false);
    }
  }, [dismissKey]);

  const missing = useMemo(() => {
    if (!me) return [] as Array<{ key: string; label: string }>;
    const list: Array<{ key: string; label: string }> = [];
    if (!me.phone?.trim()) list.push({ key: 'personalPhone', label: 'Your phone number' });
    if (canEditCompany && profileQ.data) {
      const p = profileQ.data;
      if (!p.phone?.trim()) list.push({ key: 'companyPhone', label: 'Business phone number' });
      if (!p.address?.trim()) list.push({ key: 'companyAddress', label: 'Company address' });
      if (!p.email?.trim()) list.push({ key: 'companyEmail', label: 'Business email' });
      if (!p.category?.trim()) list.push({ key: 'companyCategory', label: 'Business category' });
    }
    return list;
  }, [me, canEditCompany, profileQ.data]);

  if (!ready || !me || dismissed || missing.length === 0) return null;

  const openModal = () => {
    setPersonalPhone(me.phone ?? '');
    setCompanyPhone(profileQ.data?.phone ?? '');
    setCompanyAddress(profileQ.data?.address ?? '');
    setCompanyEmail(profileQ.data?.email ?? '');
    setCompanyCategory(profileQ.data?.category ?? '');
    setOpen(true);
  };

  const dismissForSession = () => {
    setDismissed(true);
    setOpen(false);
    if (dismissKey) {
      try {
        sessionStorage.setItem(dismissKey, '1');
      } catch {
        // ignore storage errors
      }
    }
  };

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    void save.run(async () => {
      if (!me.phone?.trim() && personalPhone.trim()) {
        await api('/me', { method: 'PATCH', body: { phone: personalPhone.trim() } });
      }
      if (canEditCompany && profileQ.data) {
        const p = profileQ.data;
        const needsCompanyUpdate =
          (!p.phone?.trim() && companyPhone.trim()) ||
          (!p.address?.trim() && companyAddress.trim()) ||
          (!p.email?.trim() && companyEmail.trim()) ||
          (!p.category?.trim() && companyCategory.trim());
        if (needsCompanyUpdate) {
          await api('/org/profile', {
            method: 'PATCH',
            body: {
              name: p.name,
              phone: (companyPhone.trim() || p.phone || null) as string | null,
              address: (companyAddress.trim() || p.address || null) as string | null,
              email: (companyEmail.trim() || p.email || null) as string | null,
              category: (companyCategory.trim() || p.category || null) as string | null,
              ...(p.state && p.lga ? { state: p.state, lga: p.lga } : {}),
            },
          });
        }
      }
      await qc.invalidateQueries();
      await reload();
      setOpen(false);
      toast('Profile details saved');
    });
  };

  const missingSet = new Set(missing.map((m) => m.key));

  return (
    <>
      <Alert tone="warning">
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            width: '100%',
          }}
        >
          <div>
            <strong>Complete your profile</strong> — Missing:{' '}
            {missing.map((m) => m.label).join(', ')}. Complete these details to keep your account
            and documents up to date.
          </div>
          <div className="actions">
            <Button small onClick={openModal}>
              Complete now
            </Button>
            <Button small variant="ghost" onClick={dismissForSession}>
              Remind me next login
            </Button>
          </div>
        </div>
      </Alert>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Complete your profile"
        sub="Fill in the missing details below. We’ll remind you on each login until your profile is complete."
      >
        <form onSubmit={handleSave} style={{ display: 'grid', gap: 12 }}>
          {missingSet.has('personalPhone') && (
            <TextField
              label="Your phone number"
              type="tel"
              placeholder="e.g. 08012345678"
              value={personalPhone}
              onChange={(e) => setPersonalPhone(e.target.value)}
            />
          )}
          {missingSet.has('companyPhone') && (
            <TextField
              label="Business phone number"
              type="tel"
              placeholder="e.g. 08012345678"
              value={companyPhone}
              onChange={(e) => setCompanyPhone(e.target.value)}
            />
          )}
          {missingSet.has('companyEmail') && (
            <TextField
              label="Business email"
              type="email"
              placeholder="e.g. accounts@yourbusiness.com"
              value={companyEmail}
              onChange={(e) => setCompanyEmail(e.target.value)}
            />
          )}
          {missingSet.has('companyAddress') && (
            <TextField
              label="Company address"
              placeholder="Street address, area, city"
              value={companyAddress}
              onChange={(e) => setCompanyAddress(e.target.value)}
            />
          )}
          {missingSet.has('companyCategory') && (
            <SelectField
              label="Business category"
              value={companyCategory}
              onChange={(e) => setCompanyCategory(e.target.value)}
            >
              <option value="">Choose a category</option>
              {BUSINESS_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </SelectField>
          )}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
              marginTop: 6,
            }}
          >
            <div className="small muted">
              Or update in{' '}
              {canEditCompany ? (
                <Link className="link" href="/settings/company" onClick={() => setOpen(false)}>
                  Company settings
                </Link>
              ) : (
                <Link className="link" href="/profile" onClick={() => setOpen(false)}>
                  My profile
                </Link>
              )}
            </div>
            <div className="actions">
              <Button type="button" variant="ghost" onClick={dismissForSession}>
                Remind me next login
              </Button>
              <Button type="submit" loading={save.pending}>
                Save details
              </Button>
            </div>
          </div>
        </form>
      </Modal>
    </>
  );
}
