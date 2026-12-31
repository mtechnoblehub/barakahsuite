'use client';
import { Button, formatNaira, parseNairaToKobo } from '@barakah/ui';
import { ComboInput } from '@/components/combo-input';

export interface OtherCostDraft {
  label: string;
  amount: string;
}

const PRESETS = [
  'Transportation',
  'Cost of loading',
  'Offloading',
  'Packaging',
  'Handling',
  'Delivery / Freight',
  'Customs / Clearing',
  'Storage / Warehousing',
];

export function toOtherCostDrafts(
  rows?: Array<{ label: string; amount: string }>,
): OtherCostDraft[] {
  return (rows ?? []).map((r) => ({
    label: r.label,
    amount: formatNaira(r.amount, { symbol: false }),
  }));
}

export function serializeOtherCosts(
  drafts: OtherCostDraft[],
):
  | { ok: true; items: Array<{ label: string; amount: string }>; totalKobo: bigint }
  | { ok: false } {
  const items: Array<{ label: string; amount: string }> = [];
  let totalKobo = 0n;
  for (const d of drafts) {
    const label = d.label.trim();
    const raw = d.amount.trim();
    if (!label && !raw) continue;
    const kobo = parseNairaToKobo(raw);
    if (!label || kobo === null || kobo < 0n) return { ok: false };
    items.push({ label, amount: kobo.toString() });
    totalKobo += kobo;
  }
  return { ok: true, items, totalKobo };
}

export function ItemOtherCostsEditor({
  value,
  onChange,
  baseCostKobo,
  tried,
}: {
  value: OtherCostDraft[];
  onChange: (next: OtherCostDraft[]) => void;
  baseCostKobo: bigint | null;
  tried?: boolean;
}) {
  const parsed = serializeOtherCosts(value);
  const totalOther = parsed.ok ? parsed.totalKobo : 0n;
  const combined = (baseCostKobo ?? 0n) + totalOther;

  const update = (idx: number, patch: Partial<OtherCostDraft>) =>
    onChange(value.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  return (
    <div
      className="full"
      style={{
        border: '1px solid var(--border)',
        borderRadius: 'var(--r-md)',
        padding: 12,
        display: 'grid',
        gap: 10,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div>
          <strong style={{ fontSize: 14 }}>Other costs (optional)</strong>
          <div className="muted small">
            Add transportation, cost of loading, offloading, packaging, or any other unit cost.
          </div>
        </div>
        <Button
          type="button"
          small
          variant="secondary"
          onClick={() => onChange([...value, { label: '', amount: '' }])}
        >
          + Add cost
        </Button>
      </div>

      {value.map((row, idx) => {
        const amtBad =
          tried &&
          (row.label.trim() || row.amount.trim()) &&
          (!row.label.trim() || parseNairaToKobo(row.amount) === null);
        return (
          <div
            key={idx}
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1.4fr) minmax(0, 1fr) auto',
              gap: 8,
              alignItems: 'center',
            }}
          >
            <ComboInput
              ariaLabel={`Other cost label ${idx + 1}`}
              placeholder="e.g. Transportation, Cost of loading"
              value={row.label}
              onChange={(v) => update(idx, { label: v })}
              options={PRESETS.map((p) => ({ value: p }))}
              maxLength={80}
            />
            <input
              className="input"
              inputMode="decimal"
              aria-label={`Other cost amount ${idx + 1}`}
              placeholder="Amount (₦)"
              value={row.amount}
              onChange={(e) => update(idx, { amount: e.target.value })}
              aria-invalid={amtBad || undefined}
            />
            <Button
              type="button"
              small
              variant="ghost"
              onClick={() => onChange(value.filter((_, i) => i !== idx))}
            >
              Remove
            </Button>
          </div>
        );
      })}

      {tried && !parsed.ok && (
        <span className="field-error" role="alert">
          Each other cost needs both a name (e.g. Transportation) and a valid amount.
        </span>
      )}

      {totalOther > 0n && (
        <div className="muted small">
          Other costs total: <strong>{formatNaira(totalOther)}</strong> · Total unit cost (purchase
          + other): <strong>{formatNaira(combined)}</strong>
        </div>
      )}
    </div>
  );
}
