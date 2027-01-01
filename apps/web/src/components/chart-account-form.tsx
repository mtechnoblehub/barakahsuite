'use client';
import {
  ACCOUNT_CLASSES,
  type AccountClass,
  JOURNAL_CURRENCIES,
  LINE_DIMENSIONS,
  type LineDimension,
} from '@barakah/contracts';
import { Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from '@/lib/api';
import type { ChartAccount } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

const TYPES: Array<[ChartAccount['type'], string]> = [
  ['asset', 'Asset'],
  ['liability', 'Liability'],
  ['equity', 'Equity'],
  ['income', 'Income'],
  ['expense', 'Expense'],
];

const CLASSES = Object.entries(ACCOUNT_CLASSES) as Array<[string, AccountClass]>;

export function ChartAccountForm({
  open,
  onClose,
  accounts,
  account,
  parentId: presetParent,
  taxRates,
  funds,
}: {
  open: boolean;
  onClose: () => void;
  accounts: ChartAccount[];
  account?: ChartAccount;
  parentId?: string;
  taxRates: Array<{ id: string; name: string }>;
  funds: Array<{ id: string; name: string }>;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [code, setCode] = useState(account?.code ?? '');
  const [name, setName] = useState(account?.name ?? '');
  const [parentId, setParentId] = useState(account?.parentId ?? presetParent ?? '');
  const parent = accounts.find((a) => a.id === parentId);
  const [ownType, setType] = useState<ChartAccount['type']>(account?.type ?? 'asset');
  const type = parent?.type ?? ownType;
  const [group, setGroup] = useState(account?.isGroup ?? false);
  const [ownClass, setClass] = useState(account?.accountClass ?? 'general');
  const [term, setTerm] = useState<string>(account?.term ?? '');
  const [description, setDescription] = useState(account?.description ?? '');
  const was = {
    currency: account?.currency ?? '',
    taxRateId: account?.taxRate?.id ?? '',
    fundId: account?.fund?.id ?? '',
    validFrom: account?.validFrom ?? '',
    validTo: account?.validTo ?? '',
  };
  const [rules, setRules] = useState(was);
  const rule = (k: keyof typeof was) => ({
    value: rules[k],
    onChange: (e: { target: { value: string } }) =>
      setRules((r) => ({ ...r, [k]: e.target.value })),
  });
  const wasMust = account?.requiredDimensions ?? [];
  const [must, setMust] = useState<LineDimension[]>(wasMust);
  const mustChanged = !group && [...must].sort().join() !== [...wasMust].sort().join();
  // only what was changed is sent, so an account the system posts to can still be renamed
  const changedRules = Object.fromEntries(
    (Object.keys(was) as Array<keyof typeof was>)
      .filter((k) => !group && rules[k] !== was[k])
      .map((k) => [k, rules[k] || null]),
  );
  const sentRules = { ...changedRules, ...(mustChanged ? { requiredDimensions: must } : {}) };
  const [tried, setTried] = useState(false);
  const s = useSubmit();
  const editing = Boolean(account);
  const codeLocked = editing && (account!.isSystem || account!.isMapped || account!.hasPostings);
  const classLocked = editing && (account!.isSystem || account!.isMapped || account!.isGroup);
  const classes = CLASSES.filter(([, k]) => k.type === type && k.selectable);
  const accountClass = classes.some(([k]) => k === ownClass) ? ownClass : '';
  const classChanged = accountClass !== '' && accountClass !== account?.accountClass;
  const hasTerm = !group && (type === 'asset' || type === 'liability');
  const bad = {
    code: !/^[0-9A-Za-z.-]{2,12}$/.test(code.trim()),
    name: name.trim().length < 2,
  };
  const parents = accounts.filter(
    (a) => a.isGroup && a.isActive && a.type === type && a.id !== account?.id,
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (bad.code || bad.name) return;
    void s.run(async () => {
      if (editing)
        await api(`/accounting/accounts/${account!.id}`, {
          method: 'PATCH',
          body: {
            ...(codeLocked ? {} : { code: code.trim() }),
            name: name.trim(),
            description: description.trim(),
            ...sentRules,
            ...(!classLocked && classChanged ? { accountClass } : {}),
            ...(hasTerm && term !== (account!.term ?? '') ? { term: term || null } : {}),
            ...((account!.isSystem && !account!.isGroup) || parentId === (account!.parentId ?? '')
              ? {}
              : { parentId: parentId || null }),
          },
        });
      else
        await api('/accounting/accounts', {
          method: 'POST',
          body: {
            code: code.trim(),
            name: name.trim(),
            type,
            ...(parentId ? { parentId } : {}),
            isGroup: group,
            ...sentRules,
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(!group && accountClass ? { accountClass } : {}),
            ...(hasTerm && term ? { term } : {}),
          },
        });
      await qc.invalidateQueries();
      toast(editing ? 'Account saved' : 'Account added');
      onClose();
    });
  };
  return (
    <Modal open={open} onClose={onClose} title={editing ? `Edit ${account!.code}` : 'New account'}>
      <form onSubmit={submit} noValidate>
        <div className="form-grid">
          <TextField
            label="Account code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={codeLocked}
            required
            hint={
              codeLocked
                ? 'This account has been posted to or is used by the system, so its code is fixed.'
                : 'Unique, for example 6220.'
            }
            error={tried && bad.code ? 'Use 2 to 12 letters, digits, dots or dashes.' : undefined}
          />
          <TextField
            label="Account name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
            error={tried && bad.name ? 'Give it a name.' : undefined}
          />
          <SelectField
            label="Kind"
            value={type}
            onChange={(e) => setType(e.target.value as ChartAccount['type'])}
            disabled={editing || Boolean(parent)}
            hint={parent ? 'It takes the kind of its parent.' : undefined}
          >
            {TYPES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Under"
            value={parentId}
            onChange={(e) => setParentId(e.target.value)}
            disabled={editing && account!.isSystem && !account!.isGroup}
            hint="Only group accounts can hold others."
          >
            <option value="">No parent (top level)</option>
            {parents.map((p) => (
              <option key={p.id} value={p.id}>
                {p.code} {p.name}
              </option>
            ))}
          </SelectField>
          {!editing && (
            <SelectField
              label="This account is"
              value={group ? 'group' : 'post'}
              onChange={(e) => setGroup(e.target.value === 'group')}
              hint={
                group
                  ? 'A heading that holds other accounts. Nothing is posted to it.'
                  : 'Transactions are posted to it.'
              }
            >
              <option value="post">An account to post to</option>
              <option value="group">A group that holds other accounts</option>
            </SelectField>
          )}
          {!group && !classLocked && (
            <SelectField
              label="Class"
              value={accountClass}
              onChange={(e) => setClass(e.target.value)}
              hint="Where it appears in the financial statements."
            >
              <option value="">Not classified</option>
              {classes.map(([k, d]) => (
                <option key={k} value={k}>
                  {d.label}
                </option>
              ))}
            </SelectField>
          )}
          {hasTerm && (
            <SelectField
              label="Falls due"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              hint="Which part of the balance sheet it appears in."
            >
              <option value="">Follow its class</option>
              <option value="current">Within a year (current)</option>
              <option value="non_current">After more than a year (non-current)</option>
            </SelectField>
          )}
          <TextField
            label="What it is for"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={300}
            hint="Optional."
          />
        </div>
        {!group && (
          <details
            className="stack"
            open={wasMust.length > 0 || Object.values(was).some(Boolean) || undefined}
          >
            <summary>What it will take (optional)</summary>
            <div className="form-grid">
              <SelectField
                label="Currency"
                {...rule('currency')}
                hint="Entries in any other currency are refused."
              >
                <option value="">Any currency</option>
                {JOURNAL_CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    Only {c}
                  </option>
                ))}
              </SelectField>
              {funds.length > 0 && (
                <SelectField
                  label="Fund"
                  {...rule('fundId')}
                  hint="Money of any other fund is refused."
                >
                  <option value="">Any fund, or none</option>
                  {funds.map((f) => (
                    <option key={f.id} value={f.id}>
                      Only {f.name}
                    </option>
                  ))}
                </SelectField>
              )}
              <SelectField label="Tax rate" {...rule('taxRateId')} hint="The tax it goes with.">
                <option value="">None</option>
                {taxRates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </SelectField>
              <TextField label="First day in use" type="date" {...rule('validFrom')} />
              <TextField label="Last day in use" type="date" {...rule('validTo')} />
            </div>
            <fieldset className="stack">
              <legend>Every entry on it must name</legend>
              {(Object.entries(LINE_DIMENSIONS) as Array<[LineDimension, string]>).map(
                ([k, label]) => (
                  <label className="check" key={k}>
                    <input
                      type="checkbox"
                      checked={must.includes(k)}
                      onChange={(e) =>
                        setMust((m) => (e.target.checked ? [...m, k] : m.filter((x) => x !== k)))
                      }
                    />
                    {label}
                  </label>
                ),
              )}
              <p className="muted small">
                New entries without them are refused. Entries already posted stay as they are.
              </p>
            </fieldset>
          </details>
        )}
        <div className="modal-actions">
          <Button allowReadOnly type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending}>
            {editing ? 'Save' : 'Add account'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
