import { DomainError } from '../common/domain-error.js';
import type { Tx } from '../db/db.service.js';

/**
 * Whether the vendor's plan has room for this product. One already in the catalogue is always welcome, so a vendor
 * over the limit after a change of plan can still edit what they have; an archived one coming back needs room.
 */
async function hasProductRoom(
  tx: Tx,
  vendorId: string,
  product: { id: string } | { sku: string | null },
): Promise<{ room: boolean; max: number }> {
  const r = (
    await tx.query<{ max: number | null; used: number; mine: boolean }>(
      `SELECT (SELECT p.max_products FROM vendor_subscription_plans p WHERE p.tier = vp.tier) AS max,
              (SELECT COUNT(*)::int FROM vendor_products x WHERE x.vendor_id = vp.id AND x.status <> 'archived') AS used,
              EXISTS (SELECT 1 FROM vendor_products x WHERE x.vendor_id = vp.id AND x.status <> 'archived'
                         AND (x.id = $2::uuid OR x.sku = $3)) AS mine
         FROM vendor_profiles vp WHERE vp.id = $1`,
      [vendorId, 'id' in product ? product.id : null, 'sku' in product ? product.sku : null],
    )
  ).rows[0];
  const max = r?.max ?? null;
  return { room: max === null || r!.mine || r!.used < max, max: max ?? 0 };
}

export async function assertProductRoom(
  tx: Tx,
  vendorId: string,
  product: { id: string } | { sku: string | null },
): Promise<void> {
  const { room, max } = await hasProductRoom(tx, vendorId, product);
  if (!room)
    throw new DomainError(
      'PRODUCT_LIMIT',
      409,
      `Your vendor plan allows ${max} product${max === 1 ? '' : 's'}. Archive one, or choose a larger plan`,
    );
}

export async function syncInventoryItemToVendor(
  tx: Tx,
  tenantId: string,
  itemId: string,
  /** when someone is adding the item themselves: say the plan is full, rather than leave it out quietly */
  opts: { refuseOverLimit?: boolean } = {},
): Promise<{ synced: boolean; status?: string; availableQty?: number }> {
  const vpQ = await tx.query<{ id: string }>(
    `SELECT id FROM vendor_profiles WHERE tenant_id = $1`,
    [tenantId],
  );
  const vendor = vpQ.rows[0];
  if (!vendor) return { synced: false };

  const itemQ = await tx.query<{
    id: string;
    name: string;
    description: string | null;
    sku: string | null;
    unit: string | null;
    unit_price: string;
    item_type: string;
    is_active: boolean;
    publish_to_vendor_network: boolean;
  }>(
    `SELECT id, name, description, sku, unit, unit_price::text, item_type, is_active, publish_to_vendor_network
       FROM items
      WHERE id = $1 AND tenant_id = $2`,
    [itemId, tenantId],
  );
  const item = itemQ.rows[0];
  if (!item) return { synced: false };

  if (!item.publish_to_vendor_network || !item.is_active) {
    const res = await tx.query(
      `UPDATE vendor_products
          SET status = 'hidden',
              available_qty = 0,
              stock_updated_at = now(),
              last_synced_at = now(),
              updated_at = now()
        WHERE tenant_id = $1 AND inventory_item_id = $2`,
      [tenantId, itemId],
    );
    return { synced: (res.rowCount ?? 0) > 0, status: 'hidden', availableQty: 0 };
  }

  const balQ = await tx.query<{ qty_milli: string }>(
    `SELECT COALESCE(SUM(quantity_milli), 0)::text AS qty_milli
       FROM stock_balances
      WHERE tenant_id = $1 AND item_id = $2`,
    [tenantId, itemId],
  );
  const qtyMilli = BigInt(balQ.rows[0]?.qty_milli ?? '0');
  const availableQty = qtyMilli > 0n ? Number(qtyMilli / 1000n) : 0;
  const isService = item.item_type === 'service';
  const nextStatus = isService || availableQty > 0 ? 'published' : 'hidden';
  const sku = item.sku?.trim() || `ERP-${item.id.slice(0, 8).toUpperCase()}`;
  const unitLabel = item.unit?.trim() || 'unit';
  if (opts.refuseOverLimit) await assertProductRoom(tx, vendor.id, { sku });
  // a sale or a delivery changes stock levels too, and must never fail over the vendor's plan
  else if (!(await hasProductRoom(tx, vendor.id, { sku })).room) return { synced: false };

  await tx.query(
    `INSERT INTO vendor_products (
       tenant_id, vendor_id, inventory_item_id, sku, name, category, description,
       pricing_mode, unit_price, unit_label, available_qty, is_service,
       sync_from_inventory, status, stock_updated_at, last_synced_at
     ) VALUES ($1, $2, $3, $4, $5, 'General', $6, 'fixed', $7::bigint, $8, $9, $10, true, $11, now(), now())
     ON CONFLICT (vendor_id, sku) DO UPDATE SET
       inventory_item_id = EXCLUDED.inventory_item_id,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       unit_price = EXCLUDED.unit_price,
       unit_label = EXCLUDED.unit_label,
       available_qty = EXCLUDED.available_qty,
       is_service = EXCLUDED.is_service,
       sync_from_inventory = true,
       status = EXCLUDED.status,
       stock_updated_at = now(),
       last_synced_at = now(),
       updated_at = now()`,
    [
      tenantId,
      vendor.id,
      item.id,
      sku,
      item.name,
      item.description,
      item.unit_price,
      unitLabel,
      availableQty,
      isService,
      nextStatus,
    ],
  );

  return { synced: true, status: nextStatus, availableQty };
}
