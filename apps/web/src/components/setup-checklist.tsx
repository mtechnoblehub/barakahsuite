'use client';
import { Card, Icon, localizeDigits } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { BankAccount, CompanyProfile, Contact, InvoiceRow } from '@/lib/types';

export function SetupChecklist() {
  const { can, state } = useSession();
  const t = useTranslations('setup');
  const tenant = state.status === 'ready' ? (state.access?.company.name ?? 'company') : '';
  const key = `setup-hidden:${tenant}`;
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    try {
      setHidden(window.localStorage.getItem(key) === '1');
    } catch {
      // storage can be blocked (private browsing, full quota); nothing is remembered then
    }
  }, [key]);

  // offered only what the person can actually do: a step they could not complete would be a dead end
  const profileOk = can('org:settings:read') && can('org:settings:edit');
  const bankOk = can('accounting:bank_reconciliation:read') && can('accounting:account:create');
  const contactOk = can('accounting:contact:read') && can('accounting:contact:create');
  const invoiceOk = can('accounting:invoice:read') && can('accounting:invoice:create');
  const profile = useApi<CompanyProfile>('/org/profile', undefined, {
    enabled: profileOk && !hidden,
    staleTime: 5 * 60_000,
  });
  const banks = useApi<{ bankAccounts: BankAccount[] }>('/accounting/bank-accounts', undefined, {
    enabled: bankOk && !hidden,
    staleTime: 5 * 60_000,
  });
  const customers = useApi<{ contacts: Contact[] }>(
    '/accounting/contacts',
    { kind: 'customer', limit: 5 },
    { enabled: contactOk && !hidden, staleTime: 5 * 60_000 },
  );
  const invoices = useApi<{ invoices: InvoiceRow[] }>(
    '/accounting/invoices',
    { limit: 1 },
    { enabled: invoiceOk && !hidden, staleTime: 5 * 60_000 },
  );

  const items = [
    profileOk && {
      key: 'company',
      title: t('company.title'),
      text: [
        t('company.text'),
        profile.data && !profile.data.address && !profile.data.state
          ? t('company.missingBoth')
          : profile.data && !profile.data.address
            ? t('company.missingAddress')
            : profile.data && !profile.data.state
              ? t('company.missingState')
              : '',
      ]
        .filter(Boolean)
        .join(' '),
      href: '/settings/company',
      action: t('company.action'),
      ready: profile.isSuccess,
      done: Boolean(profile.data?.address && profile.data?.state),
    },
    bankOk && {
      key: 'bank',
      title: t('bank.title'),
      text: t('bank.text'),
      href: '/banking/accounts',
      action: t('bank.action'),
      ready: banks.isSuccess,
      done: Boolean(banks.data?.bankAccounts.some((b) => b.accountNumber)),
    },
    contactOk && {
      key: 'customer',
      title: t('customer.title'),
      text: t('customer.text'),
      href: '/accounting/customers',
      action: t('customer.action'),
      ready: customers.isSuccess,
      done: Boolean(customers.data?.contacts.some((c) => !('isWalkIn' in c))),
    },
    invoiceOk && {
      key: 'invoice',
      title: t('invoice.title'),
      text: t('invoice.text'),
      href: '/accounting/invoices/new',
      action: t('invoice.action'),
      ready: invoices.isSuccess,
      done: Boolean(invoices.data?.invoices.length),
    },
  ].filter(Boolean) as Array<{
    key: string;
    title: string;
    text: string;
    href: string;
    action: string;
    ready: boolean;
    done: boolean;
  }>;

  // wait until every answer is in, so nothing flashes in and out
  if (hidden || items.length === 0 || items.some((i) => !i.ready)) return null;
  const done = items.filter((i) => i.done).length;
  if (done === items.length) return null;

  const next = items.find((i) => !i.done)!;
  const hide = () => {
    setHidden(true);
    try {
      window.localStorage.setItem(key, '1');
    } catch {
      // storage can be blocked (private browsing, full quota); nothing is remembered then
    }
  };
  const r = 15;
  const circ = 2 * Math.PI * r;

  // one line by default: how far along, and the next step to take; every step on request
  return (
    <Card className={`setup${open ? ' is-open' : ''}`} aria-label={t('title')}>
      <div className="setup-row">
        <span
          className="setup-ring"
          role="progressbar"
          aria-label={t('progressLabel')}
          aria-valuemin={0}
          aria-valuemax={items.length}
          aria-valuenow={done}
        >
          <svg viewBox="0 0 36 36" aria-hidden="true">
            <circle cx="18" cy="18" r={r} className="track" />
            <circle
              cx="18"
              cy="18"
              r={r}
              className="fill"
              strokeDasharray={`${(done / items.length) * circ} ${circ}`}
            />
          </svg>
          <span>{localizeDigits(`${done}/${items.length}`)}</span>
        </span>
        <div className="setup-summary">
          <h2 className="setup-title">{t('title')}</h2>
          <p className="muted small">
            {t('count', { done, total: items.length })} · {t('next', { step: next.title })}
          </p>
        </div>
        <span className="setup-actions">
          <Link className="btn btn-secondary btn-sm" href={next.href}>
            {next.action}
          </Link>
          <button
            type="button"
            className="dash-link-btn"
            aria-expanded={open}
            aria-controls="setup-steps"
            onClick={() => setOpen((o) => !o)}
          >
            {open ? t('hideSteps') : t('showSteps')}
          </button>
          <button
            type="button"
            className="setup-dismiss"
            aria-label={t('hide')}
            title={t('hide')}
            onClick={hide}
          >
            <Icon name="x" size="sm" />
          </button>
        </span>
      </div>
      {open && (
        <ol className="setup-list" id="setup-steps">
          {items.map((i) => (
            <li key={i.key} className={i.done ? 'done' : undefined}>
              <span className="setup-mark" aria-hidden="true">
                {i.done ? <Icon name="check-check" size="sm" /> : null}
              </span>
              <span className="setup-body">
                <strong>{i.title}</strong>
                <span className="muted small">{i.text}</span>
              </span>
              {i.done ? (
                <span className="visually-hidden">{t('done')}</span>
              ) : (
                <Link className="btn btn-secondary btn-sm" href={i.href}>
                  {i.action}
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}
