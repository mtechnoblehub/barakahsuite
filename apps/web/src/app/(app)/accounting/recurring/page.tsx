'use client';
import {
  JOURNAL_TYPES,
  type JournalType,
  MANUAL_JOURNAL_TYPES,
  type TemplateFrequency,
} from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  Money,
  PageHead,
  SelectField,
  Skeleton,
  StatusBadge,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { type JournalLine, JournalLines, readLines, startLines } from '@/components/journal-lines';
import { api } from '@/lib/api';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

interface Template {
  id: string;
  name: string;
  memo: string;
  type: JournalType;
  typeName: string;
  lines: Array<{ accountId: string; debit?: string; credit?: string; memo?: string }>;
  total: string;
  frequency: TemplateFrequency | null;
  firstDate: string | null;
  nextDate: string | null;
  endDate: string | null;
  isActive: boolean;
  due: boolean;
  postsItself: boolean;
  allowedBy: string | null;
  createdBy: string | null;
  runs: Array<{
    date: string;
    problem: string | null;
    journalId: string;
    number: string;
    state: string;
  }>;
}
const EVERY: Record<TemplateFrequency, string> = {
  monthly: 'Every month',
  quarterly: 'Every quarter',
  yearly: 'Every year',
};

function TemplateForm({ template, onClose }: { template?: Template; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [name, setName] = useState(template?.name ?? '');
  const [memo, setMemo] = useState(template?.memo ?? '');
  const [type, setType] = useState<JournalType>(template?.type ?? 'J01');
  const [frequency, setFrequency] = useState<string>(
    template ? (template.frequency ?? '') : 'monthly',
  );
  const [firstDate, setFirst] = useState(template?.firstDate ?? lagosToday());
  const [endDate, setEnd] = useState(template?.endDate ?? '');
  const [lines, setLines] = useState<JournalLine[]>(() => startLines(template?.lines));
  const [tried, setTried] = useState(false);
  const read = readLines(lines);
  const bad = {
    name: name.trim().length < 2,
    memo: memo.trim().length < 3,
    first: frequency !== '' && !firstDate,
    end: frequency !== '' && endDate !== '' && endDate < firstDate,
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!read.ok || Object.values(bad).some(Boolean)) return;
    void s.run(async () => {
      await api(
        template ? `/accounting/journal-templates/${template.id}` : '/accounting/journal-templates',
        {
          method: template ? 'PUT' : 'POST',
          body: {
            name: name.trim(),
            memo: memo.trim(),
            type,
            lines: read.body,
            ...(frequency ? { frequency, firstDate, ...(endDate ? { endDate } : {}) } : {}),
          },
        },
      );
      await qc.invalidateQueries();
      toast('Recurring journal saved');
      onClose();
    });
  };
  return (
    <Card title={template ? `Edit ${template.name}` : 'New recurring journal'}>
      <form onSubmit={submit} noValidate>
        {template?.postsItself && (
          <Alert tone="info">
            After you save a change, each journal needs a review again until posting is allowed
            anew.
          </Alert>
        )}
        <div className="form-grid">
          <TextField
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
            hint="For example, Monthly rent."
            error={tried && bad.name ? 'Give it a name.' : undefined}
          />
          <TextField
            label="Description on each journal"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            required
            maxLength={300}
            error={tried && bad.memo ? 'Say what the journal is for.' : undefined}
          />
          <SelectField
            label="Type"
            value={type}
            onChange={(e) => setType(e.target.value as JournalType)}
          >
            {MANUAL_JOURNAL_TYPES.map((t) => (
              <option key={t} value={t}>
                {JOURNAL_TYPES[t]}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="How often"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value)}
          >
            {Object.entries(EVERY).map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
            <option value="">Only when I use it</option>
          </SelectField>
          {frequency && (
            <>
              <TextField
                label="First date"
                type="date"
                value={firstDate}
                onChange={(e) => setFirst(e.target.value)}
                required
                error={tried && bad.first ? 'Choose the first date.' : undefined}
              />
              <TextField
                label="Last date"
                type="date"
                value={endDate}
                onChange={(e) => setEnd(e.target.value)}
                hint="Blank: until you stop it."
                error={tried && bad.end ? 'This is before the first date.' : undefined}
              />
            </>
          )}
        </div>
        <JournalLines lines={lines} onLines={setLines} tried={tried} type={type} />
        <div className="form-actions submit-first">
          <Button type="submit" loading={s.pending}>
            Save
          </Button>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function RecurringJournalsPage() {
  const { can } = useSession();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const allowed = can('accounting:journal:read');
  const mayEdit = can('accounting:journal:create');
  const mayAllow = can('accounting:journal:approve');
  const q = useApi<{ templates: Template[] }>('/accounting/journal-templates', undefined, {
    enabled: allowed,
  });
  const [editing, setEditing] = useState<Template | 'new' | null>(null);
  const [using, setUsing] = useState<Template | null>(null);
  const [date, setDate] = useState('');
  if (!allowed) return <Alert tone="warning">You do not have permission to see journals.</Alert>;
  const templates = q.data?.templates ?? [];
  const change = (t: Template, step: string, body: object, done: string) =>
    void s.run(async () => {
      await api(`/accounting/journal-templates/${t.id}/${step}`, { method: 'POST', body });
      await qc.invalidateQueries();
      toast(done);
    });
  const runDue = () =>
    void s.run(async () => {
      const r = await api<{
        created: number;
        posted: number;
        problems: Array<{ message: string }>;
      }>('/accounting/journal-templates/run-due', { method: 'POST' });
      await qc.invalidateQueries();
      if (r.problems.length) toast(r.problems.map((p) => p.message).join('. '), 'danger');
      else
        toast(
          r.created === 0
            ? 'Nothing is due'
            : `${r.created} ${r.created === 1 ? 'journal' : 'journals'} made, ${r.posted} posted`,
        );
    });
  return (
    <>
      <PageHead
        title="Recurring journals"
        sub="Journals you record again and again, such as rent or using up a prepayment. Each is made on its date as a draft to review."
        actions={
          mayEdit && !editing ? (
            <div className="actions">
              {templates.some((t) => t.due) && (
                <Button variant="secondary" loading={s.pending} onClick={runDue}>
                  Make those due now
                </Button>
              )}
              <Button onClick={() => setEditing('new')}>New recurring journal</Button>
            </div>
          ) : undefined
        }
      />
      {editing && (
        <TemplateForm
          key={editing === 'new' ? 'new' : editing.id}
          template={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {q.isPending ? (
        <Skeleton lines={5} />
      ) : q.isError ? (
        <Alert tone="danger">{q.error.message}</Alert>
      ) : templates.length === 0 && !editing ? (
        <EmptyState title="No recurring journals yet">
          Set one up for an entry you make every month.
        </EmptyState>
      ) : (
        templates.map((t) => (
          <Card key={t.id} title={t.name}>
            <p>
              <Badge tone={!t.isActive ? 'neutral' : t.due ? 'warning' : 'success'}>
                {!t.isActive ? 'Stopped' : t.due ? 'Due' : 'Active'}
              </Badge>{' '}
              {t.frequency && t.postsItself && <Badge tone="info">Posts by itself</Badge>}{' '}
              <strong>
                <Money kobo={t.total} />
              </strong>{' '}
              <span className="muted">· {t.memo}</span>
            </p>
            <p className="muted small">
              {t.typeName}. {t.frequency ? EVERY[t.frequency] : 'Used by hand'}
              {t.nextDate ? `, next on ${showDate(t.nextDate)}` : t.frequency ? ', finished' : ''}
              {t.endDate ? `, until ${showDate(t.endDate)}` : ''}.
              {t.postsItself && t.allowedBy ? ` Allowed by ${t.allowedBy}.` : ''}
            </p>
            {t.runs.length > 0 && (
              <ul className="list" aria-label={`Journals made from ${t.name}`}>
                {t.runs.map((r) => (
                  <li key={r.date}>
                    <span>
                      <Link className="link" href={`/accounting/journals/${r.journalId}`}>
                        {r.number}
                      </Link>{' '}
                      {showDate(r.date)}
                      {r.problem && <span className="muted small"> · {r.problem}</span>}
                    </span>
                    <StatusBadge status={r.state} />
                  </li>
                ))}
              </ul>
            )}
            <div className="actions">
              {mayEdit && (
                <>
                  <Button
                    small
                    variant="secondary"
                    onClick={() => {
                      setDate(lagosToday());
                      setUsing(t);
                    }}
                  >
                    Use now
                  </Button>
                  <Button small variant="secondary" onClick={() => setEditing(t)}>
                    Edit
                  </Button>
                  <Button
                    small
                    variant="secondary"
                    disabled={s.pending}
                    onClick={() =>
                      change(
                        t,
                        'active',
                        { active: !t.isActive },
                        t.isActive ? 'Recurring journal stopped' : 'Recurring journal resumed',
                      )
                    }
                  >
                    {t.isActive ? 'Stop' : 'Resume'}
                  </Button>
                </>
              )}
              {mayAllow && t.frequency && (
                <Button
                  small
                  variant="secondary"
                  disabled={s.pending}
                  onClick={() =>
                    change(
                      t,
                      'allow-posting',
                      { allow: !t.postsItself },
                      t.postsItself
                        ? 'Each journal will wait for a review'
                        : 'It will post by itself from now on',
                    )
                  }
                >
                  {t.postsItself ? 'Require a review' : 'Post without review'}
                </Button>
              )}
            </div>
          </Card>
        ))
      )}
      <Modal
        open={using !== null}
        onClose={() => setUsing(null)}
        title={`Use ${using?.name ?? ''}`}
      >
        <div className="stack">
          <p className="muted small">
            This makes one draft journal to review. It does not change the schedule.
          </p>
          <TextField
            label="Date"
            type="date"
            value={date}
            max={lagosToday()}
            onChange={(e) => setDate(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setUsing(null)}>
              Cancel
            </Button>
            <Button
              loading={s.pending}
              disabled={!date}
              onClick={() =>
                void s.run(async () => {
                  const r = await api<{ id: string }>(
                    `/accounting/journal-templates/${using!.id}/use`,
                    { method: 'POST', body: { date } },
                  );
                  await qc.invalidateQueries();
                  router.push(`/accounting/journals/${r.id}`);
                })
              }
            >
              Make the draft
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
