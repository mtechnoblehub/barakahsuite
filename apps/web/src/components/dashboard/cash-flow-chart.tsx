'use client';
import { formatNaira, localizeDigits } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatDay, monthName } from '@/lib/display-locale';

export interface CashFlowPoint {
  date: string;
  moneyIn: string;
  moneyOut: string;
  balance: string;
}

const HEIGHT = 220;
const PAD = { top: 12, right: 8, bottom: 26, left: 52 };

/** ₦1.2M, ₦450K, ₦900: short enough for an axis. Kobo in, naira out. */
export function compactNaira(kobo: bigint): string {
  const n = Number(kobo / 100n);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}₦${localizeDigits(trim(abs / 1e9))}B`;
  if (abs >= 1e6) return `${sign}₦${localizeDigits(trim(abs / 1e6))}M`;
  if (abs >= 1e3) return `${sign}₦${localizeDigits(trim(abs / 1e3))}K`;
  return `${sign}₦${localizeDigits(String(abs))}`;
}
const trim = (v: number) =>
  v >= 100 ? Math.round(v).toString() : v.toFixed(1).replace(/\.0$/, '');

/** Round axis steps: 1, 2 or 5 times a power of ten, four or five of them. */
function niceMax(max: number): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 1 };
  const rough = max / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  return { top: Math.ceil(max / step) * step, step };
}

/** A column with a 4px rounded top and a square foot on the baseline. */
function column(x: number, w: number, yTop: number, yBase: number): string {
  const h = yBase - yTop;
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x},${yBase}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yBase}Z`;
}

export function CashFlowChart({
  points,
  granularity,
}: {
  points: CashFlowPoint[];
  granularity: 'day' | 'week' | 'month';
}) {
  const t = useTranslations('dashboard.cashFlow');
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const titleId = useId();

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) =>
      setWidth(Math.max(280, Math.floor(e!.contentRect.width))),
    );
    ro.observe(el);
    return () => ro.disconnect();
    // the plot comes and goes with the table view and the empty state: observe it again each time
  }, [asTable, points.length]);

  const data = useMemo(
    () =>
      points.map((p) => ({
        ...p,
        in: BigInt(p.moneyIn),
        out: BigInt(p.moneyOut),
        bal: BigInt(p.balance),
      })),
    [points],
  );
  const totalIn = data.reduce((s, p) => s + p.in, 0n);
  const totalOut = data.reduce((s, p) => s + p.out, 0n);
  const moved = totalIn > 0n || totalOut > 0n;

  // axis labels stay short: "7 Dec", or "Dec" for months; the tooltip and table carry the full date
  const label = (date: string) =>
    granularity === 'month'
      ? monthName(Number(date.slice(5, 7)))
      : `${Number(date.slice(8, 10))} ${monthName(Number(date.slice(5, 7)))}`;
  const longLabel = (i: number) => {
    const p = data[i]!;
    if (granularity === 'day') return formatDay(p.date, 'long');
    const end = data[i + 1] ? addDaysIso(data[i + 1]!.date, -1) : null;
    if (granularity === 'month')
      return `${monthName(Number(p.date.slice(5, 7)), 'long')} ${p.date.slice(0, 4)}`;
    return end ? t('weekOf', { from: formatDay(p.date), to: formatDay(end) }) : formatDay(p.date);
  };

  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const maxKobo = data.reduce((m, p) => (p.in > m ? p.in : p.out > m ? p.out : m), 0n);
  const { top, step } = niceMax(Number(maxKobo / 100n));
  const y = (kobo: bigint) => PAD.top + plotH - (Number(kobo / 100n) / top) * plotH;
  const n = Math.max(1, data.length);
  const band = plotW / n;
  // two columns and a 2px gap per band, never wider than 24px, leaving the rest as air
  const barW = Math.max(2, Math.min(24, Math.floor((band * 0.72 - 2) / 2)));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  // as many date labels as fit without touching: about one per 64px, never more than 7
  const every = Math.max(1, Math.ceil(n / Math.min(7, Math.max(2, Math.floor(plotW / 64)))));

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (!data.length) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      setActive((a) => {
        const cur = a ?? (e.key === 'ArrowRight' ? -1 : n);
        return Math.min(n - 1, Math.max(0, cur + (e.key === 'ArrowRight' ? 1 : -1)));
      });
    } else if (e.key === 'Escape') setActive(null);
  }

  const a = active !== null ? data[active] : null;
  // the tooltip sits beside the hovered column, never over it: right of it where there is room
  const TIP_W = 224;
  const bandLeft = active !== null ? PAD.left + band * active : 0;
  const tipOnRight = bandLeft + band + 8 + TIP_W <= width;
  const tipX = tipOnRight ? bandLeft + band + 8 : Math.max(0, bandLeft - 8 - TIP_W);

  return (
    <div className="cash-chart">
      <div className="cash-chart-legend">
        <span className="cash-key">
          <i className="sw sw-in" aria-hidden="true" />
          {t('in')}
          <strong>{formatNaira(totalIn.toString())}</strong>
        </span>
        <span className="cash-key">
          <i className="sw sw-out" aria-hidden="true" />
          {t('out')}
          <strong>{formatNaira(totalOut.toString())}</strong>
        </span>
        <button
          type="button"
          className="dash-link-btn cash-chart-toggle"
          onClick={() => setAsTable((v) => !v)}
        >
          {asTable ? t('showChart') : t('showTable')}
        </button>
      </div>

      {!moved ? (
        <p className="cash-chart-empty muted">{t('none')}</p>
      ) : asTable ? (
        <div className="table-wrap" tabIndex={0} role="region" aria-label={t('title')}>
          <table className="table">
            <thead>
              <tr>
                <th>
                  {t(
                    granularity === 'day'
                      ? 'colDay'
                      : granularity === 'week'
                        ? 'colWeek'
                        : 'colMonth',
                  )}
                </th>
                <th className="num-col">{t('in')}</th>
                <th className="num-col">{t('out')}</th>
                <th className="num-col">{t('balance')}</th>
              </tr>
            </thead>
            <tbody>
              {data.map((p, i) => (
                <tr key={p.date}>
                  <td>{longLabel(i)}</td>
                  <td className="num-col">{formatNaira(p.moneyIn)}</td>
                  <td className="num-col">{formatNaira(p.moneyOut)}</td>
                  <td className="num-col">{formatNaira(p.balance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div
          ref={box}
          className="cash-chart-plot"
          tabIndex={0}
          role="group"
          aria-labelledby={titleId}
          aria-describedby={`${titleId}-hint`}
          onKeyDown={onKey}
          onMouseLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
        >
          <span id={titleId} className="visually-hidden">
            {t('aria', {
              in: formatNaira(totalIn.toString()),
              out: formatNaira(totalOut.toString()),
            })}
          </span>
          <span id={`${titleId}-hint`} className="visually-hidden">
            {t('keys')}
          </span>
          <svg width={width} height={HEIGHT} aria-hidden="true">
            {ticks.map((v) => {
              const yy = PAD.top + plotH - (v / top) * plotH;
              return (
                <g key={v}>
                  <line className="grid" x1={PAD.left} x2={width - PAD.right} y1={yy} y2={yy} />
                  <text className="tick" x={PAD.left - 8} y={yy} dy="0.32em" textAnchor="end">
                    {compactNaira(BigInt(Math.round(v)) * 100n)}
                  </text>
                </g>
              );
            })}
            {active !== null && (
              <rect
                className="band-hover"
                x={PAD.left + band * active}
                y={PAD.top}
                width={band}
                height={plotH}
                rx={4}
              />
            )}
            {data.map((p, i) => {
              const cx = PAD.left + band * i + band / 2;
              const base = PAD.top + plotH;
              return (
                <g key={p.date}>
                  <path className="bar bar-in" d={column(cx - barW - 1, barW, y(p.in), base)} />
                  <path className="bar bar-out" d={column(cx + 1, barW, y(p.out), base)} />
                  {i % every === 0 && (
                    <text className="tick" x={cx} y={HEIGHT - 8} textAnchor="middle">
                      {label(p.date)}
                    </text>
                  )}
                  <rect
                    className="hit"
                    x={PAD.left + band * i}
                    y={PAD.top}
                    width={band}
                    height={plotH}
                    onMouseEnter={() => setActive(i)}
                  />
                </g>
              );
            })}
          </svg>
          {a && (
            <div
              className="cash-tip"
              role="status"
              style={{ insetInlineStart: tipX, inlineSize: TIP_W }}
            >
              <strong>{longLabel(active!)}</strong>
              <span>
                <i className="sw sw-in" aria-hidden="true" />
                {t('in')} <b>{formatNaira(a.moneyIn)}</b>
              </span>
              <span>
                <i className="sw sw-out" aria-hidden="true" />
                {t('out')} <b>{formatNaira(a.moneyOut)}</b>
              </span>
              <span className="cash-tip-bal">
                {t('balanceAtEnd')} <b>{formatNaira(a.balance)}</b>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function addDaysIso(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
