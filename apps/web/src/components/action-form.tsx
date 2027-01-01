'use client';
import {
  Alert,
  Button,
  Modal,
  parseNairaToKobo,
  SelectField,
  TextField,
  useToast,
} from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { savedMessage, type MaybeRequested } from '@/components/posting-requests';
import { api } from '@/lib/api';
import { lagosToday } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

export type Values = Record<string, string>;

export interface ActionField {
  name: string;
  label: string;
  /**
   * `money` is typed in naira and sent in kobo; `percent` is sent in hundredths of a percent. `account` and `bank`
   * bring their own list: `types` says which kinds of account to offer.
   */
  kind?: 'text' | 'money' | 'percent' | 'number' | 'date' | 'select' | 'account' | 'bank';
  types?: string[];
  options?: Array<{ value: string; label: string }>;
  optional?: boolean;
  hint?: string;
  value?: string;
  /** fewest characters in a text field */
  min?: number;
  /** left out of the form, and of what is sent, while this is false */
  when?: (v: Values) => boolean;
}

export interface FormAction {
  title: string;
  intro?: string;
  fields: ActionField[];
  submit: string;
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  /** sent along with the fields */
  extra?: object;
  /** changes the field values just before they are sent */
  body?: (sent: Record<string, unknown>) => object;
  done: string;
  danger?: boolean;
}

/** Asking why something is undone: the same for everything that can be reversed. */
export const reverseAction = (
  title: string,
  path: string,
  intro: string,
  done: string,
): FormAction => ({
  title,
  intro,
  path,
  done,
  submit: 'Reverse',
  danger: true,
  fields: [{ name: 'reason', label: 'Reason', min: 3 }],
});

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  isGroup?: boolean;
  isActive?: boolean;
}

const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;

function read(f: ActionField, raw: string): { ok: boolean; value?: unknown } {
  const v = raw.trim();
  if (!v) return { ok: Boolean(f.optional) || f.kind === 'bank' };
  if (f.kind === 'money') {
    const k = parseNairaToKobo(v);
    return k !== null && k >= 0n && (k > 0n || Boolean(f.optional))
      ? { ok: true, value: k.toString() }
      : { ok: false };
  }
  if (f.kind === 'percent') {
    const bp = Math.round(Number(v) * 100);
    return PERCENT.test(v) && bp > 0 && bp <= 10_000 ? { ok: true, value: bp } : { ok: false };
  }
  if (f.kind === 'number')
    return /^\d{1,4}$/.test(v) && Number(v) > 0 ? { ok: true, value: Number(v) } : { ok: false };
  return { ok: v.length >= (f.min ?? 1), value: v };
}

/** One dialog for the short forms of a page: opened with what to ask and where to send it. */
export function ActionForm({ action, onClose }: { action: FormAction; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [values, setValues] = useState<Values>(() =>
    Object.fromEntries(
      action.fields.map((f) => [f.name, f.value ?? (f.kind === 'date' ? lagosToday() : '')]),
    ),
  );
  const accounts = useApi<{ accounts: Account[] }>('/accounting/chart', undefined, {
    enabled: action.fields.some((f) => f.kind === 'account'),
  });
  const banks = useApi<{ bankAccounts: Array<{ id: string; name: string; isDefault: boolean }> }>(
    '/accounting/bank-account-options',
    undefined,
    { enabled: action.fields.some((f) => f.kind === 'bank') },
  );
  const shown = action.fields.filter((f) => !f.when || f.when(values));
  const set = (name: string, value: string) => setValues((v) => ({ ...v, [name]: value }));
  const parsed = shown.map((f) => ({ f, r: read(f, values[f.name] ?? '') }));
  const choices = (f: ActionField) =>
    f.kind === 'account'
      ? (accounts.data?.accounts ?? [])
          .filter(
            (a) => !a.isGroup && a.isActive !== false && (!f.types || f.types.includes(a.type)),
          )
          .map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }))
      : f.kind === 'bank'
        ? (banks.data?.bankAccounts ?? [])
            .filter((b) => !b.isDefault)
            .map((b) => ({ value: b.id, label: b.name }))
        : (f.options ?? []);
  const none = (f: ActionField) =>
    f.kind === 'bank' ? 'Main bank account' : f.optional ? 'None' : 'Choose one';
  return (
    <Modal open onClose={onClose} title={action.title}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void s.run(async () => {
            const sent = Object.fromEntries(
              parsed.filter((x) => x.r.value !== undefined).map((x) => [x.f.name, x.r.value]),
            );
            const r = await api<MaybeRequested>(action.path, {
              method: action.method ?? 'POST',
              body: { ...action.extra, ...(action.body ? action.body(sent) : sent) },
            });
            await qc.invalidateQueries();
            toast(savedMessage(r, action.done), 'success');
            onClose();
          });
        }}
      >
        {action.intro && <p className="small muted">{action.intro}</p>}
        {accounts.isError && <Alert tone="danger">Could not load your accounts.</Alert>}
        {shown.map((f) =>
          f.kind === 'select' || f.kind === 'account' || f.kind === 'bank' ? (
            <SelectField
              key={f.name}
              label={f.label}
              hint={f.hint}
              value={values[f.name] ?? ''}
              required={!f.optional && f.kind !== 'bank'}
              onChange={(e) => set(f.name, e.target.value)}
            >
              {!(f.kind === 'select' && f.value) && <option value="">{none(f)}</option>}
              {choices(f).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </SelectField>
          ) : (
            <TextField
              key={f.name}
              label={f.optional ? `${f.label} (optional)` : f.label}
              hint={f.hint}
              type={f.kind === 'date' ? 'date' : 'text'}
              inputMode={
                f.kind === 'number'
                  ? 'numeric'
                  : f.kind === 'money' || f.kind === 'percent'
                    ? 'decimal'
                    : undefined
              }
              value={values[f.name] ?? ''}
              required={!f.optional}
              onChange={(e) => set(f.name, e.target.value)}
            />
          ),
        )}
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={action.danger ? 'danger' : 'primary'}
            loading={s.pending}
            disabled={parsed.some((x) => !x.r.ok)}
          >
            {action.submit}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
