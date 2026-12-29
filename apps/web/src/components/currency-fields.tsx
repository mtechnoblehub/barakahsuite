'use client';
import { Card, formatNaira, Money, SelectField, TextField } from '@barakah/ui';
import { createContext, type ReactNode, useContext, useState } from 'react';
import type { ForeignDocument, ForeignPayment } from '@/lib/types';
import { convertMinorToNgnKobo, formatForeignMinor, useWebCurrency } from '@/lib/currency';

const RATE = /^\d{1,10}(\.\d{1,6})?$/;
/** A saved rate as text the API takes: no exponent, at most six decimals. */
const rateText = (r: number | null) => (r ? r.toFixed(6).replace(/\.?0+$/, '') : '');

/** The currency a document or a payment is in, with the rate of its day. Naira unless another is chosen. */
export function useMoneyCurrency(initial?: { currency: string; rate: string } | null) {
  const web = useWebCurrency();
  const [code, setCode] = useState(initial?.currency ?? 'NGN');
  const [rate, setRate] = useState(initial?.rate ?? '');
  const foreign = code !== 'NGN';
  const symbol = web.supported.find((c) => c.code === code)?.symbol ?? (foreign ? `${code} ` : '₦');
  const text = rate.trim();
  const invalid = foreign && !(RATE.test(text) && Number(text) > 0);
  const number = foreign && !invalid ? Number(text) : 1;
  return {
    enabled: web.enabled || foreign,
    code,
    symbol,
    foreign,
    rate: number,
    rateText: rate,
    setRate,
    invalid,
    choose: (next: string) => {
      setCode(next);
      setRate(next === 'NGN' ? '' : rateText(web.rateFor(next)));
    },
    /** what the API is sent; nothing for naira */
    body: foreign ? { currency: code, exchangeRate: text } : {},
    /** an amount in this currency, as text */
    show: (minor: bigint | string) =>
      foreign ? formatForeignMinor(BigInt(minor), symbol) : formatNaira(String(minor)),
    /** what an amount in this currency is in naira, for showing only */
    naira: (minor: bigint | string) =>
      formatNaira(foreign ? convertMinorToNgnKobo(String(minor), number) : String(minor)),
    /** a naira price from the price list, as text to type in this currency */
    fromNaira: (kobo: string) =>
      formatNaira(foreign && !invalid ? String(Math.round(Number(kobo) / number)) : kobo, {
        symbol: false,
      }),
  };
}
export type MoneyCurrency = ReturnType<typeof useMoneyCurrency>;

/** The currency and, when it is not naira, its rate. Shown only to a business that may use other currencies. */
export function CurrencyFields({
  c,
  tried,
  hint = 'Your books stay in naira. Choose another currency if the amounts are in it.',
  onSwitch,
}: {
  c: MoneyCurrency;
  tried: boolean;
  hint?: string;
  onSwitch?: () => void;
}) {
  const web = useWebCurrency();
  if (!c.enabled) return null;
  return (
    <>
      <SelectField
        label="Currency"
        value={c.code}
        onChange={(e) => {
          c.choose(e.target.value);
          onSwitch?.();
        }}
        hint={hint}
      >
        {web.supported.map((x) => (
          <option key={x.code} value={x.code}>
            {x.code} - {x.name}
          </option>
        ))}
      </SelectField>
      {c.foreign && (
        <TextField
          label={`Exchange rate (₦ per 1 ${c.code})`}
          inputMode="decimal"
          value={c.rateText}
          onChange={(e) => c.setRate(e.target.value)}
          required
          error={tried && c.invalid ? 'Enter a rate, for example 1550.25.' : undefined}
          hint="The rate on the date of this record. Change it if yours was different."
        />
      )}
    </>
  );
}

/** Shows amounts in the currency a bank account is kept in. */
const AccountCurrency = createContext('NGN');
export const AccountCurrencyProvider = ({
  currency,
  children,
}: {
  currency: string;
  children: ReactNode;
}) => <AccountCurrency.Provider value={currency}>{children}</AccountCurrency.Provider>;
export function useAccountMoney() {
  const code = useContext(AccountCurrency);
  const web = useWebCurrency();
  const symbol =
    code === 'NGN' ? '₦' : (web.supported.find((c) => c.code === code)?.symbol ?? `${code} `);
  return {
    code,
    symbol,
    show: (minor: string) =>
      code === 'NGN' ? formatNaira(minor) : formatForeignMinor(BigInt(minor), symbol),
  };
}
export function Amount({ kobo }: { kobo: string }) {
  const m = useAccountMoney();
  return m.code === 'NGN' ? <Money kobo={kobo} /> : <span className="money">{m.show(kobo)}</span>;
}

export const validRate = (rate: string) =>
  rate.trim() === '' || (RATE.test(rate.trim()) && Number(rate) > 0);
/** The rate for a record on an account in another currency; hidden for naira. */
export function RateField({
  code,
  value,
  onChange,
  required = false,
}: {
  code: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
}) {
  if (code === 'NGN') return null;
  return (
    <TextField
      label={`Exchange rate (₦ per 1 ${code})`}
      inputMode="decimal"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      required={required}
      error={validRate(value) ? undefined : 'Enter a rate, for example 1550.25.'}
      hint={required ? undefined : 'Leave blank to use the last rate you saved.'}
    />
  );
}

/** A foreign amount beside a naira one, for lists and detail pages. */
export function ForeignAmount({ currency, minor }: { currency: string; minor: string }) {
  const web = useWebCurrency();
  const symbol = web.supported.find((c) => c.code === currency)?.symbol ?? `${currency} `;
  return <span className="money">{formatForeignMinor(BigInt(minor), symbol)}</span>;
}

export function ForeignTotals({ f, issued }: { f: ForeignDocument; issued: boolean }) {
  return (
    <Card title={`In ${f.currency}`} className="totals">
      <dl>
        <div>
          <dt>Total</dt>
          <dd>
            <ForeignAmount currency={f.currency} minor={f.total} />
          </dd>
        </div>
        {issued && (
          <div>
            <dt>Still owed</dt>
            <dd data-testid="foreign-owed">
              <ForeignAmount currency={f.currency} minor={f.outstanding} />
            </dd>
          </div>
        )}
      </dl>
      <p className="muted small">
        Your books hold this in naira at ₦{f.rate} for 1 {f.currency}.
      </p>
    </Card>
  );
}

export function ForeignPaid({ f }: { f: ForeignPayment }) {
  const d = BigInt(f.difference);
  return (
    <span className="muted small">
      <ForeignAmount currency={f.currency} minor={f.amount} /> at ₦{f.rate}
      {d !== 0n && (
        <>
          . The rate {d > 0n ? 'gained' : 'lost'} you {formatNaira((d < 0n ? -d : d).toString())}
        </>
      )}
    </span>
  );
}
