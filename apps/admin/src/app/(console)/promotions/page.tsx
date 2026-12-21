'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  PageHead,
  SelectField,
  Skeleton,
  Stat,
  TextAreaField,
  TextField,
  formatNaira,
  parseNairaToKobo,
  useToast,
} from '@barakah/ui';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { act, ApiError, get } from '@/lib/api';
import { useSession } from '@/lib/session';

type Kind = 'percent' | 'amount' | 'free_time';
type Status = 'draft' | 'active' | 'inactive';
interface Promotion {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: Kind;
  percent: number | null;
  amountKobo: string | null;
  bonusMonths: number;
  bonusDays: number;
  planKeys: string[];
  periods: string[];
  audience: 'everyone' | 'new' | 'existing';
  startsAt: string | null;
  endsAt: string | null;
  maxRedemptions: number | null;
  perBusinessLimit: number;
  redeemedCount: number;
  partnerId: string | null;
  partnerName: string | null;
  status: Status;
  uses: number;
  businesses: number;
  revenue: string;
  discountGiven: string;
}
interface Partner {
  id: string;
  name: string;
  code: string;
}
interface Use {
  status: string;
  business: string;
  invoice: string;
  paid: string;
  discount: string;
  created_at: string;
  applied_at: string | null;
}

const STATUS: Record<Status, { label: string; tone: 'success' | 'neutral' | 'warning' }> = {
  active: { label: 'Live', tone: 'success' },
  draft: { label: 'Draft', tone: 'neutral' },
  inactive: { label: 'Off', tone: 'warning' },
};
const lagosDay = (iso: string | null) =>
  iso ? new Date(Date.parse(iso) + 3_600_000).toISOString().slice(0, 10) : '';
const showDay = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Africa/Lagos',
      })
    : '';

/** What a code gives, in a few words. */
function offer(
  p: Pick<Promotion, 'kind' | 'percent' | 'amountKobo' | 'bonusMonths' | 'bonusDays'>,
) {
  if (p.kind === 'percent') return `${p.percent}% off`;
  if (p.kind === 'amount') return `${formatNaira(p.amountKobo ?? '0')} off`;
  const parts = [
    p.bonusMonths ? `${p.bonusMonths} month${p.bonusMonths === 1 ? '' : 's'}` : '',
    p.bonusDays ? `${p.bonusDays} day${p.bonusDays === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return `${parts.join(' and ')} free`;
}

/** Who and when a code works for, in a few words. */
function limits(p: Promotion, planName: (k: string) => string) {
  const out: string[] = [];
  out.push(p.planKeys.length ? p.planKeys.map(planName).join(', ') : 'All plans');
  if (p.periods.length === 1) out.push(`${p.periods[0]} only`);
  if (p.audience !== 'everyone')
    out.push(p.audience === 'new' ? 'New customers' : 'Existing customers');
  if (p.startsAt || p.endsAt)
    out.push(
      `${p.startsAt ? showDay(p.startsAt) : 'Now'} – ${p.endsAt ? showDay(p.endsAt) : 'no end'}`,
    );
  out.push(
    p.maxRedemptions ? `${p.redeemedCount} of ${p.maxRedemptions} used` : `${p.redeemedCount} used`,
  );
  if (p.perBusinessLimit > 1) out.push(`${p.perBusinessLimit} per business`);
  return out.join(' · ');
}

const blank = {
  code: '',
  name: '',
  description: '',
  kind: 'percent' as Kind,
  percent: '10',
  amount: '',
  bonusMonths: '3',
  bonusDays: '0',
  planKeys: [] as string[],
  period: 'any' as 'any' | 'monthly' | 'yearly',
  audience: 'everyone' as Promotion['audience'],
  startsOn: '',
  endsOn: '',
  maxRedemptions: '',
  perBusinessLimit: '1',
  partnerId: '',
};

function PromoForm({
  initial,
  plans,
  partners,
  onClose,
  onSaved,
}: {
  initial: Promotion | null;
  plans: Array<{ key: string; name: string }>;
  partners: Partner[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [f, setF] = useState(() =>
    initial
      ? {
          code: initial.code,
          name: initial.name,
          description: initial.description ?? '',
          kind: initial.kind,
          percent: String(initial.percent ?? '10'),
          amount: initial.amountKobo ? (Number(initial.amountKobo) / 100).toString() : '',
          bonusMonths: String(initial.bonusMonths),
          bonusDays: String(initial.bonusDays),
          planKeys: initial.planKeys,
          period: (initial.periods.length === 1
            ? initial.periods[0]
            : 'any') as typeof blank.period,
          audience: initial.audience,
          startsOn: lagosDay(initial.startsAt),
          endsOn: lagosDay(initial.endsAt),
          maxRedemptions: initial.maxRedemptions ? String(initial.maxRedemptions) : '',
          perBusinessLimit: String(initial.perBusinessLimit),
          partnerId: initial.partnerId ?? '',
        }
      : blank,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const togglePlan = (key: string) =>
    setF((x) => ({
      ...x,
      planKeys: x.planKeys.includes(key)
        ? x.planKeys.filter((k) => k !== key)
        : [...x.planKeys, key],
    }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const amountKobo = f.kind === 'amount' ? parseNairaToKobo(f.amount) : null;
      if (f.kind === 'amount' && !amountKobo)
        throw new Error('Enter the amount off in naira, e.g. 5000');
      const body = {
        code: f.code,
        name: f.name.trim(),
        description: f.description.trim() || null,
        kind: f.kind,
        ...(f.kind === 'percent' ? { percent: Number(f.percent) } : {}),
        ...(f.kind === 'amount' ? { amountKobo: amountKobo!.toString() } : {}),
        bonusMonths: f.kind === 'free_time' ? Number(f.bonusMonths || 0) : 0,
        bonusDays: f.kind === 'free_time' ? Number(f.bonusDays || 0) : 0,
        planKeys: f.planKeys,
        periods: f.period === 'any' ? [] : [f.period],
        audience: f.audience,
        startsOn: f.startsOn || null,
        endsOn: f.endsOn || null,
        maxRedemptions: f.maxRedemptions ? Number(f.maxRedemptions) : null,
        perBusinessLimit: Number(f.perBusinessLimit || 1),
        partnerId: f.partnerId || null,
      };
      if (initial) await act('PATCH', `/admin/promotions/${initial.id}`, body);
      else await act('POST', '/admin/promotions', body);
      toast(
        initial ? 'Promotion saved' : 'Promotion created as a draft. Publish it when ready',
        'success',
      );
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={initial ? `Edit ${initial.code}` : 'New promo code'} onClose={onClose}>
      <form onSubmit={save} className="stack-form">
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="form-grid">
          <TextField
            label="Code"
            value={f.code}
            onChange={(e) => setF((x) => ({ ...x, code: e.target.value.toUpperCase() }))}
            hint="What customers type, e.g. RAMADAN27. Letters, numbers, - and _."
            required
          />
          <TextField
            label="Campaign"
            value={f.name}
            onChange={set('name')}
            hint="e.g. Ramadan 2027"
            required
          />
        </div>
        <TextAreaField
          label="Description (optional)"
          value={f.description}
          onChange={set('description')}
          rows={2}
          hint="Shown to the customer when the code is applied."
        />
        <SelectField label="What it gives" value={f.kind} onChange={set('kind')}>
          <option value="percent">A percentage off</option>
          <option value="amount">An amount off</option>
          <option value="free_time">Free time on top of the period paid for</option>
        </SelectField>
        {f.kind === 'percent' && (
          <TextField
            label="Percent off"
            type="number"
            min={1}
            max={100}
            value={f.percent}
            onChange={set('percent')}
          />
        )}
        {f.kind === 'amount' && (
          <TextField
            label="Amount off (₦)"
            value={f.amount}
            onChange={set('amount')}
            inputMode="decimal"
          />
        )}
        {f.kind === 'free_time' && (
          <div className="form-grid">
            <TextField
              label="Free months"
              type="number"
              min={0}
              max={24}
              value={f.bonusMonths}
              onChange={set('bonusMonths')}
            />
            <TextField
              label="Free days"
              type="number"
              min={0}
              max={366}
              value={f.bonusDays}
              onChange={set('bonusDays')}
            />
          </div>
        )}
        <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="small">Plans it works on (none ticked: all paid plans)</legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
            {plans.map((p) => (
              <label
                key={p.key}
                className="small"
                style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}
              >
                <input
                  type="checkbox"
                  checked={f.planKeys.includes(p.key)}
                  onChange={() => togglePlan(p.key)}
                />
                {p.name}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="form-grid">
          <SelectField label="Billing" value={f.period} onChange={set('period')}>
            <option value="any">Monthly or yearly</option>
            <option value="yearly">Yearly only</option>
            <option value="monthly">Monthly only</option>
          </SelectField>
          <SelectField label="Customers" value={f.audience} onChange={set('audience')}>
            <option value="everyone">Everyone</option>
            <option value="new">New customers (never paid before)</option>
            <option value="existing">Existing customers (paid before)</option>
          </SelectField>
          <TextField
            label="First day (optional)"
            type="date"
            value={f.startsOn}
            onChange={set('startsOn')}
          />
          <TextField
            label="Last day (optional)"
            type="date"
            value={f.endsOn}
            min={f.startsOn || undefined}
            onChange={set('endsOn')}
          />
          <TextField
            label="Uses in all (optional)"
            type="number"
            min={1}
            value={f.maxRedemptions}
            onChange={set('maxRedemptions')}
            hint="Leave empty for no limit."
          />
          <TextField
            label="Uses per business"
            type="number"
            min={1}
            max={100}
            value={f.perBusinessLimit}
            onChange={set('perBusinessLimit')}
          />
        </div>
        <SelectField
          label="Partner (optional)"
          value={f.partnerId}
          onChange={set('partnerId')}
          hint="A business that uses a partner's code is credited to that partner, and the partner's commission follows."
        >
          <option value="">No partner</option>
          {partners.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.code})
            </option>
          ))}
        </SelectField>
        <div className="actions">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {initial ? 'Save' : 'Create draft'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Promo codes and campaigns (Admin Console). */
export default function PromotionsPage() {
  const toast = useToast();
  const { state } = useSession();
  const perms = state.status === 'ready' ? state.staff.permissions : undefined;
  const canEdit = perms
    ? perms.includes('plans:manage')
    : state.status === 'ready' && state.staff.role === 'super_admin';
  const [data, setData] = useState<{ promotions: Promotion[]; partners: Partner[] } | null>(null);
  const [plans, setPlans] = useState<Array<{ key: string; name: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Promotion | 'new' | null>(null);
  const [uses, setUses] = useState<{ promo: Promotion; rows: Use[] | null } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await get('/admin/promotions'));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load promotions');
    }
  }, []);
  useEffect(() => {
    void load();
    get<{ plans: Array<{ key: string; name: string }> }>('/admin/companies/facets')
      .then((f) => setPlans(f.plans.filter((p) => !p.key.startsWith('free'))))
      .catch(() => setPlans([]));
  }, [load]);

  const planName = (k: string) => plans.find((p) => p.key === k)?.name ?? k;
  const setStatus = async (p: Promotion, status: Status) => {
    try {
      await act('PATCH', `/admin/promotions/${p.id}`, { status });
      toast(status === 'active' ? `${p.code} is live` : `${p.code} is off`, 'success');
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not change it', 'danger');
    }
  };
  const showUses = async (p: Promotion) => {
    setUses({ promo: p, rows: null });
    try {
      const r = await get<{ redemptions: Use[] }>(`/admin/promotions/${p.id}/redemptions`);
      setUses({ promo: p, rows: r.redemptions });
    } catch {
      setUses({ promo: p, rows: [] });
    }
  };

  const all = data?.promotions ?? [];
  const sum = (k: 'revenue' | 'discountGiven') =>
    all.reduce((a, p) => a + BigInt(p[k]), 0n).toString();

  return (
    <>
      <PageHead
        title="Promotions"
        sub="Promo codes for discounts and free time: seasonal campaigns, partner codes, and how each one performed."
        actions={
          canEdit ? <Button onClick={() => setEditing('new')}>New promo code</Button> : undefined
        }
      />
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="stats">
        <Stat
          label="Live codes"
          icon="tag"
          value={all.filter((p) => p.status === 'active').length}
        />
        <Stat
          label="Times used"
          icon="circle-check"
          chip="blue"
          value={all.reduce((a, p) => a + p.uses, 0)}
        />
        <Stat
          label="Revenue with codes"
          icon="banknote"
          chip="gold"
          value={formatNaira(sum('revenue'))}
        />
        <Stat label="Discount given" icon="percent" value={formatNaira(sum('discountGiven'))} />
      </div>
      <Card>
        {!data ? (
          <Skeleton lines={5} />
        ) : all.length === 0 ? (
          <EmptyState icon="tag" title="No promo codes yet">
            Create one for a campaign such as Ramadan, Eid or New Year, or for a partner.
          </EmptyState>
        ) : (
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Gives</th>
                  <th>Works for</th>
                  <th>Status</th>
                  <th className="num-col">Results</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {all.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <strong className="mono">{p.code}</strong>
                      <span className="cell-sub">
                        {p.name}
                        {p.partnerName ? ` · partner ${p.partnerName}` : ''}
                      </span>
                    </td>
                    <td>{offer(p)}</td>
                    <td className="small">{limits(p, planName)}</td>
                    <td>
                      <Badge tone={STATUS[p.status].tone}>{STATUS[p.status].label}</Badge>
                    </td>
                    <td className="num-col">
                      {formatNaira(p.revenue)}
                      <span className="cell-sub">
                        {p.uses} use{p.uses === 1 ? '' : 's'}, {formatNaira(p.discountGiven)} off
                      </span>
                    </td>
                    <td>
                      <div
                        style={{
                          display: 'flex',
                          gap: 6,
                          flexWrap: 'wrap',
                          justifyContent: 'flex-end',
                        }}
                      >
                        <Button small variant="secondary" onClick={() => void showUses(p)}>
                          Who used it
                        </Button>
                        {canEdit && (
                          <>
                            <Button small variant="secondary" onClick={() => setEditing(p)}>
                              Edit
                            </Button>
                            {p.status === 'active' ? (
                              <Button
                                small
                                variant="danger"
                                onClick={() => void setStatus(p, 'inactive')}
                              >
                                Turn off
                              </Button>
                            ) : (
                              <Button small onClick={() => void setStatus(p, 'active')}>
                                Publish
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {editing && data && (
        <PromoForm
          initial={editing === 'new' ? null : editing}
          plans={plans}
          partners={data.partners}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}

      {uses && (
        <Modal open title={`Who used ${uses.promo.code}`} onClose={() => setUses(null)}>
          {!uses.rows ? (
            <Skeleton lines={4} />
          ) : uses.rows.length === 0 ? (
            <p className="muted">Nobody has used this code yet.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th>Invoice</th>
                    <th className="num-col">Paid</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {uses.rows.map((u, i) => (
                    <tr key={i}>
                      <td>
                        {u.business}
                        <span className="cell-sub">{showDay(u.applied_at ?? u.created_at)}</span>
                      </td>
                      <td className="mono small">{u.invoice}</td>
                      <td className="num-col">
                        {formatNaira(u.paid)}
                        <span className="cell-sub">{formatNaira(u.discount)} off</span>
                      </td>
                      <td>
                        <Badge tone={u.status === 'applied' ? 'success' : 'neutral'}>
                          {u.status === 'applied' ? 'Paid' : 'Waiting for payment'}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Modal>
      )}
    </>
  );
}
