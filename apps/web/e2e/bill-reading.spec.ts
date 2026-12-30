import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('a bill is filled in from a document, checked by a person and saved with the document', async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Paper Trail', owner: 'Ada Reader' });
  const h = await apiLogin(request, owner);
  const made = await request.post(`${API}/accounting/contacts`, {
    headers: h,
    data: { name: 'Sample Supplies', isSupplier: true, isCustomer: false },
  });
  expect(made.ok()).toBe(true);
  const chooser = page.getByLabel('Choose a photo or PDF of the bill');

  // nothing is offered until the company turns it on, after being told where the document goes
  await page.goto('/accounting/bills/new');
  await expect(page.getByLabel('Supplier', { exact: true })).toBeVisible();
  await expect(chooser).toHaveCount(0);
  await page.goto('/settings/company');
  await page
    .getByRole('heading', { name: 'Read bills with AI' })
    .locator('xpath=ancestor::section[1]|ancestor::div[contains(@class,"card")][1]')
    .last()
    .getByRole('button', { name: 'Turn on' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('sent to Anthropic');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('Reading bills with AI is on')).toBeVisible();

  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
  const file = (over: object) => ({
    name: 'supplier-bill.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(`%PDF-1.4\n${JSON.stringify(over)}`),
  });
  await page.goto('/accounting/bills/new');

  // amounts in a currency this business does not use are never taken for naira
  await chooser.setInputFiles(file({ currency: 'ZMW', billDate: today }));
  await expect(page.getByText(/not set up for ZMW/)).toBeVisible();
  await expect(page.getByLabel('Price, line 1')).toHaveValue('');

  await chooser.setInputFiles(file({ billDate: today }));
  await expect(page.getByText('Filled in from supplier-bill.pdf.')).toBeVisible();
  await expect(page.getByLabel('Supplier', { exact: true })).not.toHaveValue('');
  await expect(page.getByLabel('Supplier’s invoice number')).toHaveValue('INV-001');
  await expect(page.getByLabel('Quantity, line 1')).toHaveValue('2');
  await expect(page.getByLabel('Price, line 1')).toHaveValue('5,000.00');
  await expect(page.getByText('₦10,750.00')).toBeVisible();
  await expectAccessible(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: 'e2e/.tmp/bill-reading-phone.png', fullPage: true });

  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page.getByText('From supplier-bill.pdf, then checked')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download supplier-bill.pdf' })).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
});
