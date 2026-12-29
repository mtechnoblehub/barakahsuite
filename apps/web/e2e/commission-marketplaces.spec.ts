import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('commission is worked out and paid, and marketplace orders are paid out', async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  const owner = await signUpAndLogIn(page, { business: 'Selling Co', owner: 'Sani Seller' });
  const h = await apiLogin(request, owner);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  const post = async (path: string, data: object = {}) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  const get = async (path: string) =>
    (await (await request.get(`${API}${path}`, { headers: h })).json()) as Record<string, any>;
  const buyer = await post('/accounting/contacts', { name: 'Bala Buyer' });
  await post('/accounting/contacts', { name: 'Shoe Maker', isSupplier: true });
  const seller = (await get('/accounting/sales-people')).people[0];
  const dialog = page.getByRole('dialog');

  // ---- commission: a rate, a sale, approval, then payment
  await page.goto('/accounting/commission');
  await page.getByRole('button', { name: 'Add a rate' }).click();
  await dialog.getByLabel('Rate (%)').fill('5');
  await dialog.getByLabel('For invoices from').fill(`${today.slice(0, 4)}-01-01`);
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Add rate' }).click();
  await expect(page.getByRole('listitem').getByText('Everyone who makes sales')).toBeVisible();
  const draft = await post('/accounting/invoices', {
    contactId: buyer.id,
    issueDate: today,
    salesPersonId: seller.id,
    lines: [{ description: 'Goods', quantity: '1', unitPrice: '10000000', taxRateBp: 0 }],
  });
  await post(`/accounting/invoices/${draft.id}/issue`);
  await page.reload();
  await expect(page.getByText('Total ₦5,000.00')).toBeVisible();
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await expect(page.getByRole('heading', { name: /COM-.* is waiting for approval/ })).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: `Pay ${seller.name}` }).click();
  await dialog.getByLabel('Amount (₦)').fill('2,000');
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText(`${seller.name} has been paid`)).toBeVisible();
  await expect(
    page.getByRole('row', { name: new RegExp(seller.name) }).getByText('₦3,000.00'),
  ).toBeVisible();
  await expectAccessible(page);

  // ---- a marketplace: our goods, someone else's goods, a likely duplicate, then a payout
  await page.goto('/accounting/marketplaces');
  await page.getByRole('button', { name: 'Add a marketplace' }).click();
  await dialog.getByLabel('Name').fill('Jumia');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Record an order' }).click();
  await page.getByLabel('Order number').fill('J-100');
  await page.getByLabel('Item, line 1').fill('Kettle');
  await page.getByLabel('Price, line 1').fill('100,000');
  await page.getByLabel('VAT, line 1').uncheck();
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Record order' }).click();
  // the invoice above was for the same amount today
  await page.getByRole('button', { name: 'It is a different sale' }).click();
  await expect(page.getByRole('row', { name: /J-100/ })).toBeVisible();

  await page.getByRole('button', { name: 'Record an order' }).click();
  await page.getByLabel('Order number').fill('J-101');
  await page.getByLabel('Whose goods').selectOption('agent');
  await page.getByLabel('Owner of the goods').selectOption({ label: 'Shoe Maker' });
  await page.getByLabel('What was sold').fill('Shoes');
  await page.getByLabel('Price the buyer paid (₦)').fill('20,000');
  await page.getByLabel('Your commission (₦)', { exact: true }).fill('3,000');
  await page.getByRole('button', { name: 'Record order' }).click();
  await expect(page.getByRole('row', { name: /J-101/ })).toBeVisible();

  await page.getByRole('button', { name: 'Record payout' }).click();
  await dialog.getByLabel('Amount received (₦)').fill('110,000');
  await dialog.getByLabel('Kept for delivery (₦)').fill('4,000');
  await expect(dialog.getByText('Commission: ₦6,000.00.')).toBeVisible();
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Record payout' }).click();
  await expect(page.getByText(/MKP-/)).toBeVisible();
  await page.getByRole('button', { name: 'Pay Shoe Maker' }).click();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Shoe Maker has been paid')).toBeVisible();
  await page.getByRole('button', { name: 'Returned, order J-100' }).click();
  await dialog.getByLabel('Reason').fill('Arrived broken');
  await dialog.getByRole('button', { name: 'Record return' }).click();
  await expect(
    page.getByRole('row', { name: /J-100/ }).getByText('Returned').first(),
  ).toBeVisible();
  await expectAccessible(page);

  const { checks } = await get('/accounting/control-checks');
  expect(checks.filter((c: { agrees: boolean }) => !c.agrees)).toEqual([]);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['commission', 'marketplaces']) {
      await page.goto(`/accounting/${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await expectNoHorizontalScroll(page);
      await page.screenshot({
        path: test.info().outputPath(`${path}-${width}.png`),
        fullPage: true,
      });
    }
  }
});
