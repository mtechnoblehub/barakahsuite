'use client';
import {
  JOURNAL_CURRENCIES,
  JOURNAL_TYPES,
  type JournalType,
  MANUAL_JOURNAL_TYPES,
  toKobo,
} from '@barakah/contracts';
import {
  Alert,
  Button,
  Card,
  formatNaira,
  Modal,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { type JournalLine, JournalLines, readLines, startLines } from '@/components/journal-lines';
import { api, ApiError } from '@/lib/api';
import { lagosToday } from '@/lib/invoice-form';
import type { JournalDoc } from '@/lib/journal-ui';
import { useSession } from '@/lib/session';
import { useSubmit } from '@/lib/use-submit';

export type JournalDraft = Pick<
  JournalDoc,
  'id' | 'date' | 'memo' | 'type' | 'currency' | 'fxRate' | 'lines'
>;

export function JournalForm({ draft }: { draft?: JournalDraft }) {
  const { can } = useSession();
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const [date, setDate] = useState(draft?.date ?? lagosToday());
  const [memo, setMemo] = useState(draft?.memo ?? '');
  const [type, setType] = useState<JournalType>(draft?.type ?? 'J01');
  const [lines, setLines] = useState<JournalLine[]>(() => startLines(draft?.lines));
  const [currency, setCurrency] = useState(draft?.currency ?? 'NGN');
  const [rate, setRate] = useState(draft?.fxRate ?? '');
  const foreign = currency !== 'NGN';
  const rateText = rate.replace(/,/g, '').trim();
  const rateOk = !foreign || (/^\d{1,9}(\.\d{1,8})?$/.test(rateText) && Number(rateText) > 0);
  const [tried, setTried] = useState(false);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const s = useSubmit();
  if (!can('accounting:journal:create'))
    return <Alert tone="warning">You do not have permission to post journals.</Alert>;

  const read = readLines(lines);
  const ok = memo.trim().length >= 3 && read.ok && rateOk;

  const save = (allowDuplicate: boolean) =>
    s.run(async () => {
      try {
        const r = await api<{ id: string }>(
          draft ? `/accounting/journals/${draft.id}` : '/accounting/journals',
          {
            method: draft ? 'PATCH' : 'POST',
            body: {
              date,
              memo: memo.trim(),
              type,
              lines: read.body,
              ...(foreign ? { currency, fxRate: rateText } : {}),
              ...(allowDuplicate ? { allowDuplicate } : {}),
            },
          },
        );
        await qc.invalidateQueries();
        toast(draft ? 'Journal saved' : 'Journal saved as a draft');
        router.push(`/accounting/journals/${r.id}`);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'DUPLICATE_JOURNAL') throw e;
        setDuplicate(e.message);
      }
    });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!ok) return;
    void save(false);
  };

  return (
    <>
      <Card>
        <form onSubmit={submit} noValidate>
          <div className="form-grid">
            <TextField
              label="Date"
              type="date"
              value={date}
              max={lagosToday()}
              onChange={(e) => setDate(e.target.value)}
              required
            />
            <SelectField
              label="Type"
              value={type}
              onChange={(e) => setType(e.target.value as JournalType)}
              hint={
                type === 'J02'
                  ? 'For the balances you start with.'
                  : 'Customer, supplier, stock and staff expense balances can only be set by an opening balance.'
              }
            >
              {MANUAL_JOURNAL_TYPES.map((t) => (
                <option key={t} value={t}>
                  {JOURNAL_TYPES[t]}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Description"
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              required
              maxLength={300}
              error={
                tried && memo.trim().length < 3 ? 'Say what this adjustment is for.' : undefined
              }
            />
            <SelectField
              label="Currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              hint="Your books are kept in naira."
            >
              {JOURNAL_CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c === 'NGN' ? 'Naira (NGN)' : c}
                </option>
              ))}
            </SelectField>
            {foreign && (
              <TextField
                label={`Naira for 1 ${currency}`}
                inputMode="decimal"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
                required
                hint={
                  rateOk && read.debits > 0n
                    ? `The journal comes to ${formatNaira(toKobo(read.debits, rateText))}.`
                    : 'For example 1550.25.'
                }
                error={tried && !rateOk ? 'Enter the rate used, above zero.' : undefined}
              />
            )}
          </div>
          <JournalLines
            lines={lines}
            onLines={setLines}
            tried={tried}
            type={type}
            currency={currency}
          />
          <div className="form-actions submit-first">
            <Button type="submit" loading={s.pending}>
              {draft ? 'Save changes' : 'Save draft'}
            </Button>
            <Link
              className="btn btn-ghost"
              href={draft ? `/accounting/journals/${draft.id}` : '/accounting/journal-entries'}
            >
              Cancel
            </Link>
          </div>
        </form>
      </Card>
      <Modal
        open={duplicate !== null}
        onClose={() => setDuplicate(null)}
        title="Is this journal already recorded?"
      >
        <div className="stack">
          <p>{duplicate}.</p>
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setDuplicate(null)}>
              Go back
            </Button>
            <Button
              loading={s.pending}
              onClick={() => {
                setDuplicate(null);
                void save(true);
              }}
            >
              Save it anyway
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
