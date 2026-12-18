'use client';
import { useToast } from '@barakah/ui';
import { dehydrate, hydrate, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { api, ApiError, isNetworkFailure } from './api';
import { messageFor } from './messages';
import { forgetOfflineData, setPagesKept } from './offline-device';
import {
  flush,
  listSales,
  markRefused,
  type OutboxKind,
  pathOf,
  queueSale,
  type QueuedSale,
  removeSale,
  type SendResult,
} from './offline-queue';
import { pagesForOffline } from './offline-pages';
import { saveSnapshot, snapshotFor } from './offline-snapshot';
import { useSession } from './session';

interface Offline {
  online: boolean;
  /** the owner has turned offline mode on for this person's role */
  allowed: boolean;
  /** the app was opened without internet, from what this device saved */
  fromDevice: boolean;

  waiting: QueuedSale[];

  sending: boolean;
  save: (s: Pick<QueuedSale, 'key' | 'body' | 'total' | 'method'>) => Promise<boolean>;
  /** keeps a record on this device to send later (offline mode only) */
  keep: (r: {
    kind: OutboxKind;
    path: string;
    key: string;
    body: unknown;
    label: string;
    total?: string;
  }) => Promise<boolean>;
  send: () => Promise<void>;
  discard: (key: string) => Promise<void>;
}
const Ctx = createContext<Offline | null>(null);
export const useOffline = () => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useOffline needs OfflineProvider');
  return c;
};

export function OfflineProvider({ children }: { children: ReactNode }) {
  const { state, reload, can, hasModule } = useSession();
  const allowed = state.status === 'ready' && state.access?.offlineMode === true;
  const fromDevice = state.status === 'ready' && state.fromDevice === true;
  const toast = useToast();
  const qc = useQueryClient();
  const [online, setOnline] = useState(true);
  const [waiting, setWaiting] = useState<QueuedSale[]>([]);
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const who =
    state.status === 'ready' && state.me.tenant
      ? { userId: state.me.id, tenantId: state.me.tenant.id }
      : null;

  const refresh = useCallback(async () => {
    if (!who) return setWaiting([]);
    try {
      setWaiting(await listSales(who.userId, who.tenantId));
    } catch (e) {
      // the browser's offline store could not be read: keep the last list, and say so in the console for support
      console.warn('Could not read the sales waiting to sync', e);
    }
  }, [who?.userId, who?.tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = useCallback(async () => {
    if (!who || busy.current) return;
    busy.current = true;
    setSending(true);
    try {
      const kinds = new Set(
        (await listSales(who.userId, who.tenantId)).map((s) => s.kind ?? 'quick_sale'),
      );
      const noun = kinds.size === 1 && kinds.has('quick_sale') ? 'sale' : 'record';
      const r = await flush(who.userId, who.tenantId, async (s): Promise<SendResult> => {
        try {
          await api(pathOf(s), {
            method: 'POST',
            idempotencyKey: s.key,
            body: s.body,
          });
          return 'sent';
        } catch (e) {
          if (isNetworkFailure(e)) return 'retry';
          // refused for good (a rule, a permission, a lapsed plan): keep it so a person can read why. A busy or failing server is retried later.
          if (
            e instanceof ApiError &&
            e.status >= 400 &&
            e.status < 500 &&
            e.status !== 429 &&
            e.status !== 408 &&
            e.status !== 401
          ) {
            await markRefused(s.key, messageFor(e));
            return 'refused';
          }
          return 'retry';
        }
      });
      if (r.sent > 0) {
        toast(
          `${r.sent} ${noun}${r.sent === 1 ? '' : 's'} made offline ${r.sent === 1 ? 'was' : 'were'} sent`,
        );
        await qc.invalidateQueries();
      }
      if (r.refused > 0)
        toast(
          `${r.refused} ${noun}${r.refused === 1 ? ' was' : 's were'} not accepted. ${
            noun === 'sale' ? 'Open Quick sale' : 'Open the outbox'
          } to see why`,
        );
    } finally {
      busy.current = false;
      setSending(false);
      await refresh();
    }
  }, [who?.userId, who?.tenantId, toast, qc, refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setOnline(navigator.onLine);
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  useEffect(() => void refresh(), [refresh]);

  // Offline mode: keep what this person sees on the device, or forget it once they may no longer.
  const accessKnown = state.status === 'ready' && state.access !== null;
  const restored = useRef<string | null>(null);
  // every page this person can open, kept ahead of time; joined, so it only changes when the list does
  const pages =
    allowed && state.status === 'ready'
      ? pagesForOffline(can, hasModule, state.access?.vendorOnly === true).join('\n')
      : '';
  useEffect(() => {
    if (!accessKnown || fromDevice) return;
    if (!allowed) {
      restored.current = null;
      void forgetOfflineData();
      return;
    }
    void setPagesKept(true, pages ? pages.split('\n') : []);
  }, [accessKnown, allowed, fromDevice, pages]);
  useEffect(() => {
    if (!allowed || !who || state.status !== 'ready') return;
    const id = `${who.userId}:${who.tenantId}`;
    // put back what was saved, so pages show their last data straight away and without internet
    if (restored.current !== id) {
      restored.current = id;
      void snapshotFor(who.userId, who.tenantId)
        .then((snap) => snap && hydrate(qc, snap.queries as Parameters<typeof hydrate>[1]))
        .catch(() => undefined);
    }
    const me = state.me;
    const access = state.access;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const persist = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void saveSnapshot({
          userId: who.userId,
          tenantId: who.tenantId,
          savedAt: new Date().toISOString(),
          me,
          access,
          queries: dehydrate(qc, {
            shouldDehydrateQuery: (q) =>
              q.state.status === 'success' && q.queryKey[0] === who.tenantId,
          }),
        }).catch(() => undefined);
      }, 2000);
    };
    persist();
    const unsub = qc.getQueryCache().subscribe((e) => {
      if (e.type === 'updated' && e.action.type === 'success') persist();
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [allowed, who?.userId, who?.tenantId, state, qc]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opened from the device: once the connection is back, sign in properly and load fresh data.
  useEffect(() => {
    if (!fromDevice || !online) return;
    void reload()
      .then(() => qc.invalidateQueries())
      .catch(() => undefined);
  }, [fromDevice, online, reload, qc]);
  // when the connection returns, and now and then while anything waits, try to send
  const sendable = waiting.filter((s) => !s.refused).length;
  useEffect(() => {
    if (!online || sendable === 0) return;
    void send();
    const t = setInterval(() => void send(), 30_000);
    return () => clearInterval(t);
  }, [online, sendable, send]);

  const value = useMemo<Offline>(
    () => ({
      online,
      allowed,
      fromDevice,
      waiting,
      sending,
      send,
      save: async (s) => {
        if (!who || !allowed) return false;
        try {
          await queueSale({
            ...s,
            userId: who.userId,
            tenantId: who.tenantId,
            createdAt: new Date().toISOString(),
          });
          await refresh();
          return true;
        } catch {
          return false;
        }
      },
      keep: async (rec) => {
        if (!who || !allowed) return false;
        try {
          await queueSale({
            key: rec.key,
            kind: rec.kind,
            path: rec.path,
            label: rec.label,
            body: rec.body,
            total: rec.total ?? '0',
            method: rec.kind,
            userId: who.userId,
            tenantId: who.tenantId,
            createdAt: new Date().toISOString(),
          });
          await refresh();
          return true;
        } catch {
          return false;
        }
      },
      discard: async (key) => {
        await removeSale(key);
        await refresh();
      },
    }),
    [online, allowed, fromDevice, waiting, sending, send, who?.userId, who?.tenantId, refresh], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * Sends a new record, or, for someone in offline mode with no connection, keeps it on this device to
 * send later. The same key goes with it either way, so it can never be recorded twice.
 */
export function useSendOrKeep() {
  const off = useOffline();
  return useCallback(
    async <T,>(r: {
      kind: OutboxKind;
      path: string;
      key: string;
      body: unknown;
      label: string;
      total?: string;
    }): Promise<{ sent: true; result: T } | { sent: false }> => {
      const keepIt = async () => {
        if (await off.keep(r)) return { sent: false } as const;
        throw new Error('This could not be saved on this device. Try again when you are online.');
      };
      if (off.allowed && !off.online) return keepIt();
      try {
        const result = await api<T>(r.path, {
          method: 'POST',
          idempotencyKey: r.key,
          body: r.body,
        });
        return { sent: true, result };
      } catch (e) {
        if (off.allowed && isNetworkFailure(e)) return keepIt();
        throw e;
      }
    },
    [off],
  );
}
