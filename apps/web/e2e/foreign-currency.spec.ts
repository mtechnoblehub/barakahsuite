import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('a dollar invoice is raised, paid into a dollar account, and balances follow the rate', async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Export Co', owner: 'Ada Exporter' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object = {}) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  const get = async (path: string) =>
    (await (await request.get(`${API}${path}`, { headers: h })).json()) as Record<string, any>;
  const buyer = await post('/accounting/contacts', { name: 'Global Buyer' });
  await post('/accounting/items', {
    name: 'Design work',
    unitPrice: '15000000',
    taxRateBp: 0,
  });
  const dialog = page.getByRole('dialog');

  // ---- a bank account the bank keeps in dollars
  await page.goto('/banking/accounts');
  await page.getByRole('button', { name: 'Add bank account' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Dollar account');
  await dialog.getByLabel('Currency', { exact: true }).selectOption('USD');
  await dialog.getByLabel('Opening balance (USD)').fill('200');
  await dialog.getByLabel('Exchange rate (₦ per 1 USD)').fill('1500');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Add bank account' }).click();
  await expect(
    page.getByRole('row', { name: /Dollar account/ }).getByText('$200.00'),
  ).toBeVisible();

  // ---- the item is priced in naira; the invoice asks for its dollars
  await page.goto(`/accounting/invoices/new?contactId=${buyer.id}`);
  await page.getByLabel('Customer', { exact: true }).selectOption({ label: 'Global Buyer' });
  await page.getByLabel('Currency', { exact: true }).selectOption('USD');
  await page.getByLabel('Exchange rate (₦ per 1 USD)').fill('1500');
  await page.getByLabel('Description, line 1').fill('Design work');
  await expect(page.getByLabel('Price, line 1')).toHaveValue('100.00');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Save and issue' }).click();
  await expect(page.getByTestId('foreign-owed')).toHaveText('$100.00');
  await expect(page.getByTestId('balance-due')).toHaveText('₦150,000.00');
  await expectAccessible(page);

  // ---- half is paid at a better rate
  await page.getByRole('link', { name: 'Record payment' }).click();
  await page.getByLabel('Exchange rate (₦ per 1 USD)').fill('1600');
  await page.getByLabel('Amount ($)').fill('50');
  await page.getByLabel('Paid into').selectOption({ label: 'Dollar account - USD' });
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Record receipt' }).click();
  await expect(page.getByText('The rate gained you ₦5,000.00')).toBeVisible();

  // ---- the books are brought to the day's rate, then put back
  await page.goto('/accounting/currencies');
  await page.getByRole('button', { name: 'Update to the day' }).click();
  await dialog.getByLabel('₦ per 1 USD').fill('1700');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Update balances' }).click();
  // $50 owed: 85,000 against 75,000. $250 in the bank: 425,000 against 300,000 + 80,000
  await expect(page.getByText('Gain of ₦55,000.00')).toBeVisible();
  await expectAccessible(page);
  const { checks } = await get('/accounting/control-checks');
  expect(checks.filter((c: { agrees: boolean }) => !c.agrees)).toEqual([]);
  await page.getByRole('button', { name: 'Reverse' }).click();
  await dialog.getByLabel('Reason').fill('Wrong rate');
  await dialog.getByRole('button', { name: 'Confirm reversal' }).click();
  await expect(page.getByText('Reversed', { exact: true })).toBeVisible();

  // ---- dollars sold for naira
  await page.goto('/banking/accounts');
  await page.getByRole('button', { name: 'Transfer between accounts' }).click();
  const options = await dialog.getByLabel('From').locator('option').allTextContents();
  const dollar = options.find((o) => o.includes('Dollar'))!;
  const naira = options.find((o) => o !== dollar && !o.startsWith('Choose'))!;
  await dialog.getByLabel('From').selectOption({ label: dollar });
  await dialog.getByLabel('To', { exact: true }).selectOption({ label: naira });
  await dialog.getByLabel('Amount leaving (USD)').fill('100');
  await dialog.getByLabel('Amount arriving (NGN)').fill('158,000');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Move money' }).click();
  await expect(
    page.getByRole('row', { name: /Dollar account/ }).getByText('$150.00'),
  ).toBeVisible();
  await page
    .getByRole('row', { name: /Dollar account/ })
    .getByRole('link', { name: 'Match and reconcile' })
    .click();
  await expect(page.getByTestId('book-balance')).toHaveText('$150.00');

  const invoice = (await get('/accounting/invoices')).invoices[0];
  const paths = {
    balances: '/accounting/currencies',
    banks: '/banking/accounts',
    bank: new URL(page.url()).pathname,
    invoice: `/accounting/invoices/${invoice.id}`,
    'new-invoice': '/accounting/invoices/new',
  };
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const [name, path] of Object.entries(paths)) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expectNoHorizontalScroll(page);
      await page.screenshot({
        path: test.info().outputPath(`${name}-${width}.png`),
        fullPage: true,
      });
    }
  }
});
