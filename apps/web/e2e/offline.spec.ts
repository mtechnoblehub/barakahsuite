import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { API, apiLogin, expectAccessible, signUpAndLogIn } from './helpers';

/** The owner turns offline mode on for their own role, then the page picks the change up. */
async function turnOnOfflineMode(page: Page, request: APIRequestContext, email: string) {
  const h = await apiLogin(request, email);
  const roles = (await (await request.get(`${API}/org/roles`, { headers: h })).json()) as {
    roles: Array<{ id: string; key: string }>;
  };
  const owner = roles.roles.find((x) => x.key === 'owner')!;
  const res = await request.put(`${API}/org/offline-mode`, {
    headers: h,
    data: { enabled: true, roleIds: [owner.id] },
  });
  expect(res.status()).toBe(204);
  await page.reload();
}

/** Offline mode saved who is signed in on the device (a moment after the page settles), so the app opens offline. */
async function deviceSnapshotSaved(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const r = indexedDB.open('barakah-offline');
              r.onsuccess = () => {
                const db = r.result;
                const get = db.transaction('snapshots').objectStore('snapshots').get('last');
                get.onsuccess = () => {
                  db.close();
                  resolve(Boolean(get.result));
                };
                get.onerror = () => resolve(false);
              };
              r.onerror = () => resolve(false);
            }),
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
}

async function ring(page: Page, price: string) {
  await page.getByLabel('Item, line 1').fill('Zobo drink');
  await page.getByLabel('Price, line 1').fill(price);
  await page.getByRole('button', { name: /Record sale|Complete sale|Take payment/ }).click();
}

test('a sale made with no connection is kept on the device and sent, once, when the connection returns', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Flaky Net Stores', owner: 'Femi Flaky' });
  await turnOnOfflineMode(page, request, email);
  await page.goto('/accounting/quick-sale');
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();

  await context.setOffline(true);
  await expect(page.getByText('You are offline.')).toBeVisible();
  await expectAccessible(page);
  await ring(page, '1500');
  await expect(page.getByRole('heading', { name: 'Sale saved on this device' })).toBeVisible();
  await expect(
    page.getByText(/saved on this device\. It will be sent automatically/),
  ).toBeVisible();
  await page.getByRole('button', { name: 'New sale' }).click();
  await expect(
    page
      .getByRole('region', { name: 'Sales saved on this device' })
      .or(page.getByRole('list', { name: 'Sales saved on this device' })),
  ).toBeVisible();
  await expect(page.getByText('1 sale is saved on this device')).toBeVisible();

  // the connection returns: it is sent by itself
  await context.setOffline(false);
  await expect(page.getByText('1 sale made offline was sent')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/saved on this device, waiting/)).toHaveCount(0);
  const h = await apiLogin(request, email);
  const inv = (await (await request.get(`${API}/accounting/invoices`, { headers: h })).json()) as {
    invoices: unknown[];
  };
  expect(inv.invoices).toHaveLength(1);
});

test('a connection that drops while a sale is being sent still records the sale once', async ({
  page,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Drop Out Stores', owner: 'Dele Drop' });
  await turnOnOfflineMode(page, request, email);
  await page.goto('/accounting/quick-sale');
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  let posts = 0;
  await page.route('**/accounting/quick-sales', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++;
    if (posts === 1) {
      await route.fetch(); // the server did receive and record it, but the answer never arrives
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  await ring(page, '2500');
  await expect(page.getByRole('heading', { name: 'Sale saved on this device' })).toBeVisible();
  await page.getByRole('button', { name: 'New sale' }).click();
  await expect(page.getByText('1 sale made offline was sent')).toBeVisible({ timeout: 40_000 });
  const h = await apiLogin(request, email);
  const inv = (await (await request.get(`${API}/accounting/invoices`, { headers: h })).json()) as {
    invoices: unknown[];
  };
  expect(inv.invoices).toHaveLength(1); // sent twice, recorded once
  expect(posts).toBeGreaterThanOrEqual(2);
});

test('a sale the server refuses is kept with the reason, never resent, and can be discarded', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Refused Stores', owner: 'Reza Refused' });
  await turnOnOfflineMode(page, request, email);
  await page.goto('/accounting/quick-sale');
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  await page.route('**/accounting/quick-sales', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 422,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'SUBSCRIPTION_READ_ONLY', detail: 'x' }),
        })
      : route.continue(),
  );
  await context.setOffline(true);
  await ring(page, '900');
  await page.getByRole('button', { name: 'New sale' }).click();
  await context.setOffline(false);
  await expect(page.getByText(/Not accepted: Your subscription payment is overdue/)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText(/1 saved sale was not accepted/)).toBeVisible();
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByText(/Not accepted/)).toHaveCount(0);
});

test('without offline mode, a sale made with no connection is not kept, and the person is told why', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Online Only Stores', owner: 'Ola Online' });
  await page.goto('/accounting/quick-sale');
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText(/ask the owner to turn on offline mode for your role/)).toBeVisible();
  await ring(page, '700');
  await expect(page.getByText(/offline mode is not on for your role/).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sale saved on this device' })).toHaveCount(0);
  await context.setOffline(false);
  const h = await apiLogin(request, email);
  const inv = (await (await request.get(`${API}/accounting/invoices`, { headers: h })).json()) as {
    invoices: unknown[];
  };
  expect(inv.invoices).toHaveLength(0);
});

test('reloading with no connection shows a friendly page, not the browser error', async ({
  page,
  context,
}) => {
  await signUpAndLogIn(page, { business: 'Reload Stores', owner: 'Rola Reload' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.reload(); // so the page is controlled by the worker
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await context.setOffline(true);
  await page.goto('/dashboard').catch(() => undefined);
  await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
  await context.setOffline(false);
});

test('in offline mode, a page reached inside the app opens again after a reload with no connection', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Reopen Stores', owner: 'Remi Reopen' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await turnOnOfflineMode(page, request, email); // reloads, so the page is controlled by the worker
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  // reached by a move inside the app, which fetches only the page's data, never the full page
  await page.goto('/dashboard');
  await page.locator('a[href="/accounting/quick-sale"]').first().click();
  await expect(page).toHaveURL(/\/accounting\/quick-sale$/);
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  // the worker keeps the full page in the background
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const hit = await caches.match(new URL('/accounting/quick-sale', location.href).href);
        return Boolean(hit);
      }),
    )
    .toBe(true);
  // and the app keeps who is signed in and their data
  await deviceSnapshotSaved(page);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'You are offline' })).toHaveCount(0);
  await ring(page, '700');
  await expect(page.getByRole('heading', { name: 'Sale saved on this device' })).toBeVisible();
  await context.setOffline(false);
});

test('in offline mode, a page never opened is kept ahead of time and opens with no connection', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'Ahead Stores', owner: 'Ada Ahead' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await turnOnOfflineMode(page, request, email);
  // the worker keeps every page the owner can open, one at a time, in the background
  await expect
    .poll(
      () =>
        page.evaluate(async () =>
          Boolean(await caches.match(new URL('/accounting/expenses', location.href).href)),
        ),
      { timeout: 120_000 },
    )
    .toBe(true);

  await deviceSnapshotSaved(page);

  await context.setOffline(true);
  await page.goto('/accounting/expenses');
  await expect(page.getByRole('heading', { name: 'Expenses', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'You are offline' })).toHaveCount(0);
  await context.setOffline(false);
});

test('the offline page lists the pages kept on this device, and they open', async ({
  page,
  context,
  request,
}) => {
  const email = await signUpAndLogIn(page, { business: 'List Stores', owner: 'Lola List' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await turnOnOfflineMode(page, request, email);
  await expect
    .poll(() =>
      page.evaluate(async () =>
        Boolean(await caches.match(new URL('/accounting/quick-sale', location.href).href)),
      ),
    )
    .toBe(true);
  await deviceSnapshotSaved(page);

  await context.setOffline(true);
  // a single record's page: its address cannot be known ahead of time
  await page.goto('/accounting/invoices/00000000-0000-0000-0000-000000000000');
  await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Open without internet' })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('link', { name: 'Quick sale' }).click();
  await expect(page.getByRole('heading', { name: 'Quick sale' })).toBeVisible();
  await context.setOffline(false);
});
