'use client';

import { Icon } from '@barakah/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useState } from 'react';
import { API_URL } from '@/lib/config';

/** Naira in the reader's number style (Arabic shows Arabic-Indic digits, as the rest of the site does). */
function useNaira() {
  const locale = useLocale();
  return (amount: number) => `₦${Math.round(amount).toLocaleString(locale)}`;
}

/** Interactive Zakah Nisab & Payable Calculator (embeddable via [[calculator:zakah]]). */
export function ZakahCalculatorWidget() {
  const t = useTranslations('blog.calc');
  const ngn = useNaira();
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
    <section className="blog-calc" aria-label={t('zakah.label')}>
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">{t('kicker')}</span>
          <h3>{t('zakah.title')}</h3>
        </div>
        <div className="blog-calc-toggle" role="group" aria-label={t('zakah.standard')}>
          <button
            type="button"
            className={standard === 'silver' ? 'is-active' : ''}
            onClick={() => switchStandard('silver')}
          >
            {t('zakah.silver')}
          </button>
          <button
            type="button"
            className={standard === 'gold' ? 'is-active' : ''}
            onClick={() => switchStandard('gold')}
          >
            {t('zakah.gold')}
          </button>
        </div>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>{t('zakah.cash')}</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={cash}
            onChange={(e) => setCash(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>{t('zakah.inventory')}</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={inventory}
            onChange={(e) => setInventory(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>{t('zakah.receivables')}</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={receivables}
            onChange={(e) => setReceivables(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>{t('zakah.liabilities')}</span>
          <input
            type="number"
            min={0}
            step={50000}
            value={liabilities}
            onChange={(e) => setLiabilities(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>{t('zakah.nisab')}</span>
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
          <span className="blog-calc-res-label">{t('zakah.net')}</span>
          <strong>{ngn(netWealth)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">{t('zakah.status')}</span>
          <strong className={aboveNisab ? 'is-ok' : 'is-muted'}>
            {aboveNisab ? t('zakah.above') : t('zakah.below')}
          </strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">{t('zakah.estimate')}</span>
          <strong>{ngn(zakahDue)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">{t('zakah.note')}</p>
    </section>
  );
}

/** Interactive Murabahah Cost-Plus Financing Estimator ([[calculator:murabaha]]). */
export function MurabahaCalculatorWidget() {
  const t = useTranslations('blog.calc');
  const ngn = useNaira();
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
    <section className="blog-calc" aria-label={t('murabaha.label')}>
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">{t('kicker')}</span>
          <h3>{t('murabaha.title')}</h3>
        </div>
        <span className="blog-calc-pill">{t('murabaha.pill')}</span>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>{t('murabaha.cost')}</span>
          <input
            type="number"
            min={100000}
            step={100000}
            value={assetCost}
            onChange={(e) => setAssetCost(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
        <label>
          <span>{t('murabaha.down', { pct: downPct })}</span>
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
          <span>{t('murabaha.markup', { pct: markupPct })}</span>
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
          <span>{t('murabaha.tenor', { count: months })}</span>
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
          <span className="blog-calc-res-label">{t('murabaha.financed')}</span>
          <strong>{ngn(financedPrincipal)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">{t('murabaha.markupTotal')}</span>
          <strong>{ngn(totalMarkup)}</strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">{t('murabaha.installment')}</span>
          <strong>{ngn(monthlyInstallment)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">
        {t.rich('murabaha.note', {
          price: ngn(totalRepayment + downPayment),
          amount: ngn(downPayment),
          count: months,
          b: (c) => <strong>{c}</strong>,
        })}
      </p>
    </section>
  );
}

/** Interactive Nigerian MSME Payroll Cost Estimator ([[calculator:payroll]]). */
export function PayrollCalculatorWidget() {
  const t = useTranslations('blog.calc');
  const ngn = useNaira();
  const [staffCount, setStaffCount] = useState(8);
  const [avgGross, setAvgGross] = useState(180_000);

  const monthlyGross = staffCount * avgGross;
  const employerPension = monthlyGross * 0.1;
  const employeePension = monthlyGross * 0.08;
  const nhf = monthlyGross * 0.025;
  const totalEmployerCost = monthlyGross + employerPension;
  const estTakeHomePerStaff = Math.max(0, avgGross - avgGross * 0.08 - avgGross * 0.025);

  return (
    <section className="blog-calc" aria-label={t('payroll.label')}>
      <div className="blog-calc-head">
        <div>
          <span className="blog-calc-kicker">{t('kicker')}</span>
          <h3>{t('payroll.title')}</h3>
        </div>
        <span className="blog-calc-pill">PENCOM 10% / 8% + NHF 2.5%</span>
      </div>

      <div className="blog-calc-grid">
        <label>
          <span>{t('payroll.staff')}</span>
          <input
            type="number"
            min={1}
            max={500}
            value={staffCount}
            onChange={(e) => setStaffCount(Math.max(1, Number(e.target.value) || 1))}
          />
        </label>
        <label>
          <span>{t('payroll.gross')}</span>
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
          <span className="blog-calc-res-label">{t('payroll.employerPension')}</span>
          <strong>{ngn(employerPension)}</strong>
        </div>
        <div>
          <span className="blog-calc-res-label">{t('payroll.net')}</span>
          <strong>{ngn(estTakeHomePerStaff)}</strong>
        </div>
        <div className="blog-calc-highlight">
          <span className="blog-calc-res-label">{t('payroll.budget')}</span>
          <strong>{ngn(totalEmployerCost)}</strong>
        </div>
      </div>
      <p className="blog-calc-note">
        {t('payroll.note', { pension: ngn(employeePension), nhf: ngn(nhf) })}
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
  const t = useTranslations('blog.newsletter');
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
      // answered in the reader's language rather than with the server's English wording
      if (!res.ok) throw new Error(t('failed'));
      setDone(t('done'));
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
        <h2 id="newsletter-heading">{t('title')}</h2>
        <p>{t('text')}</p>
      </div>
      {done ? (
        <div className="blog-notice blog-notice--ok" role="status">
          <Icon name="circle-check" size="sm" />
          {done}
        </div>
      ) : (
        <form onSubmit={(e) => void onSubmit(e)} className="blog-newsletter-form">
          <label className="visually-hidden" htmlFor={`nl-${sourceSlug ?? 'index'}`}>
            {t('emailLabel')}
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
            {busy ? t('subscribing') : t('subscribe')}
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
  const t = useTranslations('blog.cta');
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
      setErr(t('needContact'));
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
      if (!res.ok) throw new Error(t('failed'));
      setDone(t('done'));
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="blog-cta-card" aria-labelledby="cta-card-heading">
      <div className="blog-cta-card-head">
        <span className="blog-kicker">{t('kicker')}</span>
        <h2 id="cta-card-heading">{t('title')}</h2>
        <p>{t('text')}</p>
      </div>
      {done ? (
        <div className="blog-notice blog-notice--ok" role="status">
          <Icon name="circle-check" size="sm" />
          {done}
        </div>
      ) : !open ? (
        <div className="blog-cta-card-actions">
          <TrackedCtaLink slug={slug} href={trialHref} className="btn btn-accent">
            {t('trialShort')}
            <Icon name="arrow-right" size="sm" />
          </TrackedCtaLink>
          <button type="button" className="btn btn-light" onClick={() => setOpen(true)}>
            {t('requestDemo')}
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void onSubmit(e)} className="blog-lead-form">
          <div className="blog-field-row">
            <label className="blog-field">
              <span>{t('business')}</span>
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
              <span>{t('yourName')}</span>
              <input
                type="text"
                required
                autoComplete="name"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
              />
            </label>
            <label className="blog-field">
              <span>{t('workEmail')}</span>
              <input
                type="email"
                autoComplete="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
              />
            </label>
            <label className="blog-field">
              <span>{t('phone')}</span>
              <input
                type="tel"
                autoComplete="tel"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
              />
            </label>
          </div>
          <label className="blog-field">
            <span>{t.rich('help', { em: (c) => <em>{c}</em> })}</span>
            <input type="text" value={painPoint} onChange={(e) => setPainPoint(e.target.value)} />
          </label>
          {err && (
            <div className="blog-notice blog-notice--err" role="alert">
              {err}
            </div>
          )}
          <div className="blog-form-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn-accent" disabled={busy}>
              {busy ? t('sending') : t('send')}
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
