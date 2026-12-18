'use client';
import { DisplayCurrencyProvider, NGN_CURRENCY, type DisplayCurrency } from '@barakah/ui';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { useApi } from './queries';
import { useSession } from './session';

const STORAGE_KEY = 'barakah.displayCurrency';

export interface SupportedCurrency {
  code: string;
  name: string;
  symbol: string;
  isBase: boolean;
}

export interface CurrenciesPayload {
  enabled: boolean;
  baseCurrency: string;
  supported: SupportedCurrency[];
  latestByCode: Record<string, number>;
  liveRates: Record<string, number> | null;
  liveUpdatedAt: string | null;
  liveSource: string | null;
}

interface WebCurrencyContextValue {
  enabled: boolean;
  supported: SupportedCurrency[];
  active: DisplayCurrency;
  setCode: (code: string) => void;
  rateFor: (code: string) => number | null;
  liveUpdatedAt: string | null;
}

const WebCurrencyContext = createContext<WebCurrencyContextValue>({
  enabled: false,
  supported: [{ code: 'NGN', name: 'Nigerian Naira', symbol: '₦', isBase: true }],
  active: NGN_CURRENCY,
  setCode: () => {},
  rateFor: (c) => (c === 'NGN' ? 1 : null),
  liveUpdatedAt: null,
});

export function WebCurrencyProvider({ children }: { children: ReactNode }) {
  const { state } = useSession();
  const ready = state.status === 'ready';
  const q = useApi<CurrenciesPayload>('/accounting/currencies', undefined, {
    enabled: ready,
    staleTime: 5 * 60_000,
  });

  const [code, setCodeState] = useState<string>('NGN');

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) setCodeState(saved);
    } catch {
      // storage blocked
    }
  }, []);

  const enabled = Boolean(q.data?.enabled);
  const supported = q.data?.supported ?? [
    { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', isBase: true },
  ];

  const rateFor = useMemo(() => {
    const latest = q.data?.latestByCode ?? {};
    const live = q.data?.liveRates ?? {};
    return (c: string): number | null => {
      if (c === 'NGN') return 1;
      const r = latest[c] ?? live[c];
      return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : null;
    };
  }, [q.data?.latestByCode, q.data?.liveRates]);

  const setCode = (next: string) => {
    setCodeState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // storage blocked
    }
  };

  const active: DisplayCurrency = useMemo(() => {
    if (!enabled || code === 'NGN') return NGN_CURRENCY;
    const info = supported.find((s) => s.code === code);
    const rate = rateFor(code);
    if (!info || !rate) return NGN_CURRENCY;
    return { code: info.code, symbol: info.symbol, rateToNgn: rate };
  }, [enabled, code, supported, rateFor]);

  const ctx = useMemo<WebCurrencyContextValue>(
    () => ({
      enabled,
      supported,
      active,
      setCode,
      rateFor,
      liveUpdatedAt: q.data?.liveUpdatedAt ?? null,
    }),
    [enabled, supported, active, rateFor, q.data?.liveUpdatedAt],
  );

  return (
    <WebCurrencyContext.Provider value={ctx}>
      <DisplayCurrencyProvider value={active}>{children}</DisplayCurrencyProvider>
    </WebCurrencyContext.Provider>
  );
}

export function useWebCurrency() {
  return useContext(WebCurrencyContext);
}

/** Format a minor-unit BigInt (e.g. cents) with a currency symbol. */
export function formatForeignMinor(minor: bigint, symbol: string): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${symbol}${grouped}.${frac}`;
}

/** Convert a foreign minor-unit string (e.g. USD cents) into NGN kobo using the active rate. */
export function convertMinorToNgnKobo(minorStr: string, rateToNgn: number): string {
  const n = Number(minorStr);
  if (!Number.isFinite(n) || !Number.isFinite(rateToNgn) || rateToNgn <= 0) return minorStr;
  return String(Math.round(n * rateToNgn));
}

/** Append an immutable FX reference line to invoice/bill notes when entered in a foreign currency. */
export function withFxNote(
  notes: string,
  code: string,
  symbol: string,
  foreignTotalMinor: bigint,
  rateToNgn: number,
): string {
  const fxTag = `[FX: ${code} ${formatForeignMinor(foreignTotalMinor, symbol)} @ ₦${rateToNgn.toLocaleString('en-NG', { maximumFractionDigits: 4 })}/${code}]`;
  const trimmed = notes.trim();
  const combined = trimmed ? `${trimmed}\n${fxTag}` : fxTag;
  return combined.slice(0, 1000);
}

/** Compact top-bar currency switcher shown for multi-currency plans. */
export function CurrencySwitcher() {
  const { enabled, supported, active, setCode, rateFor } = useWebCurrency();
  if (!enabled) return null;

  const selectable = supported.filter((c) => c.isBase || rateFor(c.code) !== null);
  if (selectable.length <= 1) return null;

  return (
    <select
      aria-label="Display currency"
      title={
        active.code === 'NGN'
          ? 'Switch display currency (live FX rates)'
          : `Displaying in ${active.code} (1 ${active.code} = ₦${active.rateToNgn.toLocaleString('en-NG', { maximumFractionDigits: 2 })})`
      }
      value={active.code}
      onChange={(e) => setCode(e.target.value)}
      style={{
        height: 32,
        padding: '0 8px',
        fontSize: '0.8125rem',
        fontWeight: 600,
        borderRadius: 8,
        border:
          active.code !== 'NGN'
            ? '1px solid var(--brand, #0D5C3A)'
            : '1px solid var(--border, #e5e7eb)',
        background: active.code !== 'NGN' ? 'rgba(13, 92, 58, 0.08)' : 'var(--surface, #fff)',
        color: active.code !== 'NGN' ? 'var(--brand, #0D5C3A)' : 'var(--ink, #111827)',
        cursor: 'pointer',
      }}
    >
      {selectable.map((c) => (
        <option key={c.code} value={c.code}>
          {c.symbol} {c.code}
        </option>
      ))}
    </select>
  );
}
