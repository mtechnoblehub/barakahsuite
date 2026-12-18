import { clearSnapshots } from './offline-snapshot';

/**
 * Tells the service worker whether to keep copies of the pages this person opens, and which pages to keep
 * ahead of time, before they are opened.
 */
export async function setPagesKept(on: boolean, pages: string[] = []): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // Sent once the worker is active: on a first visit, or just after an update, a message sent before then
  // would be lost and nothing kept. Not awaited: in development no worker is registered and this never resolves.
  void navigator.serviceWorker.ready
    .then((reg) => reg.active?.postMessage({ type: 'offline-pages', on, pages }))
    .catch(() => undefined);
}

/**
 * Removes the company data offline mode kept on this device: the saved pages and data. Records still
 * waiting to be sent stay, tied to the person who made them, and go when they next sign in online.
 */
export async function forgetOfflineData(): Promise<void> {
  await Promise.all([clearSnapshots(), setPagesKept(false)]);
}
