'use client';
import { Button, formatNaira, Modal } from '@barakah/ui';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { methodName } from '@/components/payment-method-select';
import { apiFile } from '@/lib/api';
import { showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Invoice, Receipt } from '@/lib/types';
import { useBlobUrl } from '@/lib/use-blob-url';

/** The paper a receipt is printed on: a till roll (80 or 58 mm wide) or a full page. */
export type PrintSize = '80' | '58' | 'a4';
const SIZES: Array<{ key: PrintSize; label: string; hint: string }> = [
  {
    key: '80',
    label: 'Receipt printer (80 mm)',
    hint: 'The usual till printer in shops and restaurants',
  },
  {
    key: '58',
    label: 'Small receipt printer (58 mm)',
    hint: 'Narrow roll, such as a portable printer',
  },
  { key: 'a4', label: 'Full page (A4)', hint: 'An office printer, or save as PDF' },
];
const LAST = 'barakah.receipt-print-size';

const qty = (milli: string) => {
  const v = BigInt(milli);
  const f = (v % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${v / 1000n}${f ? `.${f}` : ''}`;
};

/**
 * Print for a receipt: the person picks the paper, the page prints just the receipt laid out for it, and the choice
 * is remembered on this device. When the receipt paid one invoice (a quick sale does), its items are printed too.
 */
export function ReceiptPrintButton({ receipt }: { receipt: Receipt }) {
  const { can } = useSession();
  const [choosing, setChoosing] = useState(false);
  const [size, setSize] = useState<PrintSize | null>(null);
  const [last, setLast] = useState<PrintSize>('80');
  useEffect(() => {
    const saved = localStorage.getItem(LAST);
    if (saved === '80' || saved === '58' || saved === 'a4') setLast(saved);
  }, []);
  const profile = useApi<{ hasLogo: boolean }>('/org/profile', undefined, {
    enabled: can('org:settings:read'),
    staleTime: 5 * 60_000,
  });
  const hasLogo = Boolean(profile.data?.hasLogo);
  const logoUrl = useBlobUrl(
    hasLogo ? async () => (await apiFile('/org/logo')).blob : null,
    hasLogo,
  );
  const single = receipt.allocations.length === 1 ? receipt.allocations[0]!.invoiceId : null;
  // fetched ahead, so the items are there by the time the print dialog opens
  const inv = useApi<Invoice>(`/accounting/invoices/${single}`, undefined, { enabled: !!single });
  const ready = !single || !!inv.data || inv.isError;

  useEffect(() => {
    if (!size) return;
    document.body.classList.add('printing-receipt');
    const done = () => {
      document.body.classList.remove('printing-receipt');
      setSize(null);
    };
    window.addEventListener('afterprint', done, { once: true });
    const t = setTimeout(() => window.print(), 50);
    return () => {
      clearTimeout(t);
      window.removeEventListener('afterprint', done);
      document.body.classList.remove('printing-receipt');
    };
  }, [size]);

  const print = (s: PrintSize) => {
    localStorage.setItem(LAST, s);
    setLast(s);
    setChoosing(false);
    setSize(s);
  };

  return (
    <>
      <Button allowReadOnly variant="secondary" disabled={!ready} onClick={() => setChoosing(true)}>
        Print
      </Button>
      <Modal open={choosing} onClose={() => setChoosing(false)} title="Print receipt">
        <div style={{ display: 'grid', gap: 8 }}>
          {SIZES.map((s) => (
            <Button
              key={s.key}
              allowReadOnly
              variant={s.key === last ? 'primary' : 'secondary'}
              onClick={() => print(s.key)}
            >
              <span style={{ display: 'grid', textAlign: 'start' }}>
                <span>{s.label}</span>
                <small style={{ opacity: 0.8, fontWeight: 400 }}>{s.hint}</small>
              </span>
            </Button>
          ))}
          <p className="muted small" style={{ margin: 0 }}>
            In the print window, choose your printer. For a receipt printer, set the margins to
            none.
          </p>
        </div>
      </Modal>
      {/* straight under <body>: the page header it is opened from is not printed at all */}
      {size &&
        createPortal(
          <ReceiptSlip
            receipt={receipt}
            invoice={inv.data ?? null}
            size={size}
            logoUrl={logoUrl}
          />,
          document.body,
        )}
    </>
  );
}

function ReceiptSlip({
  receipt: r,
  invoice,
  size,
  logoUrl,
}: {
  receipt: Receipt;
  invoice: Invoice | null;
  size: PrintSize;
  logoUrl: string | null;
}) {
  const { state } = useSession();
  const brandQ = useApi<{ showBranding: boolean }>('/org/document-branding', undefined, {
    enabled: state.status === 'ready',
  });
  const company = state.status === 'ready' ? (state.me.tenant?.name ?? '') : '';
  return (
    <section
      className={`sale-receipt${size === '58' ? ' sale-receipt-58' : size === 'a4' ? ' sale-receipt-a4' : ''}`}
      aria-label="Receipt to print"
    >
      <header>
        {logoUrl && <img className="sale-receipt-logo" src={logoUrl} alt={company} />}
        <strong className="sale-receipt-company">{company}</strong>
        <div>Receipt {r.number}</div>
        <div>{showDate(r.date)}</div>
        {r.status === 'reversed' && (
          <div>
            <strong>REVERSED</strong>
          </div>
        )}
      </header>
      <dl>
        <dt>Customer</dt>
        <dd>{r.contact.name}</dd>
        {r.salesPerson && (
          <>
            <dt>Sales person</dt>
            <dd>{r.salesPerson.name}</dd>
          </>
        )}
        {r.allocations.length > 0 && (
          <>
            <dt>For invoice</dt>
            <dd>{r.allocations.map((a) => a.invoice).join(', ')}</dd>
          </>
        )}
      </dl>
      {invoice && invoice.lines.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th>Qty</th>
              <th>Price</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {invoice.lines.map((l) => (
              <tr key={l.lineNo}>
                <td>{l.description}</td>
                <td>{qty(l.quantityMilli)}</td>
                <td>{formatNaira(l.unitPrice)}</td>
                <td>{formatNaira(l.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <dl className="sale-receipt-totals">
        {invoice && BigInt(invoice.totals.vat) > 0n && (
          <>
            <dt>VAT</dt>
            <dd>{formatNaira(invoice.totals.vat)}</dd>
          </>
        )}
        <dt>
          <strong>Amount received</strong>
        </dt>
        <dd>
          <strong>{formatNaira(r.amount)}</strong>
        </dd>
        <dt>Paid by</dt>
        <dd>{methodName(r)}</dd>
        {r.reference && (
          <>
            <dt>Reference</dt>
            <dd>{r.reference}</dd>
          </>
        )}
        {r.unallocated !== '0' && r.status !== 'reversed' && (
          <>
            <dt>Kept as credit</dt>
            <dd>{formatNaira(r.unallocated)}</dd>
          </>
        )}
      </dl>
      <footer>
        Thank you for your business.
        {brandQ.data?.showBranding !== false && (
          <span className="sale-receipt-brand">
            <span>Created with</span>
            <img
              className="brand-footer-logo"
              src="/brand/logo.png"
              alt="Barakah Suite"
              width={65}
              height={16}
            />
          </span>
        )}
      </footer>
    </section>
  );
}
