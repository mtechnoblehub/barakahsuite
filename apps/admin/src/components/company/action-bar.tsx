'use client';
import { Button, Icon, SelectField, TextField } from '@barakah/ui';
import { useEffect, useState } from 'react';
import { act, get } from '@/lib/api';
import type { CompanyDetail } from '@/lib/company-detail';
import { ActionForm } from './action-form';
import { RenewalReminderForm } from './renewal-reminder';

type Key =
  | 'period'
  | 'suspend'
  | 'reinstate'
  | 'delete'
  | 'restore'
  | 'trial'
  | 'free'
  | 'plan'
  | 'cancel'
  | 'reactivate'
  | 'bank'
  | 'remind';

const can = (d: CompanyDetail, p: string) => d.permissions.includes(p);

export function ActionBar({ detail: d, reload }: { detail: CompanyDetail; reload: () => void }) {
  const [open, setOpen] = useState<Key | null>(null);
  const c = d.company;
  const base = `/admin/companies/${c.id}`;
  const close = () => setOpen(null);
  // a deleted business is only restored; nothing else is changed until then
  const closed = c.status === 'closed' || c.status === 'deleted';
  const sub = d.subscription;

  const buttons: Array<{ key: Key; label: string; icon: string; show: boolean; danger?: boolean }> =
    [
      {
        key: 'remind',
        label: 'Send renewal reminder',
        icon: 'bell',
        show:
          can(d, 'bulk:email') &&
          c.status === 'active' &&
          ['trialing', 'active', 'past_due', 'expired'].includes(c.lifecycle),
      },
      {
        key: 'suspend',
        label: 'Suspend',
        icon: 'lock',
        show: can(d, 'companies:status') && c.status === 'active',
        danger: true,
      },
      {
        key: 'reinstate',
        label: 'Reinstate',
        icon: 'lock-open',
        show: can(d, 'companies:status') && c.status === 'suspended',
      },
      {
        key: 'delete',
        label: 'Delete',
        icon: 'trash-2',
        show: can(d, 'companies:close') && !closed,
        danger: true,
      },
      {
        key: 'restore',
        label: 'Restore',
        icon: 'history',
        show: can(d, 'companies:close') && c.status === 'deleted',
      },
      {
        key: 'trial',
        label: 'Extend trial',
        icon: 'clock',
        show:
          can(d, 'subscriptions:manage') &&
          !closed &&
          c.lifecycle !== 'active' &&
          c.lifecycle !== 'past_due',
      },
      {
        key: 'free',
        label: 'Give free time',
        icon: 'flag',
        show: can(d, 'subscriptions:manage') && !closed,
      },
      {
        key: 'bank',
        label: 'Record bank transfer',
        icon: 'landmark',
        show: can(d, 'subscriptions:manage') && !closed,
      },
      {
        key: 'period',
        label: 'Correct paid period',
        icon: 'calendar',
        show: can(d, 'subscriptions:manage') && !closed && !!sub,
      },
      {
        key: 'plan',
        label: 'Change plan',
        icon: 'refresh-cw',
        show: can(d, 'subscriptions:manage') && !closed,
      },
      {
        key: 'cancel',
        label: 'Cancel subscription',
        icon: 'x',
        show:
          can(d, 'subscriptions:manage') &&
          !closed &&
          !!sub &&
          c.lifecycle !== 'cancelled' &&
          !sub.cancelAtPeriodEnd,
        danger: true,
      },
      {
        key: 'reactivate',
        label: 'Undo cancellation',
        icon: 'check',
        show:
          can(d, 'subscriptions:manage') &&
          !closed &&
          !!sub &&
          (c.lifecycle === 'cancelled' || sub.cancelAtPeriodEnd),
      },
    ];
  const shown = buttons.filter((b) => b.show);
  if (shown.length === 0) return null;

  return (
    <>
      <div className="toolbar" role="group" aria-label="Actions for this business">
        {shown.map((b) => (
          <Button
            key={b.key}
            type="button"
            small
            variant={b.danger ? 'secondary' : 'secondary'}
            onClick={() => setOpen(b.key)}
          >
            <Icon name={b.icon} size="sm" /> {b.label}
          </Button>
        ))}
      </div>

      {open === 'remind' && (
        <RenewalReminderForm
          ids={[c.id]}
          title={`Remind ${c.name} to renew`}
          onClose={close}
          onDone={reload}
        />
      )}
      {open === 'suspend' && (
        <ActionForm
          title={`Suspend ${c.name}`}
          sub="Nobody in this business will be able to use the app until it is reinstated."
          consequence="The owner is told by e-mail. People who belong to other businesses are not affected."
          submit="Suspend"
          danger
          done="Business suspended"
          onClose={close}
          onDone={reload}
          run={(reason) => act('POST', `${base}/status`, { to: 'suspended', reason })}
        />
      )}
      {open === 'reinstate' && (
        <ActionForm
          title={`Reinstate ${c.name}`}
          consequence="Everyone can sign in again, and the owner is told by e-mail."
          submit="Reinstate"
          done="Business reinstated"
          onClose={close}
          onDone={reload}
          run={(reason) => act('POST', `${base}/status`, { to: 'active', reason })}
        />
      )}
      {open === 'delete' && (
        <ActionForm
          title={`Delete ${c.name}`}
          sub="Nobody in this business will be able to use the app. You can restore it, as it was, for 30 days."
          consequence="The owner is told by e-mail. After 30 days it is closed for good and can no longer be restored. Its records are kept."
          submit="Delete"
          danger
          done="Business deleted"
          onClose={close}
          onDone={reload}
          run={(reason) => act('POST', `${base}/delete`, { reason })}
        />
      )}
      {open === 'restore' && (
        <ActionForm
          title={`Restore ${c.name}`}
          sub="Puts the business back as it was before it was deleted, with all its records."
          consequence="Everyone can sign in again and the owner is told by e-mail. A business that was suspended when it was deleted stays suspended."
          submit="Restore"
          done="Business restored"
          onClose={close}
          onDone={reload}
          run={(reason) => act('POST', `${base}/restore`, { reason })}
        />
      )}
      {open === 'trial' && <TrialForm base={base} name={c.name} onClose={close} onDone={reload} />}
      {open === 'period' && (
        <PeriodForm base={base} name={c.name} sub={sub} onClose={close} onDone={reload} />
      )}
      {open === 'free' && (
        <FreeForm base={base} name={c.name} sub={sub} onClose={close} onDone={reload} />
      )}
      {open === 'plan' && (
        <PlanForm base={base} current={sub?.planKey} onClose={close} onDone={reload} />
      )}
      {open === 'bank' && (
        <BankForm base={base} current={sub?.planKey} onClose={close} onDone={reload} />
      )}
      {open === 'cancel' && (
        <CancelForm
          base={base}
          paid={!!sub?.periodEnd && c.lifecycle !== 'trialing'}
          onClose={close}
          onDone={reload}
        />
      )}
      {open === 'reactivate' && (
        <ActionForm
          title="Undo the cancellation"
          sub="Works while there is paid time left."
          submit="Undo cancellation"
          done="Cancellation undone"
          onClose={close}
          onDone={reload}
          run={(reason) => act('POST', `${base}/subscription/reactivate`, { reason })}
        />
      )}
    </>
  );
}

interface FormProps {
  base: string;
  onClose: () => void;
  onDone: () => void;
}

function TrialForm({ base, name, onClose, onDone }: FormProps & { name: string }) {
  const [days, setDays] = useState('7');
  return (
    <ActionForm
      title={`Extend the trial for ${name}`}
      sub="Days are added to the end of the trial. A trial that has already ended starts again from today."
      consequence="The owner is told by e-mail."
      submit="Extend trial"
      done="Trial extended"
      onClose={onClose}
      onDone={onDone}
      run={(reason) =>
        act('POST', `${base}/subscription/extend-trial`, { days: Number(days), reason })
      }
    >
      <TextField
        label="Days to add"
        type="number"
        min={1}
        max={365}
        value={days}
        onChange={(e) => setDays(e.target.value)}
      />
    </ActionForm>
  );
}

const DAY_MS = 86_400_000;
/** a moment's calendar day in Lagos (UTC+1 all year), as YYYY-MM-DD */
const lagosDay = (t: number) => new Date(t + 3_600_000).toISOString().slice(0, 10);
const showDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

/**
 * Where free time starts, as the server works it out: after the paid period, after a trial that is still
 * running (so no trial days are lost), or today when the plan has already ended.
 */
function freeTimeStart(sub: CompanyDetail['subscription']): { at: number; why: string } {
  const now = Date.now();
  const end = sub?.periodEnd ? new Date(sub.periodEnd).getTime() : 0;
  const trial = sub?.trialEndsAt ? new Date(sub.trialEndsAt).getTime() : 0;
  if (sub?.storedStatus === 'active' && end > now)
    return { at: end, why: 'when their paid plan ends' };
  if (sub?.storedStatus === 'trialing' && trial > now)
    return { at: trial, why: 'when their trial ends' };
  return { at: now, why: 'today, as their plan has already ended' };
}

function FreeForm({
  base,
  name,
  sub,
  onClose,
  onDone,
}: FormProps & { name: string; sub: CompanyDetail['subscription'] }) {
  const start = freeTimeStart(sub);
  const fromDay = lagosDay(start.at);
  const firstChoice = lagosDay(start.at + DAY_MS);
  const [until, setUntil] = useState(lagosDay(start.at + 30 * DAY_MS));
  // whole calendar days, from the day the plan ends to the chosen last day
  const days = until > fromDay ? Math.round((Date.parse(until) - Date.parse(fromDay)) / DAY_MS) : 0;
  return (
    <ActionForm
      title={`Give ${name} free time`}
      sub="Extends their plan from the day it ends to the day you choose. No invoice is raised and nothing is charged."
      consequence="The owner is told by e-mail."
      submit="Give free time"
      done="Free time added"
      onClose={onClose}
      onDone={onDone}
      run={(reason) => act('POST', `${base}/subscription/grant-free-period`, { until, reason })}
    >
      <TextField label="Starts from" value={`${showDay(fromDay)}, ${start.why}`} readOnly />
      <TextField
        label="Free until"
        type="date"
        min={firstChoice}
        value={until}
        onChange={(e) => setUntil(e.target.value)}
        hint={
          days > 0
            ? `${days} day${days === 1 ? '' : 's'} of free time, through ${showDay(until)}.`
            : `Choose a day after ${showDay(fromDay)}.`
        }
        error={until && until <= fromDay ? `Choose a day after ${showDay(fromDay)}.` : undefined}
      />
    </ActionForm>
  );
}

/**
 * Set the paid period by hand, for a record that came out wrong. Starts from the dates on record, so staff
 * change only what is wrong.
 */
function PeriodForm({
  base,
  name,
  sub,
  onClose,
  onDone,
}: FormProps & { name: string; sub: CompanyDetail['subscription'] }) {
  const today = lagosDay(Date.now());
  const [from, setFrom] = useState(
    sub?.periodStart ? lagosDay(Date.parse(sub.periodStart)) : today,
  );
  const [to, setTo] = useState(
    sub?.periodEnd ? lagosDay(Date.parse(sub.periodEnd)) : lagosDay(Date.now() + 30 * DAY_MS),
  );
  const days = to > from ? Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) : 0;
  const now =
    sub?.periodStart && sub.periodEnd
      ? `${showDay(lagosDay(Date.parse(sub.periodStart)))} to ${showDay(lagosDay(Date.parse(sub.periodEnd)))}`
      : 'no paid period yet';
  return (
    <ActionForm
      title={`Correct ${name}'s paid period`}
      sub={`On record now: ${now}. Use this when the dates are wrong, for example a transfer that was counted from the day it was entered instead of the day it was paid.`}
      consequence="No invoice is raised and nothing is charged. The owner is told the new dates by e-mail."
      submit="Correct the period"
      done="Paid period corrected"
      onClose={onClose}
      onDone={onDone}
      run={(reason) => act('POST', `${base}/subscription/correct-period`, { from, to, reason })}
    >
      <TextField
        label="Paid from"
        type="date"
        value={from}
        onChange={(e) => setFrom(e.target.value)}
      />
      <TextField
        label="Paid until"
        type="date"
        min={from}
        value={to}
        onChange={(e) => setTo(e.target.value)}
        hint={
          days > 0
            ? `${days} day${days === 1 ? '' : 's'}: ${showDay(from)} to ${showDay(to)}.${to < today ? ' This period has already ended, so the plan will show as ended.' : ''}`
            : undefined
        }
        error={to && from && to <= from ? 'The end must come after the start.' : undefined}
      />
    </ActionForm>
  );
}

function usePlans() {
  const [plans, setPlans] = useState<Array<{ key: string; name: string }>>([]);
  useEffect(() => {
    get<{ plans: Array<{ key: string; name: string }> }>('/admin/companies/facets')
      .then((f) => setPlans(f.plans))
      .catch(() => setPlans([]));
  }, []);
  return plans;
}

function PlanForm({ base, current, onClose, onDone }: FormProps & { current?: string }) {
  const plans = usePlans();
  const [planKey, setPlanKey] = useState(current ?? '');
  const [when, setWhen] = useState('now');
  return (
    <ActionForm
      title="Change plan"
      sub="A plan with fewer seats than the business has people is refused."
      consequence="The owner is told by e-mail."
      submit="Change plan"
      done="Plan changed"
      onClose={onClose}
      onDone={onDone}
      run={(reason) => act('POST', `${base}/subscription/change-plan`, { planKey, when, reason })}
    >
      <SelectField label="New plan" value={planKey} onChange={(e) => setPlanKey(e.target.value)}>
        {plans.map((p) => (
          <option key={p.key} value={p.key}>
            {p.name}
          </option>
        ))}
      </SelectField>
      <SelectField label="When" value={when} onChange={(e) => setWhen(e.target.value)}>
        <option value="now">Now</option>
        <option value="renewal">At the next renewal</option>
      </SelectField>
    </ActionForm>
  );
}

function BankForm({ base, current, onClose, onDone }: FormProps & { current?: string }) {
  const plans = usePlans();
  const [planKey, setPlanKey] = useState(current ?? '');
  const [period, setPeriod] = useState('monthly');
  const [bankReference, setRef] = useState('');
  const [amount, setAmount] = useState('');
  const [paidOn, setPaidOn] = useState('');
  const [promoCode, setPromoCode] = useState('');
  return (
    <ActionForm
      title="Record a bank transfer"
      sub="Creates a paid invoice and a payment, and starts or extends their paid period, the same as an online payment."
      consequence="The owner gets a receipt by e-mail. The same bank reference cannot be recorded twice."
      reasonLabel="Note"
      reasonHint="Where the money came from, or who confirmed it."
      submit="Record payment"
      done="Payment recorded"
      onClose={onClose}
      onDone={onDone}
      run={(note) =>
        act('POST', `${base}/subscription/offline-payment`, {
          planKey,
          period,
          bankReference,
          note,
          ...(amount.trim() ? { amountKobo: String(Math.round(Number(amount) * 100)) } : {}),
          ...(paidOn ? { paidOn } : {}),
          ...(promoCode.trim() ? { promoCode: promoCode.trim() } : {}),
        })
      }
    >
      <SelectField
        label="Plan paid for"
        value={planKey}
        onChange={(e) => setPlanKey(e.target.value)}
      >
        {plans.map((p) => (
          <option key={p.key} value={p.key}>
            {p.name}
          </option>
        ))}
      </SelectField>
      <SelectField label="Period" value={period} onChange={(e) => setPeriod(e.target.value)}>
        <option value="monthly">Monthly</option>
        <option value="yearly">Yearly</option>
      </SelectField>
      <TextField
        label="Bank reference"
        value={bankReference}
        maxLength={64}
        onChange={(e) => setRef(e.target.value)}
      />
      <TextField
        label="Amount in naira (optional)"
        hint="Leave empty to charge the plan's list price."
        inputMode="decimal"
        value={amount}
        disabled={!!promoCode.trim()}
        onChange={(e) => setAmount(e.target.value)}
      />
      <TextField
        label="Promo code (optional)"
        hint="The code's discount or free time is applied and counted as a use. Leave the amount empty."
        value={promoCode}
        maxLength={32}
        disabled={!!amount.trim()}
        onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
      />
      <TextField
        label="Paid on (optional)"
        type="date"
        value={paidOn}
        max={new Date().toISOString().slice(0, 10)}
        onChange={(e) => setPaidOn(e.target.value)}
      />
    </ActionForm>
  );
}

function CancelForm({ base, paid, onClose, onDone }: FormProps & { paid: boolean }) {
  const [when, setWhen] = useState(paid ? 'period_end' : 'now');
  return (
    <ActionForm
      title="Cancel the subscription"
      sub={
        paid
          ? 'They keep what they paid for until the period ends, unless you cancel at once.'
          : 'There is nothing paid for, so this ends it now.'
      }
      consequence="The owner is told by e-mail."
      submit="Cancel subscription"
      danger
      done="Subscription cancelled"
      onClose={onClose}
      onDone={onDone}
      run={(reason) => act('POST', `${base}/subscription/cancel`, { when, reason })}
    >
      {paid && (
        <SelectField label="When" value={when} onChange={(e) => setWhen(e.target.value)}>
          <option value="period_end">At the end of the paid period</option>
          <option value="now">At once</option>
        </SelectField>
      )}
    </ActionForm>
  );
}
