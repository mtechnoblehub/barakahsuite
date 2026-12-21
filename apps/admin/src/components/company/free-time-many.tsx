'use client';
import { SelectField, TextField } from '@barakah/ui';
import { useEffect, useState } from 'react';
import { act, get } from '@/lib/api';
import { ActionForm } from './action-form';

/** How much free time: a number of days or of months. */
function useAmount() {
  const [unit, setUnit] = useState<'days' | 'months'>('days');
  const [value, setValue] = useState('7');
  const n = Math.max(0, Math.floor(Number(value) || 0));
  const body = unit === 'months' ? { months: n } : { days: n };
  const words = `${n} ${unit === 'months' ? 'month' : 'day'}${n === 1 ? '' : 's'}`;
  const fields = (
    <div className="form-grid">
      <TextField
        label={unit === 'months' ? 'Months to give' : 'Days to give'}
        type="number"
        min={1}
        max={unit === 'months' ? 12 : 366}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <SelectField
        label="In"
        value={unit}
        onChange={(e) => setUnit(e.target.value as 'days' | 'months')}
      >
        <option value="days">Days</option>
        <option value="months">Months</option>
      </SelectField>
    </div>
  );
  return { body, words, fields };
}

const SUB =
  'Each business gets the time added where its plan or trial ends (from today if it has already ended). No invoice is raised.';

/** Free time for the businesses ticked in the list. */
export function BulkFreeTimeForm({
  ids,
  onClose,
  onDone,
}: {
  ids: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const a = useAmount();
  const n = `${ids.length} business${ids.length === 1 ? '' : 'es'}`;
  return (
    <ActionForm
      title={`Give ${n} free time`}
      sub={SUB}
      consequence={`Each owner is told by e-mail. ${a.words} for each of ${n}.`}
      submit="Give free time"
      done="Free time added"
      onClose={onClose}
      onDone={onDone}
      run={(reason) => act('POST', '/admin/companies-bulk/free-time', { ids, ...a.body, reason })}
    >
      {a.fields}
    </ActionForm>
  );
}

/** Free time for every eligible business, for example after downtime. Shows how many before confirming. */
export function EveryoneFreeTimeForm({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: () => void;
}) {
  const a = useAmount();
  const [audience, setAudience] = useState<'all' | 'paying' | 'trialing'>('all');
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    setCount(null);
    get<{ count: number }>(`/admin/companies/free-time-all/preview?audience=${audience}`)
      .then((r) => setCount(r.count))
      .catch(() => setCount(null));
  }, [audience]);
  const reach =
    count === null
      ? 'Counting…'
      : `${count} business${count === 1 ? '' : 'es'} will get ${a.words}.`;
  return (
    <ActionForm
      title="Give everyone free time"
      sub={`${SUB} Use this to make up for downtime.`}
      consequence={`${reach} Every owner is told by e-mail, and this cannot be undone in one step.`}
      submit="Give free time to all"
      danger
      done="Free time added"
      onClose={onClose}
      onDone={onDone}
      run={(reason) =>
        act('POST', '/admin/companies/free-time-all', {
          audience,
          ...a.body,
          reason,
          confirmCount: count ?? -1,
        })
      }
    >
      <SelectField
        label="Who"
        value={audience}
        onChange={(e) => setAudience(e.target.value as typeof audience)}
        hint={reach}
      >
        <option value="all">Paying and on a trial</option>
        <option value="paying">Paying (including those in their grace days)</option>
        <option value="trialing">On a trial</option>
      </SelectField>
      {a.fields}
    </ActionForm>
  );
}
