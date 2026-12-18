import { open, SNAPSHOTS } from './offline-queue';

/**
 * What a person in offline mode keeps on their device: who they are, what they may do, and the data
 * their pages last showed. It lets the app open and show those pages with no internet. It is deleted
 * when they sign out, or when the owner turns offline mode off or takes their role out of it.
 */
export interface Snapshot {
  userId: string;
  tenantId: string;
  savedAt: string;
  me: unknown;
  access: unknown;
  /** react-query's dehydrated cache */
  queries: unknown;
}

const LAST = 'last';
const keyOf = (userId: string, tenantId: string) => `${userId}:${tenantId}`;

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction(SNAPSHOTS, mode);
      const req = fn(t.objectStore(SNAPSHOTS));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export async function saveSnapshot(s: Snapshot): Promise<void> {
  await tx('readwrite', (st) => {
    st.put(s, keyOf(s.userId, s.tenantId));
    st.put({ userId: s.userId, tenantId: s.tenantId }, LAST);
  });
}

/** The snapshot of whoever last used offline mode on this device, to open the app without internet. */
export async function lastSnapshot(): Promise<Snapshot | null> {
  const last = await tx<{ userId: string; tenantId: string } | undefined>('readonly', (st) =>
    st.get(LAST),
  );
  if (!last) return null;
  return (
    (await tx<Snapshot | undefined>('readonly', (st) =>
      st.get(keyOf(last.userId, last.tenantId)),
    )) ?? null
  );
}

export async function snapshotFor(userId: string, tenantId: string): Promise<Snapshot | null> {
  return (
    (await tx<Snapshot | undefined>('readonly', (st) => st.get(keyOf(userId, tenantId)))) ?? null
  );
}

/** Forgets every saved company snapshot on this device (sign-out, or offline mode turned off). */
export async function clearSnapshots(): Promise<void> {
  await tx('readwrite', (st) => st.clear()).catch(() => undefined);
}
