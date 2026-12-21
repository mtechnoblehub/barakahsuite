'use client';
import {
  Alert,
  Badge,
  Button,
  buttonClass,
  Card,
  formatNaira,
  Icon,
  PageHead,
  Skeleton,
  TextField,
} from '@barakah/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import { BackLink } from '@/components/back-link';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { planPoints } from '@/lib/plans';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { CheckoutResult, Plan } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

interface PromoQuote {
  code: string;
  name: string;
  description: string | null;
  listPrice: string;
  discount: string;
  total: string;
  bonusMonths: number;
  bonusDays: number;
}

function freeTimeWords(months: number, days: number): string {
  const parts = [];
  if (months) parts.push(`${months} month${months === 1 ? '' : 's'}`);
  if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  return parts.join(' and ');
}

function Checkout() {
  const { state, can } = useSession();
  const router = useRouter();
  const q = useSearchParams();
  const planKey = q.get('plan') ?? '';
  const initialPeriod = q.get('period') === 'yearly' ? 'yearly' : 'monthly';
  const [period, setPeriod] = useState<'monthly' | 'yearly'>(initialPeriod);
  const plans = useApi<{ plans: Plan[] }>('/billing/plans');
  const key = useRef(newIdempotencyKey()); // pressing twice raises one invoice
  const [result, setResult] = useState<CheckoutResult | null>(null);
  const s = useSubmit();
  const [codeText, setCodeText] = useState('');
  const [promo, setPromo] = useState<PromoQuote | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  if (!can('billing:subscription:create'))
    return (
      <Alert tone="warning">You do not have permission to change the plan. Ask the owner.</Alert>
    );
  if (plans.isPending) return <Skeleton lines={6} />;
  const plan = plans.data?.plans.find((p) => p.key === planKey);
  if (!plan)
    return (
      <Alert tone="danger">
        That plan was not found.{' '}
        <Link className="link" href="/billing">
          Choose a plan
        </Link>
      </Alert>
    );

  const price = period === 'yearly' ? plan.yearlyPrice : plan.monthlyPrice;
  const annualisedMonthly = BigInt(plan.monthlyPrice) * 12n;
  const yearlySavings =
    annualisedMonthly > BigInt(plan.yearlyPrice)
      ? annualisedMonthly - BigInt(plan.yearlyPrice)
      : 0n;
  const savingsPct =
    annualisedMonthly > 0n ? Number((yearlySavings * 100n) / annualisedMonthly) : 0;

  const companyName = state.status === 'ready' ? state.access?.company.name : undefined;
  const receiptEmail = state.status === 'ready' ? state.me.email : undefined;
  const currentSub = state.status === 'ready' ? state.access?.subscription : null;
  const highlights = planPoints(plan);

  const switchPeriod = (next: 'monthly' | 'yearly') => {
    if (next === period || result) return;
    setPeriod(next);
    key.current = newIdempotencyKey();
    setPromo(null); // the discount depends on the period: check the code again
  };

  const checkCode = async () => {
    const code = codeText.trim();
    if (!code) return;
    setChecking(true);
    setPromoError(null);
    try {
      const q = await api<PromoQuote>('/billing/promo/check', {
        method: 'POST',
        body: { code, planKey, period },
      });
      setPromo(q);
      key.current = newIdempotencyKey(); // a new price is a new invoice
    } catch (e) {
      setPromo(null);
      setPromoError(
        e instanceof ApiError ? (e.field('promoCode') ?? e.message) : 'Could not check the code.',
      );
    } finally {
      setChecking(false);
    }
  };
  const removeCode = () => {
    setPromo(null);
    setCodeText('');
    setPromoError(null);
    key.current = newIdempotencyKey();
  };
  const bonus = promo ? freeTimeWords(promo.bonusMonths, promo.bonusDays) : '';

  const start = () =>
    void s.run(async () => {
      const r = await api<CheckoutResult>('/billing/checkout', {
        method: 'POST',
        body: { planKey, period, ...(promo ? { promoCode: promo.code } : {}) },
        idempotencyKey: key.current,
      });
      if ('invoice' in r)
        sessionStorage.setItem(
          'barakah.checkout',
          JSON.stringify({ invoiceId: r.invoice.id, number: r.invoice.number }),
        );
      setResult(r);
    });

  return (
    <>
      <BackLink fallback={{ href: '/billing', label: 'Back to plan and billing' }} />
      <PageHead
        title={`Subscribe to ${plan.name}`}
        sub="Review your plan details below, then complete payment securely on Paystack."
      />
      <div className="cols-3-1" style={{ alignItems: 'start' }}>
        <Card>
          {/* Plan header band */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              padding: '1rem 1.125rem',
              borderRadius: 12,
              background:
                'linear-gradient(135deg, rgba(13, 92, 58, 0.08) 0%, rgba(212, 163, 43, 0.08) 100%)',
              border: '1px solid rgba(13, 92, 58, 0.16)',
              marginBottom: '1.25rem',
            }}
          >
            <div>
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}
              >
                <h2 style={{ margin: 0, fontSize: '1.125rem' }}>{plan.name}</h2>
                <Badge tone="info">{period === 'yearly' ? 'Yearly' : 'Monthly'}</Badge>
                {period === 'yearly' && savingsPct > 0 && (
                  <Badge tone="success">Save {savingsPct}%</Badge>
                )}
              </div>
              {currentSub && (
                <p className="muted small" style={{ margin: '0.25rem 0 0' }}>
                  Current status:{' '}
                  <strong>
                    {currentSub.status === 'trialing'
                      ? 'Free trial'
                      : currentSub.status === 'active'
                        ? 'Active subscription'
                        : (currentSub.status ?? 'None')}
                  </strong>
                  {' → '}
                  <strong>{plan.name}</strong>
                </p>
              )}
            </div>
            <div style={{ textAlign: 'end' }}>
              <div className="money" style={{ fontSize: '1.375rem', fontWeight: 700 }}>
                {formatNaira(price)}
              </div>
              <span className="muted small">per {period === 'yearly' ? 'year' : 'month'}</span>
            </div>
          </div>

          {/* Billing cycle switcher (before invoice is created) */}
          {!result && BigInt(plan.monthlyPrice) > 0n && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem',
                marginBottom: '1.25rem',
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>Billing cycle</div>
                <div className="muted small">
                  {period === 'yearly' && yearlySavings > 0n
                    ? `You save ${formatNaira(yearlySavings.toString())} compared to paying monthly.`
                    : yearlySavings > 0n
                      ? `Switch to yearly to save ${formatNaira(yearlySavings.toString())}/year.`
                      : 'Choose how often you want to be billed.'}
                </div>
              </div>
              <div className="segmented" role="group" aria-label="Billing period">
                <button
                  type="button"
                  aria-pressed={period === 'monthly'}
                  onClick={() => switchPeriod('monthly')}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  aria-pressed={period === 'yearly'}
                  onClick={() => switchPeriod('yearly')}
                >
                  Yearly{savingsPct > 0 ? ` (-${savingsPct}%)` : ''}
                </button>
              </div>
            </div>
          )}

          {/* Account & Billing details */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
              gap: '0.75rem 1.25rem',
              padding: '0.875rem 1rem',
              borderRadius: 10,
              background: 'var(--bg-subtle, rgba(15, 23, 42, 0.03))',
              border: '1px solid var(--border, #e5e7eb)',
              marginBottom: '1.25rem',
            }}
          >
            {companyName && (
              <div>
                <div className="muted small">Business</div>
                <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>{companyName}</div>
              </div>
            )}
            {receiptEmail && (
              <div>
                <div className="muted small">Receipt email</div>
                <div style={{ fontWeight: 600, fontSize: '0.875rem', wordBreak: 'break-all' }}>
                  {receiptEmail}
                </div>
              </div>
            )}
            <div>
              <div className="muted small">Seats included</div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>
                {plan.userLimit === null
                  ? 'Unlimited users'
                  : `Up to ${plan.userLimit} user${plan.userLimit === 1 ? '' : 's'}`}
              </div>
            </div>
            <div>
              <div className="muted small">Renewal</div>
              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>
                {period === 'yearly' ? 'Every 12 months' : 'Every 30 days'}
              </div>
            </div>
          </div>

          {/* Included modules & features */}
          <div style={{ marginBottom: '1.25rem' }}>
            <div style={{ fontWeight: 600, fontSize: '0.875rem', marginBottom: '0.5rem' }}>
              What&apos;s included in {plan.name}
            </div>
            <ul
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: '0.45rem 1rem',
              }}
            >
              {highlights.map((pt) => (
                <li
                  key={pt}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '0.45rem',
                    fontSize: '0.85rem',
                    color: 'var(--ink-2, #374151)',
                  }}
                >
                  <span style={{ color: 'var(--brand, #0D5C3A)', marginTop: 2, flexShrink: 0 }}>
                    <Icon name="check" size="sm" />
                  </span>
                  <span>{pt}</span>
                </li>
              ))}
            </ul>
          </div>

          {/* Order summary breakdown */}
          <div
            style={{
              borderTop: '1px solid var(--border, #e5e7eb)',
              paddingTop: '1rem',
              marginBottom: '1.25rem',
            }}
          >
            <h3 style={{ margin: '0 0 0.75rem', fontSize: '0.9375rem' }}>Order summary</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <div
                style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem' }}
              >
                <span>
                  {plan.name} · {period}
                </span>
                <span className="money">{formatNaira(price)}</span>
              </div>
              {promo && BigInt(promo.discount) > 0n && (
                <div
                  style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem' }}
                >
                  <span>Promo {promo.code}</span>
                  <span className="money">−{formatNaira(promo.discount)}</span>
                </div>
              )}
              {promo && bonus && (
                <div
                  style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.875rem' }}
                >
                  <span>Promo {promo.code}: free time</span>
                  <span>+{bonus}</span>
                </div>
              )}
              {!result && (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '0.8125rem',
                    color: 'var(--muted, #6b7280)',
                  }}
                >
                  <span>Mid-period proration (if upgrading)</span>
                  <span>Calculated on next step</span>
                </div>
              )}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  borderTop: '1px dashed var(--border, #e5e7eb)',
                  paddingTop: '0.625rem',
                  marginTop: '0.25rem',
                  fontWeight: 700,
                  fontSize: '1rem',
                }}
              >
                <span>{result && 'invoice' in result ? 'Total due today' : 'Estimated total'}</span>
                <span className="money" style={{ fontSize: '1.125rem' }}>
                  {result && 'invoice' in result
                    ? formatNaira(result.invoice.total)
                    : formatNaira(promo ? promo.total : price)}
                </span>
              </div>
            </div>
          </div>

          {!result && BigInt(price) > 0n && (
            <div style={{ marginBottom: '1rem' }}>
              {promo ? (
                <Alert tone="success">
                  <strong>{promo.name}</strong> applied
                  {BigInt(promo.discount) > 0n && <> : you save {formatNaira(promo.discount)}</>}
                  {bonus && (
                    <>
                      {BigInt(promo.discount) > 0n ? ' and get' : ': you get'} {bonus} free, added
                      to your plan
                    </>
                  )}
                  .{' '}
                  <button type="button" className="link" onClick={removeCode}>
                    Remove
                  </button>
                </Alert>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void checkCode();
                  }}
                  style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}
                >
                  <TextField
                    grow
                    label="Promo code"
                    placeholder="For example RAMADAN25"
                    value={codeText}
                    autoCapitalize="characters"
                    onChange={(e) => {
                      setCodeText(e.target.value.toUpperCase());
                      setPromoError(null);
                    }}
                    error={promoError ?? undefined}
                  />
                  <Button
                    type="submit"
                    variant="secondary"
                    loading={checking}
                    disabled={!codeText.trim()}
                  >
                    Apply
                  </Button>
                </form>
              )}
            </div>
          )}

          {/* Step actions */}
          {!result && (
            <>
              <p className="muted small" style={{ marginTop: 0 }}>
                If you are upgrading mid-period, only the difference is charged. The exact amount is
                shown before you pay.
              </p>
              <div className="actions" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <Button loading={s.pending} onClick={start}>
                  Continue
                </Button>
                <Link className={buttonClass('ghost')} href="/billing">
                  Back
                </Link>
              </div>
            </>
          )}
          {result && 'invoice' in result && (
            <>
              <Alert tone="info">
                Invoice <strong>{result.invoice.number}</strong> is ready. Total due today:{' '}
                <strong data-testid="invoice-total">{formatNaira(result.invoice.total)}</strong>.
              </Alert>
              <div className="actions" style={{ display: 'flex', gap: 12, marginTop: '0.875rem' }}>
                {result.authorizationUrl ? (
                  <a className={buttonClass('primary')} href={result.authorizationUrl}>
                    Pay {formatNaira(result.invoice.total)} with Paystack
                  </a>
                ) : (
                  <Alert tone="warning">
                    The payment page is not available yet. Try again in a moment.
                  </Alert>
                )}
                <Link className={buttonClass('ghost')} href="/billing">
                  Back
                </Link>
              </div>
              <p className="muted small" style={{ marginBlockStart: 12, marginBottom: 0 }}>
                Card, bank transfer and USSD supported. We never see your card details.
              </p>
            </>
          )}
          {result && 'scheduled' in result && (
            <>
              <Alert tone="success">
                Done. Your plan changes to <strong>{result.planName}</strong> on{' '}
                {showDate(result.effectiveAt)}. Nothing is charged now.
              </Alert>
              <div style={{ marginTop: '0.875rem' }}>
                <Link className={buttonClass('primary')} href="/billing">
                  Back to plan and billing
                </Link>
              </div>
            </>
          )}
          {result && 'applied' in result && (
            <>
              <Alert tone="success">
                Done. You are now on <strong>{result.planName}</strong>. Nothing is charged.
              </Alert>
              <div style={{ marginTop: '0.875rem' }}>
                <Button allowReadOnly onClick={() => router.push('/billing')}>
                  Back to plan and billing
                </Button>
              </div>
            </>
          )}
        </Card>

        {/* Right column: Trust & Help */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <Card>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                marginBottom: '0.625rem',
              }}
            >
              <span style={{ color: 'var(--brand, #0D5C3A)', display: 'inline-flex' }}>
                <Icon name="shield-check" size="sm" />
              </span>
              <h3 style={{ margin: 0, fontSize: '0.95rem' }}>Secure checkout</h3>
            </div>
            <p className="muted small" style={{ marginTop: 0 }}>
              Payments are processed on Paystack&apos;s encrypted checkout page. Barakah Suite never
              sees or stores your card details.
            </p>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: '0.375rem',
                marginBottom: '0.875rem',
              }}
            >
              <Badge tone="neutral">Card</Badge>
              <Badge tone="neutral">Bank Transfer</Badge>
              <Badge tone="neutral">USSD</Badge>
            </div>
            <ul
              className="muted small"
              style={{
                listStyle: 'none',
                padding: 0,
                margin: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: '0.4rem',
              }}
            >
              <li style={{ display: 'flex', gap: '0.4rem', alignItems: 'flex-start' }}>
                <Icon name="check" size="sm" />
                <span>Plan activates immediately on payment confirmation</span>
              </li>
              <li style={{ display: 'flex', gap: '0.4rem', alignItems: 'flex-start' }}>
                <Icon name="check" size="sm" />
                <span>All existing records, users and settings stay intact</span>
              </li>
              <li style={{ display: 'flex', gap: '0.4rem', alignItems: 'flex-start' }}>
                <Icon name="check" size="sm" />
                <span>Upgrade or switch billing cycle anytime</span>
              </li>
            </ul>
          </Card>

          <Card>
            <h3 style={{ marginTop: 0, fontSize: '0.95rem' }}>Need help?</h3>
            <p className="muted small" style={{ marginTop: 0 }}>
              If your bank debited you but the plan is not active after 15 minutes, we check with
              Paystack automatically. Nothing is lost.
            </p>
            <Link className="link small" href="/support">
              Contact support →
            </Link>
          </Card>
        </div>
      </div>
    </>
  );
}

export default function CheckoutPage() {
  return (
    <Suspense>
      <Checkout />
    </Suspense>
  );
}
