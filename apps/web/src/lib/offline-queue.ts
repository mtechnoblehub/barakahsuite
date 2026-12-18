/** What a saved record is: quick sales always could be kept; the rest need offline mode. */
export type OutboxKind = 'quick_sale' | 'receipt' | 'expense' | 'contact' | 'stock_entry';

export interface QueuedSale {
  key: string;
  /** missing on quick sales saved before the outbox held other records */
  kind?: OutboxKind;
  /** the API path it is sent to; quick sales when missing */
  path?: string;
  /** a short line saying what it is, for the outbox list */
  label?: string;

  userId: string;
  tenantId: string;
  createdAt: string;

  body: unknown;

  total: string;
  method: string;

  refused?: string;
}

/** A saved record waiting to be sent (any kind, not only sales). */
export type OutboxItem = QueuedSale;
export const pathOf = (s: QueuedSale) => s.path ?? '/accounting/quick-sales';

const DB = 'barakah-offline';
const STORE = 'sales';
/** what a person in offline mode last saw: their sign-in details and the data on their pages */
export const SNAPSHOTS = 'snapshots';

export function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no storage'));
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function run<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const queueSale = (s: QueuedSale) =>
  run('readwrite', (st) => st.put(s)).then(() => undefined);
export const removeSale = (key: string) =>
  run('readwrite', (st) => st.delete(key)).then(() => undefined);
export async function listSales(userId: string, tenantId: string): Promise<QueuedSale[]> {
  const all = await run<QueuedSale[]>('readonly', (st) => st.getAll());
  return all
    .filter((s) => s.userId === userId && s.tenantId === tenantId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
export const markRefused = async (key: string, why: string) => {
  const cur = await run<QueuedSale | undefined>('readonly', (st) => st.get(key));
  if (cur) await queueSale({ ...cur, refused: why });
};

export type SendResult = 'sent' | 'refused' | 'retry';

export async function flush(
  userId: string,
  tenantId: string,
  send: (s: QueuedSale) => Promise<SendResult>,
): Promise<{ sent: number; refused: number; left: number }> {
  let sent = 0;
  let refused = 0;
  for (const s of await listSales(userId, tenantId)) {
    if (s.refused) continue;
    const r = await send(s);
    if (r === 'retry') break;
    if (r === 'sent') {
      await removeSale(s.key);
      sent++;
    } else refused++;
  }
  const left = (await listSales(userId, tenantId)).length;
  return { sent, refused, left };
}
