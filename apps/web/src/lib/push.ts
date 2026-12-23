'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/** What this person and this device have: whether push can work here, and whether it is on. */
export interface PushState {
  loading: boolean;
  /** the server sends push (it has keys), and this browser can receive it */
  available: boolean;
  /** the browser said no to notifications for this site: only the browser's settings can undo it */
  blocked: boolean;
  /** this device gets the pushes */
  on: boolean;
  /** the person gets the daily reminders at all (bell and devices) */
  nudgesOn: boolean;
}

export const browserCanPush = (): boolean =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window;

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  // the app registers its worker in production; elsewhere it is registered here, when push is turned on
  const reg =
    (await navigator.serviceWorker.getRegistration()) ??
    (await navigator.serviceWorker.register('/sw.js'));
  await navigator.serviceWorker.ready;
  return reg;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export function usePush() {
  const [state, setState] = useState<PushState>({
    loading: true,
    available: false,
    blocked: false,
    on: false,
    nudgesOn: true,
  });
  const [publicKey, setPublicKey] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const mine = await api<{ publicKey: string | null; nudgesOn: boolean; devices: number }>(
      '/me/nudges',
    ).catch(() => null);
    const can = browserCanPush();
    const sub = can ? await currentSubscription().catch(() => null) : null;
    setPublicKey(mine?.publicKey ?? null);
    setState({
      loading: false,
      available: !!mine?.publicKey && can,
      blocked: can && Notification.permission === 'denied',
      on: !!sub && Notification.permission === 'granted',
      nudgesOn: mine?.nudgesOn ?? true,
    });
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Asks the browser, then tells the server about this device. Throws 'blocked' when the person says no. */
  const turnOn = useCallback(async () => {
    if (!publicKey) return;
    const answer = await Notification.requestPermission();
    if (answer !== 'granted') {
      await refresh();
      throw new Error('blocked');
    }
    const reg = await registration();
    const sub =
      (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes(publicKey),
      }));
    const j = sub.toJSON();
    await api('/me/push-devices', {
      method: 'POST',
      body: { endpoint: j.endpoint, keys: j.keys },
    });
    await refresh();
  }, [publicKey, refresh]);

  const turnOff = useCallback(async () => {
    const sub = await currentSubscription();
    if (sub) {
      await api('/me/push-devices', { method: 'DELETE', body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
    await refresh();
  }, [refresh]);

  const setNudges = useCallback(
    async (on: boolean) => {
      await api('/me/nudges', { method: 'PUT', body: { on } });
      await refresh();
    },
    [refresh],
  );

  return { ...state, turnOn, turnOff, setNudges };
}
