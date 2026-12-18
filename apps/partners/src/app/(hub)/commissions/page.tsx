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
  MoneyField,
  PageHead,
  parseNairaToKobo,
  Skeleton,
  Stat,
  StatusBadge,
  TextField,
  type Tone,
  useToast,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, get, peek } from '@/lib/api';
import { showDate } from '@/lib/format';
import { usePartnerSession } from '@/lib/session';

interface LedgerData {
  balances: {
    pendingKobo: string;
    availableKobo: string;
    reservedKobo: string;
    paidKobo: string;
    totalEarnedKobo: string;
  };
  entries: Array<{
    id: string;
    entry_type: string;
    bucket: string;
    amount_kobo: string;
    level: number | null;
    reference: string;
    notes: string | null;
    created_at: string;
    company_name: string | null;
    source_partner_name: string | null;
  }>;
  payouts: Array<{
    id: string;
    amount_kobo: string;
    bank_reference: string | null;
    status: string;
    notes: string | null;
    failure_reason: string | null;
    paid_at: string | null;
    created_at: string;
  }>;
}

/** each movement of money, and how its badge looks */
const ENTRY_TONE: Record<string, Tone> = {
  accrual: 'success',
  bonus: 'success',
  reversal: 'danger',
  settlement: 'info',
  reservation: 'warning',
  release: 'info',
  payout: 'neutral',
};

export default function PartnerCommissionsPage() {
  const t = useTranslations('commissions');
  const entryName = (k: string) =>
    t.has(`entries.${k}` as never) ? t(`entries.${k}` as 'entries.bonus') : k;
  const toast = useToast();
  const { state } = usePartnerSession();
  const partner = state.status === 'ready' ? state.partner : null;
  const [data, setData] = useState<LedgerData | null>(() => peek<LedgerData>('/partner/ledger'));
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await get<LedgerData>('/partner/ledger');
      setData(res);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data || !partner) return <Skeleton lines={6} />;

  const { balances, entries, payouts } = data;
  const available = BigInt(balances.availableKobo);
  // the same rules the server applies, so the reason shows before anyone tries
  const blocked =
    partner.onboardingStage !== 'active' || partner.kycStatus !== 'approved'
      ? {
          text: t('blocked.setup'),
          href: '/onboarding',
          cta: t('blocked.finishSetup'),
        }
      : !partner.bankName || !partner.bankAccountNo || !partner.bankAccountName
        ? {
            text: t('blocked.bank'),
            href: '/onboarding#identity',
            cta: t('blocked.addBank'),
          }
        : available <= 0n
          ? {
              text: t('blocked.nothing'),
              href: null,
              cta: null,
            }
          : null;
  const kobo = parseNairaToKobo(amount);
  const amountError = !tried
    ? undefined
    : !kobo || kobo <= 0n
      ? t('amountError')
      : kobo > available
        ? t('amountTooMuch', { amount: formatNaira(balances.availableKobo) })
        : undefined;

  async function onWithdraw(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (!kobo || kobo <= 0n || kobo > available) return;
    setBusy(true);
    try {
      await act('POST', '/partner/payouts/withdraw', {
        amountKobo: kobo.toString(),
        notes: notes.trim() || undefined,
      });
      toast(t('requested', { amount: formatNaira(kobo.toString()) }), 'success');
      setOpen(false);
      setAmount('');
      setNotes('');
      setTried(false);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        title={t('title')}
        sub={t('sub')}
        actions={
          !blocked && (
            <Button onClick={() => setOpen(true)}>
              <Icon name="banknote" size="sm" /> {t('withdraw')}
            </Button>
          )
        }
      />

      {blocked && (
        <Alert tone="info">
          <span>
            {blocked.text}{' '}
            {blocked.href && (
              <Link className="link" href={blocked.href}>
                <strong>{blocked.cta}</strong>
              </Link>
            )}
          </span>
        </Alert>
      )}

      <div className="stats">
        <Stat
          label={t('stats.pending')}
          icon="hourglass"
          chip="gold"
          value={formatNaira(balances.pendingKobo)}
          hint={t('stats.pendingHint')}
        />
        <Stat
          label={t('stats.available')}
          icon="wallet"
          value={formatNaira(balances.availableKobo)}
          hint={t('stats.availableHint')}
        />
        <Stat
          label={t('stats.reserved')}
          icon="send"
          chip="blue"
          value={formatNaira(balances.reservedKobo)}
          hint={t('stats.reservedHint')}
        />
        <Stat
          label={t('stats.paid')}
          icon="circle-check"
          value={formatNaira(balances.paidKobo)}
          hint={t('stats.paidHint', { amount: formatNaira(balances.totalEarnedKobo) })}
        />
      </div>

      <Card title={t('withdrawals')}>
        {payouts.length === 0 ? (
          <EmptyState icon="banknote" title={t('noWithdrawals')}>
            {t('noWithdrawalsText')}
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('withdrawals')}</caption>
              <thead>
                <tr>
                  <th>{t('cols.requested')}</th>
                  <th className="num-col">{t('cols.amount')}</th>
                  <th>{t('cols.status')}</th>
                  <th>{t('cols.bankRef')}</th>
                </tr>
              </thead>
              <tbody>
                {payouts.map((p) => (
                  <tr key={p.id}>
                    <td data-label={t('cols.requested')}>
                      {showDate(p.created_at)}
                      {p.paid_at && (
                        <div className="small muted">
                          {t('paidOn', { date: showDate(p.paid_at) })}
                        </div>
                      )}
                    </td>
                    <td data-label={t('cols.amount')} className="num num-col">
                      {formatNaira(p.amount_kobo)}
                    </td>
                    <td data-label={t('cols.status')}>
                      <StatusBadge status={p.status} />
                      {(p.failure_reason || p.notes) && (
                        <div className="small muted">{p.failure_reason ?? p.notes}</div>
                      )}
                    </td>
                    <td data-label={t('cols.bankRef')}>{p.bank_reference ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <div className="card-head">
          <div>
            <h2>{t('movements')}</h2>
            <p className="small muted" style={{ margin: 0 }}>
              {t('movementsSub')}
            </p>
          </div>
        </div>
        {entries.length === 0 ? (
          <EmptyState icon="coins" title={t('nothingYet')}>
            {t('nothingYetText')}
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('movements')}</caption>
              <thead>
                <tr>
                  <th>{t('cols.date')}</th>
                  <th>{t('cols.what')}</th>
                  <th>{t('cols.from')}</th>
                  <th className="num-col">{t('cols.amount')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => {
                  const label = entryName(e.entry_type);
                  const tone = ENTRY_TONE[e.entry_type] ?? 'neutral';
                  return (
                    <tr key={e.id}>
                      <td data-label={t('cols.date')}>{showDate(e.created_at)}</td>
                      <td data-label={t('cols.what')}>
                        <Badge tone={tone}>{label}</Badge>
                        <div className="small muted">
                          <code>{e.reference}</code>
                        </div>
                      </td>
                      <td data-label={t('cols.from')}>
                        {e.company_name ?? e.source_partner_name ?? e.notes ?? '—'}
                        {e.level && (
                          <div className="small muted">
                            {e.level === 1 ? t('level1') : t('level2')}
                          </div>
                        )}
                      </td>
                      <td data-label={t('cols.amount')} className="num num-col">
                        {formatNaira(e.amount_kobo)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={open} title={t('modalTitle')} onClose={() => setOpen(false)}>
        <form onSubmit={onWithdraw} className="stack-form" noValidate>
          <p style={{ marginBlockStart: 0 }}>
            {t.rich('availableNow', {
              amount: formatNaira(balances.availableKobo),
              b: (c) => <strong>{c}</strong>,
            })}{' '}
            <button
              type="button"
              className="link small"
              onClick={() => setAmount((Number(available) / 100).toFixed(2))}
            >
              {t('withdrawAll')}
            </button>
          </p>
          <MoneyField
            label={t('cols.amount')}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountError}
          />
          <TextField
            label={t('note')}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            hint={t('optional')}
          />
          <p className="small muted" style={{ margin: 0 }}>
            {t('paidTo', {
              bank: partner.bankName ?? '',
              last4: partner.bankAccountNo?.slice(-4) ?? '',
              name: partner.bankAccountName ?? '',
            })}
          </p>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" loading={busy}>
              {t('requestWithdrawal')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
