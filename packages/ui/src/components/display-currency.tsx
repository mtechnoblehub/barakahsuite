'use client';
import { createContext, type ReactNode, useContext } from 'react';
import { formatNaira, type Kobo, localizeDigits } from '../money';

export interface DisplayCurrency {
  code: string;
  symbol: string;
  /** How many NGN equal 1 unit of this currency (1 for NGN). */
  rateToNgn: number;
}

export const NGN_CURRENCY: DisplayCurrency = {
  code: 'NGN',
  symbol: '₦',
  rateToNgn: 1,
};

const DisplayCurrencyContext = createContext<DisplayCurrency>(NGN_CURRENCY);

export function DisplayCurrencyProvider({
  value,
  children,
}: {
  value: DisplayCurrency;
  children: ReactNode;
}) {
  return (
    <DisplayCurrencyContext.Provider value={value}>{children}</DisplayCurrencyContext.Provider>
  );
}

export function useDisplayCurrency(): DisplayCurrency {
  return useContext(DisplayCurrencyContext);
}

export function formatDisplayMoney(
  kobo: Kobo | null | undefined,
  currency: DisplayCurrency = NGN_CURRENCY,
  opts: { symbol?: boolean } = {},
): string {
  if (kobo === null || kobo === undefined || kobo === '') return '—';
  if (currency.code === 'NGN' || !Number.isFinite(currency.rateToNgn) || currency.rateToNgn <= 0) {
    return formatNaira(kobo, opts);
  }
  const naira = Number(BigInt(kobo)) / 100;
  const converted = naira / currency.rateToNgn;
  const negative = converted < 0;
  const abs = Math.abs(converted);
  const formatted = new Intl.NumberFormat('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(abs);
  const prefix = opts.symbol === false ? '' : currency.symbol;
  return `${negative ? '-' : ''}${prefix}${localizeDigits(formatted)}`;
}

/** An amount in the display currency the person chose; naira when none is set (public pages). */
export function Money({ kobo, symbol }: { kobo: Kobo | null | undefined; symbol?: boolean }) {
  const currency = useDisplayCurrency();
  if (kobo === null || kobo === undefined || kobo === '') return <span className="muted">—</span>;
  const negative = BigInt(kobo) < 0n;
  const isForeign = currency.code !== 'NGN' && currency.rateToNgn > 0;
  return (
    <span
      className="money"
      style={negative ? { color: 'var(--danger-text)' } : undefined}
      title={
        isForeign
          ? `${formatNaira(kobo)} (1 ${currency.code} = ₦${localizeDigits(currency.rateToNgn.toLocaleString('en-NG', { maximumFractionDigits: 2 }))})`
          : undefined
      }
    >
      {formatDisplayMoney(kobo, currency, { symbol })}
    </span>
  );
}
