'use client';

import { Icon } from '@barakah/ui';
import { useState } from 'react';
import { API_URL } from '@/lib/config';

function ngn(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

/** Interactive Zakah Nisab & Payable Calculator (embeddable via [[calculator:zakah]]). */
export function ZakahCalculatorWidget() {
  const [cash, setCash] = useState(2_500_000);
  const [inventory, setInventory] = useState(4_000_000);
  const [receivables, setReceivables] = useState(1_200_000);
  const [liabilities, setLiabilities] = useState(900_000);
  const [standard, setStandard] = useState<'silver' | 'gold'>('silver');
  // Editable Nisab in NGN (default approximate Silver 595g / Gold 85g thresholds)
  const [nisabNgn, setNisabNgn] = useState(1_250_000);

  function switchStandard(next: 'silver' | 'gold') {
    setStandard(next);
    setNisabNgn(next === 'silver' ? 1_250_000 : 12_500_000);
  }

  const netWealth = Math.max(0, cash + inventory + receivables - liabilities);
  const aboveNisab = netWealth >= nisabNgn;
  const zakahDue = aboveNisab ? netWealth * 0.025 : 0;

  return (
    <section className="blog-calc" aria-label="Interactive Zakah Calculator">
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">Interactive Tool</span>
          <h3>Zakah Nisab &amp; Payable Calculator</h3>
        </div>
        <div className="blog-calc-toggle" role="group" aria-label="Nisab standard">
          <button
            type="button"
            className={standard === 'silver' ? 'is-active' : ''}
            onClick={() => switchStandard('silver')}
          >
            Silver (595g)
          </button>
          <button
            type="button"
            className={standard === 'gold' ? 'is-active' : ''}
            onClick={() => switchStandard('gold')}
          >
            Gold (85g)
          </button>
        </div>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>Cash &amp; bank balances (₦)</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={cash}
            onChange={(e) => setCash(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>Trade inventory / goods for sale (₦)</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={inventory}
            onChange={(e) => setInventory(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>Money owed to you (receivables, ₦)</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={receivables}
            onChange={(e) => setReceivables(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>Immediate liabilities due (₦)</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={liabilities}
            onChange={(e) => setLiabilities(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>Current Nisab threshold (₦, editable)</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={nisabNgn}
            onChange={(e) => setNisabNgn(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
      </div>

      <div className="blog-calc-results">
        <div>
          <span className="blog-calc-res-label">Net Zakatable Wealth</span>
          <strong>{ngn(netWealth)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">Nisab Status</span>
          <strong className={aboveNisab ? 'is-ok' : 'is-muted'}>
            {aboveNisab ? 'Above Nisab (Zakah due)' : 'Below Nisab'}
          </strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">Estimated Zakah (2.5%)</span>
          <strong>{ngn(zakahDue)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">
        Indicative calculation assuming wealth has been held for one lunar year (Hawl). Confirm
        current local gold/silver prices with your Shariah adviser.
      </p>
    </section>
  );
}

/** Interactive Murabahah Cost-Plus Financing Estimator ([[calculator:murabaha]]). */
export function MurabahaCalculatorWidget() {
  const [assetCost, setAssetCost] = useState(5_000_000);
  const [downPct, setDownPct] = useState(20);
  const [markupPct, setMarkupPct] = useState(14);
  const [months, setMonths] = useState(12);

  const downPayment = assetCost * (downPct / 100);
  const financedPrincipal = Math.max(0, assetCost - downPayment);
  const totalMarkup = financedPrincipal * (markupPct / 100) * (months / 12);
  const totalRepayment = financedPrincipal + totalMarkup;
  const monthlyInstallment = months > 0 ? totalRepayment / months : 0;

  return (
    <section className="blog-calc" aria-label="Interactive Murabahah Financing Calculator">
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">Interactive Tool</span>
          <h3>Murabahah Financing Repayment Estimator</h3>
        </div>
        <span className="blog-calc-pill">Fixed Markup · 0% Compounding Interest</span>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>Asset or inventory cost (₦)</span>
          <input
            type="number"
            min={100000}
            step={100000}
            value={assetCost}
            onChange={(e) => setAssetCost(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>Equity contribution / down payment ({downPct}%)</span>
          <input
            type="range"
            min={0}
            max={50}
            step={5}
            value={downPct}
            onChange={(e) => setDownPct(Number(e.target.value))}
          />
        </label>
        <label>
          <span>Agreed annual markup ({markupPct}%)</span>
          <input
            type="range"
            min={5}
            max={30}
            step={1}
            value={markupPct}
            onChange={(e) => setMarkupPct(Number(e.target.value))}
          />
        </label>
        <label>
          <span>Repayment tenor ({months} months)</span>
          <input
            type="range"
            min={3}
            max={36}
            step={3}
            value={months}
            onChange={(e) => setMonths(Number(e.target.value))}
          />
        </label>
      </div>

      <div className="blog-calc-results">
        <div>
          <span className="blog-calc-res-label">Financed Amount</span>
          <strong>{ngn(financedPrincipal)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">Agreed Fixed Markup</span>
          <strong>{ngn(totalMarkup)}</strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">Fixed Monthly Installment</span>
          <strong>{ngn(monthlyInstallment)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">
        Total agreed Murabahah sale price: <strong>{ngn(totalRepayment + downPayment)}</strong>{' '}
        (down payment {ngn(downPayment)} + {months} fixed monthly payments). For illustration only;
        actual terms are set by your ethical financing partner.
      </p>
    </section>
  );
}

/** Interactive Nigerian MSME Payroll Cost Estimator ([[calculator:payroll]]). */
export function PayrollCalculatorWidget() {
  const [staffCount, setStaffCount] = useState(8);
  const [avgGross, setAvgGross] = useState(180_000);

  const monthlyGross = staffCount * avgGross;
  const employerPension = monthlyGross * 0.1;
  const employeePension = monthlyGross * 0.08;
  const nhf = monthlyGross * 0.025;
  const totalEmployerCost = monthlyGross + employerPension;
  const estTakeHomePerStaff = Math.max(0, avgGross - avgGross * 0.08 - avgGross * 0.025);

  return (
    <section className="blog-calc" aria-label="Interactive MSME Payroll Cost Estimator">
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">Interactive Tool</span>
          <h3>Nigerian MSME Payroll &amp; Pension Estimator</h3>
        </div>
        <span className="blog-calc-pill">PENCOM 10% / 8% + NHF 2.5%</span>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>Number of employees</span>
          <input
            type="number"
            min={1}
            max={500}
            value={staffCount}
            onChange={(e) => setStaffCount(Math.max(1, Number(e.target.value) || 1))}
          />
        </label>
        <label>
          <span>Average monthly gross salary per staff (₦)</span>
          <input
            type="number"
            min={30000}
            step={10000}
            value={avgGross}
            onChange={(e) => setAvgGross(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
      </div>

      <div className="blog-calc-results">
        <div>
          <span className="blog-calc-res-label">Monthly Employer Pension (10%)</span>
          <strong>{ngn(employerPension)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">Est. Pre-PAYE Net / Staff</span>
          <strong>{ngn(estTakeHomePerStaff)}</strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">Total Monthly Payroll Budget</span>
          <strong>{ngn(totalEmployerCost)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">
        Employee deductions before PAYE: Pension (8%) {ngn(employeePension)} · NHF (2.5%) {ngn(nhf)}
        . Barakah Suite automates PAYE, pension schedules, and payslips in one click.
      </p>
    </section>
  );
}

/** Newsletter / digest signup (captures readers to blog_subscribers). */
export function BlogNewsletterCard({
  sourceSlug,
  locale = 'en',
}: {
  sourceSlug?: string;
  locale?: 'en' | 'ha';
}) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`${API_URL}/public/blog/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), locale, sourceSlug }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(json.message || 'Could not subscribe right now.');
      setDone(json.message || 'You are subscribed. Look out for the next guide in your inbox.');
      setEmail('');
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="blog-newsletter" aria-labelledby="newsletter-heading">
      <span className="blog-newsletter-icon" aria-hidden="true">
        <Icon name="mail" />
      </span>
      <div className="blog-newsletter-copy">
        <h2 id="newsletter-heading">Get the guides in your inbox</h2>
        <p>
          One practical email a week on halal finance, bookkeeping and Zakah for Nigerian businesses
          and foundations. Unsubscribe any time.
        </p>
      </div>
      {done ? (
        <div className="blog-notice blog-notice--ok" role="status">
          <Icon name="circle-check" size="sm" />
          {done}
        </div>
      ) : (
        <form onSubmit={(e) => void onSubmit(e)} className="blog-newsletter-form">
          <label className="visually-hidden" htmlFor={`nl-${sourceSlug ?? 'index'}`}>
            Email address
          </label>
          <input
            id={`nl-${sourceSlug ?? 'index'}`}
            type="email"
            required
            autoComplete="email"
            placeholder="you@yourbusiness.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <button type="submit" className="btn btn-accent" disabled={busy}>
            {busy ? 'Subscribing…' : 'Subscribe'}
          </button>
          {err && (
            <div className="blog-notice blog-notice--err" role="alert">
              {err}
            </div>
          )}
        </form>
      )}
    </section>
  );
}

/**
 * The article's one call to action: try it, or ask for a walkthrough. The demo form stays folded until
 * a reader asks for it; what they send lands in the Admin Sales CRM, attributed to this article.
 */
export function BlogCtaCard({
  slug,
  category,
  trialHref,
}: {
  slug: string;
  category: string;
  trialHref: string;
}) {
  const [open, setOpen] = useState(false);
  const [businessName, setBusinessName] = useState('');
  const [contactName, setContactName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [painPoint, setPainPoint] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!businessName.trim() || !contactName.trim()) return;
    if (!contactEmail.trim() && !contactPhone.trim()) {
      setErr('Add an email or a phone number so we can reach you.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`${API_URL}/public/blog/posts/${encodeURIComponent(slug)}/lead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessName: businessName.trim(),
          contactName: contactName.trim(),
          contactEmail: contactEmail.trim() || undefined,
          contactPhone: contactPhone.trim() || undefined,
          businessCategory: category,
          painPoint: painPoint.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(json.message || 'Could not send your request.');
      setDone(json.message || 'Thank you. A specialist will be in touch within one working day.');
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="blog-cta-card" aria-labelledby="cta-card-heading">
      <div className="blog-cta-card-head">
        <span className="blog-kicker">Put this guide into practice</span>
        <h2 id="cta-card-heading">Run this workflow in Barakah Suite</h2>
        <p>
          Accounting, inventory, payroll, halal finance readiness and Zakah &amp; Waqf funds in one
          ethical platform.
        </p>
      </div>
      {done ? (
        <div className="blog-notice blog-notice--ok" role="status">
          <Icon name="circle-check" size="sm" />
          {done}
        </div>
      ) : !open ? (
        <div className="blog-cta-card-actions">
          <TrackedCtaLink slug={slug} href={trialHref} className="btn btn-accent">
            Start 14-day free trial
            <Icon name="arrow-right" size="sm" />
          </TrackedCtaLink>
          <button type="button" className="btn btn-light" onClick={() => setOpen(true)}>
            Request a tailored demo
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void onSubmit(e)} className="blog-lead-form">
          <div className="blog-field-row">
            <label className="blog-field">
              <span>Business or foundation</span>
              <input
                type="text"
                required
                autoComplete="organization"
                value={businessName}
                onChange={(e) => setBusinessName(e.target.value)}
                autoFocus
              />
            </label>
            <label className="blog-field">
              <span>Your name</span>
              <input
                type="text"
                required
                autoComplete="name"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
              />
            </label>
            <label className="blog-field">
              <span>Work email</span>
              <input
                type="email"
                autoComplete="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
              />
            </label>
            <label className="blog-field">
              <span>Phone or WhatsApp</span>
              <input
                type="tel"
                autoComplete="tel"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
              />
            </label>
          </div>
          <label className="blog-field">
            <span>
              What would you like help with? <em>optional</em>
            </span>
            <input type="text" value={painPoint} onChange={(e) => setPainPoint(e.target.value)} />
          </label>
          {err && (
            <div className="blog-notice blog-notice--err" role="alert">
              {err}
            </div>
          )}
          <div className="blog-form-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-accent" disabled={busy}>
              {busy ? 'Sending…' : 'Request demo'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** Tracked CTA button that logs CTA clicks to blog analytics without blocking navigation. */
export function TrackedCtaLink({
  slug,
  href,
  className,
  children,
}: {
  slug: string;
  href: string;
  className?: string;
  children: React.ReactNode;
}) {
  function onClick() {
    const url = `${API_URL}/public/blog/posts/${encodeURIComponent(slug)}/cta-click`;
    if (typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
      navigator.sendBeacon(url);
    } else {
      void fetch(url, { method: 'POST', keepalive: true });
    }
  }

  return (
    <a href={href} className={className} onClick={onClick}>
      {children}
    </a>
  );
}
