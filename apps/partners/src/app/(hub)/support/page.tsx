'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  type Tone,
  useToast,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, get, peek } from '@/lib/api';
import { num, showDate } from '@/lib/format';

interface TicketRow {
  id: string;
  subject: string;
  category: string;
  message: string;
  status: string;
  priority: string;
  admin_reply: string | null;
  created_at: string;
}

interface AlertRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

/** the icon each kind of message shows with */
const KIND_ICON: Record<string, string> = {
  renewal: 'calendar',
  commission: 'coins',
  payout: 'banknote',
  kyc: 'shield-check',
  training: 'sparkles',
  campaign: 'send',
  release: 'sparkles',
};

const TOPICS = ['general', 'commission', 'payout', 'kyc', 'attribution', 'technical'] as const;

const STATUS_TONE: Record<string, Tone> = {
  open: 'warning',
  in_progress: 'info',
  resolved: 'success',
  closed: 'neutral',
};

export default function PartnerSupportPage() {
  const t = useTranslations('support');
  const kindName = (k: string) =>
    t.has(`kinds.${k}` as never) ? t(`kinds.${k}` as 'kinds.payout') : k;
  const topic = (k: string) =>
    t.has(`topics.${k}` as never) ? t(`topics.${k}` as 'topics.general') : k;
  const statusName = (k: string) =>
    t.has(`statuses.${k}` as never) ? t(`statuses.${k}` as 'statuses.open') : k;
  const toast = useToast();
  const [tickets, setTickets] = useState<TicketRow[] | null>(
    () => peek<{ tickets: TicketRow[] }>('/partner/support')?.tickets ?? null,
  );
  const [alerts, setAlerts] = useState<AlertRow[] | null>(
    () => peek<{ alerts: AlertRow[] }>('/partner/support')?.alerts ?? null,
  );
  const [error, setError] = useState<string | null>(null);

  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState('');
  const [category, setCategory] = useState('general');
  const [message, setMessage] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await get<{ tickets: TicketRow[]; alerts: AlertRow[] }>('/partner/support');
      setTickets(res.tickets);
      setAlerts(res.alerts);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const subjectOk = subject.trim().length >= 3;
  const messageOk = message.trim().length >= 10;

  async function onCreateTicket(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (!subjectOk || !messageOk) return;
    setBusy(true);
    try {
      await act('POST', '/partner/support/tickets', {
        subject: subject.trim(),
        category,
        message: message.trim(),
      });
      toast(t('sent'), 'success');
      setOpen(false);
      setSubject('');
      setMessage('');
      setTried(false);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function markRead(id: string) {
    await act('POST', `/partner/support/alerts/${id}/read`, {}).catch(() => undefined);
    await load();
  }

  const unread = (alerts ?? []).filter((a) => !a.read_at).length;

  return (
    <>
      <PageHead
        title={t('title')}
        sub={t('sub')}
        actions={
          <Button onClick={() => setOpen(true)}>
            <Icon name="life-buoy" size="sm" /> {t('askHelp')}
          </Button>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}

      <Card>
        <div className="card-head">
          <h2>{t('messagesTitle')}</h2>
          {unread > 0 && <Badge tone="info">{t('newCount', { count: unread })}</Badge>}
        </div>
        {!alerts ? (
          <Skeleton lines={4} />
        ) : alerts.length === 0 ? (
          <EmptyState icon="bell" title={t('noMessages')}>
            {t('noMessagesText')}
          </EmptyState>
        ) : (
          <ul className="ph-messages">
            {alerts.map((a) => {
              const kind = kindName(a.kind);
              const icon = KIND_ICON[a.kind] ?? 'bell';
              return (
                <li key={a.id} className={a.read_at ? undefined : 'unread'}>
                  <span className="ph-msg-icon" aria-hidden="true">
                    <Icon name={icon} size="sm" />
                  </span>
                  <div className="ph-msg-body">
                    <div className="ph-msg-head">
                      <strong>
                        {!a.read_at && <span className="visually-hidden">{t('newPrefix')} </span>}
                        {a.title}
                      </strong>
                      <span className="small muted">
                        {kind} · {showDate(a.created_at)}
                      </span>
                    </div>
                    <p>{a.body}</p>
                  </div>
                  {!a.read_at && (
                    <Button small variant="ghost" onClick={() => void markRead(a.id)}>
                      {t('markRead')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card title={t('questionsTitle')}>
        {!tickets ? (
          <Skeleton lines={4} />
        ) : tickets.length === 0 ? (
          <EmptyState
            icon="life-buoy"
            title={t('noQuestions')}
            action={
              <Button variant="secondary" onClick={() => setOpen(true)}>
                {t('askHelp')}
              </Button>
            }
          >
            {t('noQuestionsText')}
          </EmptyState>
        ) : (
          <ul className="ph-tickets">
            {tickets.map((tk) => {
              const label = statusName(tk.status);
              const tone = STATUS_TONE[tk.status] ?? 'neutral';
              return (
                <li key={tk.id}>
                  <div className="ph-msg-head">
                    <strong>{tk.subject}</strong>
                    <Badge tone={tone}>{label}</Badge>
                  </div>
                  <span className="small muted">
                    {t('ticketLine', { topic: topic(tk.category), date: showDate(tk.created_at) })}
                  </span>
                  <p>{tk.message}</p>
                  {tk.admin_reply && (
                    <div className="ph-reply">
                      <span className="small">
                        <strong>{t('team')}</strong>
                      </span>
                      <p>{tk.admin_reply}</p>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Modal open={open} title={t('modalTitle')} onClose={() => setOpen(false)}>
        <form onSubmit={onCreateTicket} className="stack-form" noValidate>
          <SelectField
            label={t('about')}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {TOPICS.map((v) => (
              <option key={v} value={v}>
                {topic(v)}
              </option>
            ))}
          </SelectField>
          <TextField
            label={t('subject')}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            required
            maxLength={160}
            error={tried && !subjectOk ? t('subjectError') : undefined}
          />
          <TextAreaField
            label={t('question')}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            required
            maxLength={2000}
            hint={t('questionHint')}
            error={tried && !messageOk ? t('questionError') : undefined}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" loading={busy}>
              {t('send')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
