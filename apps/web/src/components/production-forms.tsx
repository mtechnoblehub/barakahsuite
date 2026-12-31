'use client';
import { Alert, Button, Modal, SelectField, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ItemModal } from '@/components/item-modal';
import { useWarehouse, WarehouseSelect } from '@/components/warehouse-select';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';
import type { Item } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';
import { lagosToday } from '@/lib/invoice-form';

const today = () => lagosToday();
const QTY = /^\d{1,9}(\.\d{1,3})?$/;
const okQty = (v: string) => QTY.test(v.trim()) && Number(v) > 0;
const inStock = (i: Item) =>
  i.stockMilli ? ` (${Number(i.stockMilli) / 1000}${i.unit ? ` ${i.unit}` : ''} in stock)` : '';

function useStockItems() {
  const q = useApi<{ items: Item[] }>('/accounting/items', { limit: 200 });
  return { q, items: (q.data?.items ?? []).filter((i) => i.trackStock && i.isActive) };
}

const toKobo = (naira: string) => String(Math.round((Number(naira) || 0) * 100));

/** Starts a batch: the materials leave stock at what they cost. */
export function StartBatchModal({ onClose }: { onClose: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [newItemOpen, setNewItemOpen] = useState(false);
  const { q, items } = useStockItems();
  const w = useWarehouse('');
  const [product, setProduct] = useState('');
  const [date, setDate] = useState(today());
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState([{ key: 1, itemId: '', quantity: '' }]);
  const patch = (key: number, p: Partial<{ itemId: string; quantity: string }>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const ready =
    product && date && lines.every((l) => l.itemId && l.itemId !== product && okQty(l.quantity));
  return (
    <Modal open onClose={onClose} title="Start a production batch">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void s.run(async () => {
            await api('/accounting/v2-extras/production', {
              method: 'POST',
              body: {
                productItemId: product,
                date,
                ...(w.chosen ? { warehouseId: w.chosen.id } : {}),
                materials: lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity.trim() })),
                notes: notes.trim() || undefined,
              },
            });
            await qc.invalidateQueries();
            toast('Batch started and materials taken out of stock', 'success');
            onClose();
          });
        }}
      >
        {q.isError && <Alert tone="danger">Could not load your stock items.</Alert>}
        {q.data && items.length === 0 && (
          <Alert tone="info">
            Add the product and its materials as items that track stock before starting a batch.
          </Alert>
        )}
        <SelectField
          label="What is being made"
          value={product}
          onChange={(e) => setProduct(e.target.value)}
          required
        >
          <option value="">Choose an item</option>
          {items.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        <WarehouseSelect
          w={w}
          label="Take materials from"
          hint="The warehouse the materials leave"
        />
        {lines.map((l, n) => (
          <div key={l.key} className="form-grid">
            <SelectField
              label={`Material ${n + 1}`}
              value={l.itemId}
              onChange={(e) => patch(l.key, { itemId: e.target.value })}
              required
            >
              <option value="">Choose an item</option>
              {items
                .filter((i) => i.id !== product)
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                    {inStock(i)}
                  </option>
                ))}
            </SelectField>
            <TextField
              label="Quantity used"
              inputMode="decimal"
              value={l.quantity}
              onChange={(e) => patch(l.key, { quantity: e.target.value })}
              required
            />
            {lines.length > 1 && (
              <Button
                type="button"
                small
                variant="ghost"
                onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
              >
                Remove material {n + 1}
              </Button>
            )}
          </div>
        ))}
        <div className="actions">
          <Button
            type="button"
            small
            variant="secondary"
            disabled={lines.length >= 100}
            onClick={() =>
              setLines((ls) => [
                ...ls,
                { key: Math.max(...ls.map((x) => x.key)) + 1, itemId: '', quantity: '' },
              ])
            }
          >
            Add another material
          </Button>
          {can('accounting:item:create') && (
            <Button type="button" small variant="ghost" onClick={() => setNewItemOpen(true)}>
              + New item
            </Button>
          )}
        </div>
        <TextField
          label="Notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending} disabled={!ready}>
            Start batch
          </Button>
        </div>
      </form>
      <ItemModal open={newItemOpen} onClose={() => setNewItemOpen(false)} />
    </Modal>
  );
}

/** Finishes a batch: what came out goes into stock at what the batch cost. */
export function CompleteBatchModal({
  batch,
  onClose,
}: {
  batch: { id: string; number: string; product_name: string; product_item_id: string | null };
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const { q, items } = useStockItems();
  const w = useWarehouse('');
  // batches started before batches were tied to stock do not say which item they make
  const [product, setProduct] = useState('');
  const [date, setDate] = useState(today());
  const [made, setMade] = useState('');
  const [waste, setWaste] = useState('');
  const [notes, setNotes] = useState('');
  const nothing = made.trim() === '' || Number(made) === 0;
  const ready =
    date &&
    (nothing ? Number(waste) > 0 : okQty(made) && Boolean(batch.product_item_id || product));
  return (
    <Modal open onClose={onClose} title={`Complete batch ${batch.number}`}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void s.run(async () => {
            await api(`/accounting/v2-extras/production/${batch.id}/complete`, {
              method: 'POST',
              body: {
                date,
                abnormalWasteKobo: toKobo(waste),
                ...(nothing ? {} : { finishedQuantity: made.trim() }),
                ...(w.chosen ? { warehouseId: w.chosen.id } : {}),
                ...(!batch.product_item_id && product ? { productItemId: product } : {}),
                notes: notes.trim() || undefined,
              },
            });
            await qc.invalidateQueries();
            toast(
              nothing ? 'Batch closed as waste' : 'Batch completed and added to stock',
              'success',
            );
            onClose();
          });
        }}
      >
        {!batch.product_item_id && (
          <>
            {q.isError && <Alert tone="danger">Could not load your stock items.</Alert>}
            <SelectField
              label={`Stock item for ${batch.product_name}`}
              value={product}
              onChange={(e) => setProduct(e.target.value)}
              hint="This batch was started before batches were tied to stock"
            >
              <option value="">Choose an item</option>
              {items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </SelectField>
          </>
        )}
        <TextField
          label="Completion date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          required
        />
        <TextField
          label="Good units produced"
          inputMode="decimal"
          value={made}
          onChange={(e) => setMade(e.target.value)}
          hint="Leave blank only if the whole batch was wasted"
        />
        <WarehouseSelect w={w} label="Put them into" hint="The warehouse the goods go to" />
        <TextField
          label="Abnormal waste (NGN)"
          type="number"
          min="0"
          step="0.01"
          value={waste}
          onChange={(e) => setWaste(e.target.value)}
          hint="Cost lost beyond normal waste. It is recorded as an expense, not in the goods' cost."
        />
        <TextField
          label="Notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending} disabled={!ready}>
            Complete batch
          </Button>
        </div>
      </form>
    </Modal>
  );
}
