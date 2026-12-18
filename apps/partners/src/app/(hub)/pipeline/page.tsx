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
  RowActions,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  type Tone,
  useToast,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { act, get, peek } from '@/lib/api';
import { daysUntil, num, showDate } from '@/lib/format';

interface Prospect {
  id: string;
  business_name: string;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  stage: Stage;
  next_action: string | null;
  next_action_date: string | null;
  notes: string | null;
  updated_at: string;
}
type Stage = 'prospect' | 'contacted' | 'demo' | 'registered' | 'onboarded' | 'paying' | 'lost';

/** the stages in the order a lead moves through them; their names are in the messages (pipeline.stages) */
const STAGES: Array<{ key: Stage; tone: Tone }> = [
  { key: 'prospect', tone: 'neutral' },
  { key: 'contacted', tone: 'info' },
  { key: 'demo', tone: 'info' },
  { key: 'registered', tone: 'warning' },
  { key: 'onboarded', tone: 'success' },
  { key: 'paying', tone: 'success' },
  { key: 'lost', tone: 'danger' },
];
const stageOf = (k: Stage) => STAGES.find((s) => s.key === k) ?? STAGES[0]!;
const nextStage = (k: Stage) => {
  const i = STAGES.findIndex((s) => s.key === k);
  return k === 'lost' || k === 'paying' ? null : (STAGES[i + 1] ?? null);
};

/** when the next step is due, as a badge when it needs attention */
function Due({ day }: { day: string | null }) {
  const t = useTranslations('pipeline');
  const d = daysUntil(day);
  if (d === null) return null;
  if (d < 0) return <Badge tone="danger">{t('overdueBy', { count: -d })}</Badge>;
  if (d === 0) return <Badge tone="warning">{t('today')}</Badge>;
  if (d === 1) return <Badge tone="info">{t('tomorrow')}</Badge>;
  return <span className="small muted">{showDate(day)}</span>;
}

const EMPTY = {
  businessName: '',
  contactName: '',
  contactEmail: '',
  contactPhone: '',
  stage: 'prospect' as Stage,
  nextAction: '',
  nextActionDate: '',
  notes: '',
};

export default function PartnerPipelinePage() {
  const t = useTranslations('pipeline');
  const label = (k: Stage) => t(`stages.${k}.label`);
  const toast = useToast();
  const [rows, setRows] = useState<Prospect[] | null>(
    () => peek<{ prospects: Prospect[] }>('/partner/prospects')?.prospects ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Stage | 'all'>('all');
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Prospect | null>(null);
  const [f, setF] = useState(EMPTY);
  const [removing, setRemoving] = useState<Prospect | null>(null);
  const [deleting, setDeleting] = useState(false);
  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const load = useCallback(async () => {
    try {
      const res = await get<{ prospects: Prospect[] }>('/partner/prospects');
      setRows(res.prospects);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // what needs doing first: overdue follow-ups, then the soonest, then the rest; lost leads last
  const sorted = useMemo(() => {
    const due = (p: Prospect) => daysUntil(p.next_action_date) ?? Number.POSITIVE_INFINITY;
    return [...(rows ?? [])].sort(
      (a, b) =>
        Number(a.stage === 'lost') - Number(b.stage === 'lost') ||
        due(a) - due(b) ||
        a.business_name.localeCompare(b.business_name),
    );
  }, [rows]);
  const shown = filter === 'all' ? sorted : sorted.filter((p) => p.stage === filter);
  const counts = useMemo(() => {
    const c = new Map<Stage, number>();
    for (const p of rows ?? []) c.set(p.stage, (c.get(p.stage) ?? 0) + 1);
    return c;
  }, [rows]);
  const overdue = (rows ?? []).filter(
    (p) => p.stage !== 'lost' && (daysUntil(p.next_action_date) ?? 0) < 0,
  ).length;

  function startNew() {
    setEditing(null);
    setF(EMPTY);
    setOpen(true);
  }

  function startEdit(p: Prospect) {
    setEditing(p);
    setF({
      businessName: p.business_name,
      contactName: p.contact_name ?? '',
      contactEmail: p.contact_email ?? '',
      contactPhone: p.contact_phone ?? '',
      stage: p.stage,
      nextAction: p.next_action ?? '',
      nextActionDate: p.next_action_date ?? '',
      notes: p.notes ?? '',
    });
    setOpen(true);
  }

  async function onSave(e: FormEvent) {
    e.preventDefault();
    if (!f.businessName.trim()) return;
    setSaving(true);
    try {
      const payload = {
        businessName: f.businessName.trim(),
        contactName: f.contactName.trim() || undefined,
        contactEmail: f.contactEmail.trim() || undefined,
        contactPhone: f.contactPhone.trim() || undefined,
        stage: f.stage,
        nextAction: f.nextAction.trim() || undefined,
        nextActionDate: f.nextActionDate || undefined,
        notes: f.notes.trim() || undefined,
      };
      if (editing) {
        await act('PATCH', `/partner/prospects/${editing.id}`, payload);
        toast(t('updated', { name: payload.businessName }), 'success');
      } else {
        await act('POST', '/partner/prospects', payload);
        toast(t('added', { name: payload.businessName }), 'success');
      }
      setOpen(false);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setSaving(false);
    }
  }

  async function advance(p: Prospect, to: Stage) {
    await act('PATCH', `/partner/prospects/${p.id}`, { stage: to });
    toast(t('moved', { name: p.business_name, stage: label(to) }), 'success');
    await load();
  }

  async function onDelete() {
    if (!removing) return;
    setDeleting(true);
    try {
      await act('DELETE', `/partner/prospects/${removing.id}`);
      toast(t('removed', { name: removing.business_name }), 'success');
      setRemoving(null);
      await load();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <PageHead
        title={t('title')}
        sub={t('sub')}
        actions={
          <Button onClick={startNew}>
            <Icon name="plus" size="sm" /> {t('addLead')}
          </Button>
        }
      />

      {error && <Alert tone="danger">{error}</Alert>}
      {overdue > 0 && (
        <Alert tone="warning">
          <span>{t.rich('overdueAlert', { count: overdue, b: (c) => <strong>{c}</strong> })}</span>
        </Alert>
      )}

      {rows && rows.length > 0 && (
        <div className="ph-filter" role="group" aria-label={t('filterLabel')}>
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
            {t('all')} <span className="ph-count">{num(rows.length)}</span>
          </button>
          {STAGES.filter((s) => counts.get(s.key)).map((s) => (
            <button
              key={s.key}
              type="button"
              aria-pressed={filter === s.key}
              onClick={() => setFilter(s.key)}
            >
              {label(s.key)} <span className="ph-count">{num(counts.get(s.key) ?? 0)}</span>
            </button>
          ))}
        </div>
      )}

      <Card>
        {!rows ? (
          <Skeleton lines={5} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon="users"
            title={t('emptyTitle')}
            action={
              <Button onClick={startNew}>
                <Icon name="plus" size="sm" /> {t('addFirst')}
              </Button>
            }
          >
            {t('emptyText')}
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <caption className="visually-hidden">{t('caption')}</caption>
              <thead>
                <tr>
                  <th>{t('cols.business')}</th>
                  <th>{t('cols.stage')}</th>
                  <th>{t('cols.next')}</th>
                  <th className="num-col">
                    <span className="visually-hidden">{t('cols.actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => {
                  const st = stageOf(p.stage);
                  const next = nextStage(p.stage);
                  return (
                    <tr key={p.id}>
                      <td data-label={t('cols.business')}>
                        <strong>{p.business_name}</strong>
                        {(p.contact_name || p.contact_phone || p.contact_email) && (
                          <div className="small muted">
                            {[p.contact_name, p.contact_phone, p.contact_email]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </td>
                      <td data-label={t('cols.stage')}>
                        <Badge tone={st.tone}>{label(st.key)}</Badge>
                      </td>
                      <td data-label={t('cols.next')}>
                        <div>
                          {p.next_action ?? <span className="muted">{t('nothingPlanned')}</span>}
                        </div>
                        <Due day={p.next_action_date} />
                        {p.notes && <div className="small muted ph-note">{p.notes}</div>}
                      </td>
                      <td data-label="" className="num-col">
                        <RowActions
                          title={p.business_name}
                          sub={label(st.key)}
                          actions={[
                            { label: t('edit'), icon: 'pencil', onSelect: () => startEdit(p) },
                            {
                              label: next ? t('moveTo', { stage: label(next.key) }) : t('moveOn'),
                              icon: 'arrow-right',
                              hidden: !next,
                              onSelect: () => (next ? advance(p, next.key) : undefined),
                            },
                            {
                              label: t('markLost'),
                              icon: 'x',
                              hidden: p.stage === 'lost' || p.stage === 'paying',
                              onSelect: () => advance(p, 'lost'),
                            },
                            {
                              label: t('delete'),
                              icon: 'x',
                              danger: true,
                              onSelect: () => setRemoving(p),
                            },
                          ]}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={open}
        title={editing ? t('editTitle', { name: editing.business_name }) : t('addLead')}
        onClose={() => setOpen(false)}
      >
        <form onSubmit={onSave} className="stack-form" noValidate>
          <TextField
            label={t('fields.business')}
            value={f.businessName}
            onChange={set('businessName')}
            required
            autoFocus
          />
          <div className="form-grid">
            <TextField
              label={t('fields.contact')}
              value={f.contactName}
              onChange={set('contactName')}
              hint={t('optional')}
            />
            <TextField
              label={t('fields.phone')}
              type="tel"
              value={f.contactPhone}
              onChange={set('contactPhone')}
              hint={t('fields.phoneHint')}
            />
          </div>
          <TextField
            label={t('fields.email')}
            type="email"
            value={f.contactEmail}
            onChange={set('contactEmail')}
            hint={t('optional')}
          />
          <SelectField
            label={t('cols.stage')}
            value={f.stage}
            onChange={set('stage')}
            hint={t(`stages.${stageOf(f.stage).key}.hint`)}
          >
            {STAGES.map((s) => (
              <option key={s.key} value={s.key}>
                {label(s.key)}
              </option>
            ))}
          </SelectField>
          <div className="form-grid">
            <TextField
              label={t('cols.next')}
              value={f.nextAction}
              onChange={set('nextAction')}
              placeholder={t('fields.nextPlaceholder')}
            />
            <TextField
              label={t('fields.byWhen')}
              type="date"
              value={f.nextActionDate}
              onChange={set('nextActionDate')}
            />
          </div>
          <TextAreaField
            label={t('fields.notes')}
            value={f.notes}
            onChange={set('notes')}
            hint={t('optional')}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" loading={saving} disabled={!f.businessName.trim()}>
              {editing ? t('save') : t('addLeadShort')}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        open={removing !== null}
        title={t('deleteTitle', { name: removing?.business_name ?? t('thisLead') })}
        onClose={() => setRemoving(null)}
      >
        <p>{t('deleteText')}</p>
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="secondary" onClick={() => setRemoving(null)}>
            {t('keep')}
          </Button>
          <Button variant="danger" loading={deleting} onClick={() => void onDelete()}>
            {t('delete')}
          </Button>
        </div>
      </Modal>
    </>
  );
}
