import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format();

test('an owner puts money in and takes some out, and a dividend is declared and paid', async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Owner Co', owner: 'Umar Owner' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  // some profit to share
  const buyer = await post('/accounting/contacts', { name: 'Buyer' });
  const sale = await post('/accounting/invoices', {
    contactId: buyer.id,
    issueDate: today(),
    lines: [{ description: 'Work', quantity: '1', unitPrice: '100000000' }],
  });
  await post(`/accounting/invoices/${sale.id}/issue`, {});

  await page.goto('/accounting/owner-money');
  await expect(page.getByText('Nothing recorded here yet')).toBeVisible();
  const form = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Put money in' }).click();
  await form.getByLabel('Amount (₦)').fill('500,000');
  await form.getByLabel(/^Who put it in/).fill('Umar');
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Record money in' }).click();
  await expect(page.getByText('Money in recorded')).toBeVisible();

  await page.getByRole('button', { name: 'Take money out' }).click();
  await form.getByLabel('Amount (₦)').fill('100,000');
  await form.getByLabel('How it was paid').selectOption('cash');
  await expect(form.getByLabel('Paid from')).toHaveCount(0);
  await form.getByRole('button', { name: 'Record money out' }).click();
  await expect(page.getByText('Money out recorded')).toBeVisible();

  await page.getByRole('button', { name: 'Declare a dividend' }).click();
  await form.getByLabel('Total dividend (₦)').fill('300,000');
  await form.getByRole('button', { name: 'Declare dividend' }).click();
  await expect(page.getByText('₦300,000.00 still to pay')).toBeVisible();
  await page.getByRole('button', { name: /^Pay OWN-/ }).click();
  await expect(form.getByLabel('Amount before tax (₦)')).toHaveValue('300,000.00');
  await form.getByLabel(/^Withholding tax kept back/).fill('30,000');
  await form.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('₦30,000.00 withholding tax kept back')).toBeVisible();
  await expect(page.getByText(/still to pay$/)).toHaveCount(0);
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/owner-money.png`, fullPage: true });
  await page.setViewportSize({ width: 375, height: 800 });
  await expectNoHorizontalScroll(page);
});

test('a tax refund is recorded beside the tax payments', async ({ page, request }) => {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Refund Co', owner: 'Rabi Refund' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const chart = await (await request.get(`${API}/accounting/chart`, { headers: h })).json();
  const cost = chart.accounts.find(
    (a: { type: string; isGroup: boolean; isActive: boolean }) =>
      a.type === 'expense' && !a.isGroup && a.isActive,
  );
  const supplier = await post('/accounting/contacts', {
    name: 'Fuel Ltd',
    isSupplier: true,
    isCustomer: false,
  });
  const bill = await post('/accounting/bills', {
    contactId: supplier.id,
    billDate: today(),
    lines: [
      {
        description: 'Fuel',
        quantity: '1',
        unitPrice: '4000000',
        taxRateBp: 750,
        accountId: cost.id,
      },
    ],
  });
  await post(`/accounting/bills/${bill.id}/post`, {});

  await page.goto('/accounting/tax');
  await expect(page.getByRole('heading', { name: 'Tax rates & payments' })).toBeVisible();
  await page.getByRole('button', { name: 'Record tax refund' }).click();
  const form = page.getByRole('dialog');
  await expect(form.getByLabel('What was refunded')).toContainText('₦3,000.00 available');
  await form.getByLabel('Amount received (₦)').fill('3,000');
  await form.getByRole('button', { name: 'Record refund' }).click();
  await expect(page.getByRole('cell', { name: 'TRF-00001', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record tax refund' })).toHaveCount(0);
  await expectAccessible(page);
  if (process.env.SHOTS)
    await page.screenshot({ path: `${process.env.SHOTS}/tax-refund.png`, fullPage: true });
});
