'use client';

import {
  Alert,
  Button,
  Card,
  EmptyState,
  Icon,
  Modal,
  PageHead,
  Skeleton,
  StatusBadge,
  TextAreaField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import QRCode from 'qrcode';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, get, peek } from '@/lib/api';
import { showDate } from '@/lib/format';

interface ReferralToolsData {
  activated: boolean;
  customerCode: string | null;
  customerLink: string | null;
  partnerCode: string | null;
  partnerLink: string | null;
  attributionHistory: Array<{
    tenant_id: string;
    company_name: string;
    registered_at: string;
    plan_name: string | null;
    subscription_status: string | null;
    current_period_end: string | null;
  }>;
}

interface DisputeRow {
  id: string;
  company_name: string;
  current_referral_code: string | null;
  reason: string;
  status: string;
  resolution_notes: string | null;
  created_at: string;
}

/** one link to share: its code, the address, a QR code, and the ways to pass it on */
function ShareCard({
  title,
  lead,
  code,
  link,
  qr,
  message,
  file,
  onCopy,
}: {
  title: string;
  lead: string;
  code: string;
  link: string;
  qr: string | null;
  message: string;
  file: string;
  onCopy: (text: string, what: 'link' | 'code') => void;
}) {
  const t = useTranslations('referrals');
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2>{title}</h2>
          <p className="small muted" style={{ margin: 0 }}>
            {lead}
          </p>
        </div>
      </div>
      <div className="ph-share">
        {qr && (
          <figure className="ph-qr">
            <img src={qr} alt={t('qrAlt', { url: link })} width={148} height={148} />
            <a className="link small" href={qr} download={file}>
              <Icon name="download" size="sm" /> {t('saveQr')}
            </a>
          </figure>
        )}
        <div className="ph-share-body">
          <span className="small muted">{t('yourCode')}</span>
          <code className="ph-code">{code}</code>
          <span className="small muted ph-link">{link}</span>
          <div className="actions">
            <Button small onClick={() => onCopy(link, 'link')}>
              <Icon name="copy" size="sm" /> {t('copyLink')}
            </Button>
            <a
              className="btn btn-secondary btn-sm"
              href={`https://wa.me/?text=${encodeURIComponent(`${message} ${link}`)}`}
              target="_blank"
              rel="noreferrer"
            >
              <Icon name="send" size="sm" /> {t('whatsapp')}
            </a>
            <Button small variant="ghost" onClick={() => onCopy(code, 'code')}>
              {t('copyCode')}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

export default function PartnerReferralsPage() {
  const t = useTranslations('referrals');
  const toast = useToast();
  const [data, setData] = useState<ReferralToolsData | null>(() =>
    peek<ReferralToolsData>('/partner/referrals'),
  );
  const [disputes, setDisputes] = useState<DisputeRow[]>(
    () => peek<{ disputes: DisputeRow[] }>('/partner/disputes')?.disputes ?? [],
  );
  const [custQr, setCustQr] = useState<string | null>(null);
  const [partQr, setPartQr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [dispOpen, setDispOpen] = useState(false);
  const [companyRef, setCompanyRef] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, d] = await Promise.all([
        get<ReferralToolsData>('/partner/referrals'),
        get<{ disputes: DisputeRow[] }>('/partner/disputes'),
      ]);
      setData(r);
      setDisputes(d.disputes);
      // printed on white, with a quiet margin, so phones read it in light and dark mode alike
      const opts = { width: 296, margin: 2, color: { dark: '#0b1f15', light: '#ffffff' } };
      if (r.customerLink) setCustQr(await QRCode.toDataURL(r.customerLink, opts));
      if (r.partnerLink) setPartQr(await QRCode.toDataURL(r.partnerLink, opts));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function copy(text: string, what: 'link' | 'code') {
    try {
      await navigator.clipboard.writeText(text);
      toast(what === 'link' ? t('linkCopied') : t('codeCopied'), 'success');
    } catch {
      // some browsers refuse the clipboard (an in-app browser, an insecure page): show it to copy by hand
      toast(
        what === 'link' ? t('copyFailedLink', { text }) : t('copyFailedCode', { text }),
        'info',
      );
    }
  }

  async function onCreateDispute(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await act('POST', '/partner/disputes', {
        companyEmailOrId: companyRef.trim(),
        reason: reason.trim(),
      });
      toast(t('disputeSent'), 'success');
      setDispOpen(false);
      setCompanyRef('');
      setReason('');
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Skeleton lines={6} />;

  const reasonShort = reason.trim().length > 0 && reason.trim().length < 10;

  return (
    <>
      <PageHead
        title={t('title')}
        sub={t('sub')}
        actions={
          <Button variant="secondary" onClick={() => setDispOpen(true)}>
            {t('notCredited')}
          </Button>
        }
      />

      {!data.activated ? (
        <Card>
          <EmptyState
            icon="lock"
            title={t('lockedTitle')}
            action={
              <Link className="btn btn-primary" href="/onboarding">
                {t('finishSetup')}
              </Link>
            }
          >
            {t('lockedText')}
          </EmptyState>
        </Card>
      ) : (
        <div className="ph-cols">
          {data.customerCode && data.customerLink && (
            <ShareCard
              title={t('business.title')}
              lead={t('business.lead')}
              code={data.customerCode}
              link={data.customerLink}
              qr={custQr}
              message={t('business.message')}
              file={`barakah-business-invite-${data.customerCode}.png`}
              onCopy={(text, w) => void copy(text, w)}
            />
          )}
          {data.partnerCode && data.partnerLink && (
            <ShareCard
              title={t('partner.title')}
              lead={t('partner.lead')}
              code={data.partnerCode}
              link={data.partnerLink}
              qr={partQr}
              message={t('partner.message')}
              file={`barakah-partner-invite-${data.partnerCode}.png`}
              onCopy={(text, w) => void copy(text, w)}
            />
          )}
        </div>
      )}

      <Card title={t('credited')}>
        {data.attributionHistory.length === 0 ? (
          <EmptyState icon="handshake" title={t('noneYet')}>
            {t('noneYetText')}
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('credited')}</caption>
              <thead>
                <tr>
                  <th>{t('cols.business')}</th>
                  <th>{t('cols.plan')}</th>
                  <th>{t('cols.status')}</th>
                  <th>{t('cols.joined')}</th>
                  <th>{t('cols.renews')}</th>
                </tr>
              </thead>
              <tbody>
                {data.attributionHistory.map((c) => (
                  <tr key={c.tenant_id}>
                    <td data-label={t('cols.business')}>
                      <strong>{c.company_name}</strong>
                    </td>
                    <td data-label={t('cols.plan')}>{c.plan_name ?? t('freeTrial')}</td>
                    <td data-label={t('cols.status')}>
                      <StatusBadge status={c.subscription_status ?? 'trialing'} />
                    </td>
                    <td data-label={t('cols.joined')}>{showDate(c.registered_at)}</td>
                    <td data-label={t('cols.renews')}>{showDate(c.current_period_end)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {disputes.length > 0 && (
        <Card title={t('requests')}>
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('requests')}</caption>
              <thead>
                <tr>
                  <th>{t('cols.business')}</th>
                  <th>{t('cols.sent')}</th>
                  <th>{t('cols.status')}</th>
                  <th>{t('cols.answer')}</th>
                </tr>
              </thead>
              <tbody>
                {disputes.map((d) => (
                  <tr key={d.id}>
                    <td data-label={t('cols.business')}>
                      <strong>{d.company_name}</strong>
                      <div className="small muted">{d.reason}</div>
                    </td>
                    <td data-label={t('cols.sent')}>{showDate(d.created_at)}</td>
                    <td data-label={t('cols.status')}>
                      <StatusBadge status={d.status} />
                    </td>
                    <td data-label={t('cols.answer')} className="small">
                      {d.resolution_notes ?? <span className="muted">{t('notAnswered')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal open={dispOpen} title={t('modalTitle')} onClose={() => setDispOpen(false)}>
        <form onSubmit={onCreateDispute} className="stack-form" noValidate>
          <p className="small muted" style={{ marginBlockStart: 0 }}>
            {t('modalText')}
          </p>
          <TextField
            label={t('businessRef')}
            value={companyRef}
            onChange={(e) => setCompanyRef(e.target.value)}
            required
          />
          <TextAreaField
            label={t('whatHappened')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
            maxLength={1000}
            hint={t('whatHappenedHint')}
            error={reasonShort ? t('reasonShort') : undefined}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setDispOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              loading={busy}
              disabled={companyRef.trim().length < 2 || reason.trim().length < 10}
            >
              {t('sendTeam')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
