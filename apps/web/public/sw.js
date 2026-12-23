const VERSION = 'v5'; // bumped: the offline page lists the pages kept on this device
const STATIC = `static-${VERSION}`;
// Pages kept for offline mode. Separate from STATIC so turning offline mode off can drop them alone.
const PAGES = 'pages-v1';
const META = 'meta-v1';
const OFFLINE = '/offline.html';
// the offline page and its script, kept from the start and served from the cache
const SHELL = [OFFLINE, '/offline.js'];
const KEEP = [STATIC, PAGES, META];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => !KEEP.includes(n)).map((n) => caches.delete(n))),
      )
      .then(() => self.clients.claim()),
  );
});

// The app says whether this person is in offline mode. The answer is kept in a cache, because a
// service worker forgets everything in memory whenever the browser stops it.
const FLAG = '/__offline-mode__';
async function pagesKept() {
  const hit = await (await caches.open(META)).match(FLAG);
  return hit ? (await hit.text()) === 'on' : false;
}
// Kept first, and whatever the connection: where the app starts, and the pages that work without internet.
const START_PAGES = [
  '/dashboard',
  '/accounting/quick-sale',
  '/accounting/receipts/new',
  '/inventory/entries/new',
  '/offline',
];
self.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || m.type !== 'offline-pages') return;
  event.waitUntil(
    (async () => {
      await (await caches.open(META)).put(FLAG, new Response(m.on ? 'on' : 'off'));
      if (!m.on) return caches.delete(PAGES); // nothing of the company stays on the device
      const pages = Array.isArray(m.pages)
        ? m.pages.filter((p) => typeof p === 'string' && p.startsWith('/') && !p.startsWith('//'))
        : [];
      await keepAhead(pages);
    })(),
  );
});

// Pages kept ahead of time are fetched again after a day; a page the person moves to, after an hour.
const AHEAD_FRESH_MS = 24 * 60 * 60 * 1000;
let keepingAhead = null;

/**
 * Keeps every page this person can open, before they open it, so it opens without internet too. One page at a
 * time with a pause between, so the server never gets a burst, and only on a good connection: a slow one, or
 * one the person asked to save data on, gets the start pages alone. Pages kept recently are skipped, so this
 * costs little after the first time.
 */
function keepAhead(pages) {
  if (keepingAhead) return keepingAhead; // already under way: the app sends the list on every start
  keepingAhead = (async () => {
    for (const p of START_PAGES)
      await keepFullPage(new URL(p, self.location.origin), AHEAD_FRESH_MS);
    for (const p of pages) {
      if (START_PAGES.includes(p)) continue;
      if (!goodConnection() || !(await pagesKept())) return; // tried again on the next start
      await keepFullPage(new URL(p, self.location.origin), AHEAD_FRESH_MS);
      await new Promise((r) => setTimeout(r, 250));
    }
  })().finally(() => {
    keepingAhead = null;
  });
  return keepingAhead;
}

/** Where the browser says (Chrome, Edge, Android): not on 2G or 3G, and not with data saver on. */
function goodConnection() {
  const c = self.navigator.connection;
  if (!c) return true; // the browser does not say
  if (c.saveData) return false;
  return !['slow-2g', '2g', '3g'].includes(c.effectiveType);
}

const isStatic = (url) =>
  url.pathname.startsWith('/_next/static/') || /\.(?:woff2?|ttf|png|svg|ico)$/.test(url.pathname);

// The page itself (a full load) and its data for in-app moves (Next.js sends these with an RSC header),
// each kept under its own address, without the changing _rsc marker.
function pageKey(req, url) {
  const u = new URL(url);
  u.searchParams.delete('_rsc');
  if (req.headers.get('RSC') === '1') u.searchParams.set('__rsc', '1');
  return u.toString();
}

const fullPageKey = (url) => {
  const u = new URL(url);
  u.searchParams.delete('_rsc');
  return u.toString();
};
// a full page kept longer than this is fetched again the next time the person moves to it in the app
const FULL_PAGE_FRESH_MS = 60 * 60 * 1000;
const keeping = new Set();

/**
 * Keeps the full page at this address, with the script and style files it needs, so it opens on a reload
 * or a fresh start without internet. Moves inside the app fetch only the page's data, never this.
 */
async function keepFullPage(url, freshMs = FULL_PAGE_FRESH_MS) {
  const key = fullPageKey(url);
  if (keeping.has(key)) return;
  keeping.add(key);
  try {
    const pages = await caches.open(PAGES);
    const had = await pages.match(key);
    const age = had ? Date.now() - Date.parse(had.headers.get('date') || '') : Infinity;
    if (age < freshMs) return;
    const res = await fetch(key, { credentials: 'same-origin', headers: { accept: 'text/html' } });
    if (!res.ok || res.type !== 'basic' || res.redirected) return;
    if (!(res.headers.get('content-type') || '').includes('text/html')) return;
    const html = await res.clone().text();
    await keepStaticFiles(html);
    if (await pagesKept()) await pages.put(key, res); // offline mode may have been turned off meanwhile
  } catch {
    // no connection, or the server failed: the page is kept the next time
  } finally {
    keeping.delete(key);
  }
}

async function keepStaticFiles(html) {
  // as script tags (/_next/static/...) and in the page's data (static/chunks/...), folder names like (app) included
  const files = new Set(
    [
      ...html.matchAll(
        /(?:\/_next\/)?(static\/(?:chunks|css|media)\/[^"'\s\\]+?\.(?:js|css|woff2?))(?=["'\s\\])/g,
      ),
    ].map((m) => `/_next/${m[1]}`),
  );
  const cache = await caches.open(STATIC);
  await Promise.all(
    [...files].map(async (f) => {
      if (await cache.match(f)) return;
      const res = await fetch(f).catch(() => null);
      if (res && res.ok) await cache.put(f, res);
    }),
  );
}

async function pageFirstFromNetwork(event, req, url) {
  const key = pageKey(req, url);
  try {
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') {
      event.waitUntil((await caches.open(PAGES)).put(key, res.clone()));
      // an in-app move (not a prefetch): keep the full page as well, for a reload without internet
      if (req.mode !== 'navigate' && !req.headers.get('Next-Router-Prefetch'))
        event.waitUntil(keepFullPage(url));
    }
    return res;
  } catch {
    const hit = await (await caches.open(PAGES)).match(key);
    if (hit) return hit;
    if (req.mode === 'navigate') {
      // the bare address sends people to the dashboard; without internet the server cannot say so
      const dashboard = new URL('/dashboard', url).href;
      if (url.pathname === '/' && (await (await caches.open(PAGES)).match(dashboard)))
        return Response.redirect(dashboard, 302);
      return caches.match(OFFLINE);
    }
    throw new TypeError('offline');
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // the API and everything else is never touched

  const isPage = req.mode === 'navigate' || req.headers.get('RSC') === '1';
  if (isPage) {
    event.respondWith(
      pagesKept().then((on) =>
        on
          ? pageFirstFromNetwork(event, req, url)
          : req.mode === 'navigate'
            ? fetch(req).catch(() => caches.match(OFFLINE))
            : fetch(req),
      ),
    );
    return;
  }
  if (SHELL.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(req)));
    return;
  }
  if (isStatic(url)) {
    event.respondWith(
      caches.open(STATIC).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      }),
    );
  }
});

// A push from Barakah Suite (the daily nudges): show it, and open its page in the app when it is tapped.
self.addEventListener('push', (event) => {
  let m = {};
  try {
    m = event.data ? event.data.json() : {};
  } catch {
    m = { body: event.data ? event.data.text() : '' };
  }
  const url =
    typeof m.url === 'string' && m.url.startsWith('/') && !m.url.startsWith('//')
      ? m.url
      : '/dashboard';
  event.waitUntil(
    self.registration.showNotification(m.title || 'Barakah Suite', {
      body: m.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: typeof m.tag === 'string' ? m.tag : undefined,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/dashboard';
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of open) {
        if (new URL(c.url).origin !== self.location.origin) continue;
        await c.focus();
        if ('navigate' in c) await c.navigate(url);
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
