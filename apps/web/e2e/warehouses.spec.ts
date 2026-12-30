import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('a sale is taken from the warehouse chosen, on a quick sale and on an invoice', async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Two Stores', owner: 'Ada Stores' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const get = async (path: string) => (await request.get(`${API}${path}`, { headers: h })).json();
  const main = (await get('/inventory/warehouses')).warehouses[0].id as string;
  await post('/accounting/contacts', { name: 'Musa Traders', isCustomer: true, isSupplier: false });

  // with one warehouse there is nothing to choose
  await page.goto('/accounting/quick-sale');
  await expect(page.getByLabel('Item, line 1')).toBeVisible();
  await expect(page.getByLabel('Warehouse')).toHaveCount(0);

  const second = (await post('/inventory/warehouses', { code: 'STORE2', name: 'Second store' }))
    .id as string;
  const rice = (
    await post('/accounting/items', { name: 'Bag of rice', unitPrice: '5000000', trackStock: true })
  ).id as string;
  const accounts = (await get('/accounting/accounts')).accounts as Array<{
    id: string;
    type: string;
    isActive: boolean;
    isControl?: boolean;
  }>;
  const equity = accounts.find((a) => a.type === 'equity' && !a.isControl)!.id;
  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
  for (const [warehouseId, quantity] of [
    [main, '10'],
    [second, '3'],
  ])
    await post('/inventory/stock-entries', {
      kind: 'opening',
      entryDate: today,
      warehouseId,
      contraAccountId: equity,
      lines: [{ itemId: rice, quantity, unitCost: '3000000' }],
    });
  const held = async (id: string) =>
    (await get(`/accounting/items?warehouseId=${id}`)).items[0].stockMilli as string;

  await page.reload();
  await page.getByLabel('Warehouse').selectOption({ label: 'Second store' });
  await page.getByLabel('Item, line 1').fill('Bag of rice');
  await expect(page.getByRole('option', { name: /3 in stock/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'Payment' }).click();
  await page.getByRole('button', { name: /Take payment/ }).click();
  await expect(page.getByRole('heading', { name: 'Sale recorded' })).toBeVisible();
  expect([await held(main), await held(second)]).toEqual(['10000', '2000']);

  await page.goto('/accounting/invoices/new');
  await page.getByLabel('Customer', { exact: true }).selectOption({ label: 'Musa Traders' });
  await page.getByLabel('Description, line 1').fill('Bag of rice');
  await expect(page.getByText('10 in stock')).toBeVisible();
  await page.getByLabel('Warehouse').selectOption({ label: 'Second store' });
  await expect(page.getByText('2 in stock')).toBeVisible();
  await expectAccessible(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: 'e2e/.tmp/invoice-warehouse-phone.png', fullPage: true });
  await page.goto('/accounting/quick-sale');
  await expect(page.getByLabel('Warehouse')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: 'e2e/.tmp/quick-sale-warehouse-phone.png', fullPage: true });
});
