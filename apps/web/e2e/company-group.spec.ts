import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  logOut,
  signUpAndLogIn,
} from './helpers';

test('a company adds one it owns and sees both together', async ({ page, request }) => {
  test.setTimeout(240_000);
  page.setDefaultTimeout(15_000);
  const dialog = page.getByRole('dialog');
  const sell = async (email: string, name: string, unitPrice: string) => {
    const headers = await apiLogin(request, email);
    const post = async (path: string, data: object = {}) => {
      const r = await request.post(`${API}${path}`, { headers, data });
      expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
      return (await r.json()) as { id: string };
    };
    const c = await post('/accounting/contacts', { name });
    const i = await post('/accounting/invoices', {
      contactId: c.id,
      issueDate: new Date(Date.now() + 3_600_000).toISOString().slice(0, 10),
      lines: [{ description: 'Service', quantity: '1', unitPrice, taxRateBp: 0 }],
    });
    await post(`/accounting/invoices/${i.id}/issue`);
  };

  // ---- the owned company makes a code
  const child = await signUpAndLogIn(page, { business: 'Kano Branch Ltd', owner: 'Sani Child' });
  await sell(child, 'Outside Buyer', '200000');
  await page.goto('/accounting/group');
  await page.getByRole('button', { name: /Share this company/ }).click();
  const code = await dialog.getByLabel('Code').inputValue();
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await logOut(page);

  // ---- the main company enters it
  const parent = await signUpAndLogIn(page, { business: 'Holding Ltd', owner: 'Hauwa Parent' });
  await sell(parent, 'Kano Branch', '500000');
  await page.goto('/accounting/group');
  await page.getByRole('button', { name: 'Add a company' }).click();
  await dialog.getByLabel('Code from the other company').fill(code);
  await dialog.getByLabel('How much of it you own (%)').fill('80');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Add company' }).click();
  await expect(page.getByText('80% owned')).toBeVisible();
  await expect(page.getByTestId('net-profit')).toHaveText('₦7,000.00');

  // ---- its own customer is the other company, which has not recorded the bill
  await page.getByRole('button', { name: 'Link a contact' }).click();
  await dialog.getByLabel('Customer or supplier').selectOption({ label: 'Kano Branch' });
  await dialog.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(page.getByText(/do not agree on what they owe each other/)).toBeVisible();
  await expect(page.getByText(/The difference is ₦5,000.00/)).toBeVisible();
  await expectAccessible(page);
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export Excel' }).click();
  expect((await file).suggestedFilename()).toMatch(/^group-profit-and-loss.*\.xlsx$/);

  // ---- an amount taken out by hand, approved by the only person there is
  await page.getByRole('button', { name: 'Take out an amount' }).click();
  await dialog.getByLabel('Reason').fill('Profit still in stock');
  for (const [i, side] of ['debit', 'credit'].entries()) {
    await dialog.getByLabel(`Company, line ${i + 1}`).selectOption({ label: 'Holding Ltd' });
    await dialog.getByLabel(`Account, line ${i + 1}`).selectOption({ index: 1 });
    await dialog.getByLabel(`Side, line ${i + 1}`).selectOption(side);
    await dialog.getByLabel(`Amount, line ${i + 1} (₦)`).fill('100');
  }
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByRole('button', { name: /^Approve ELM-/ }).click();
  await expect(page.getByText('Counts', { exact: true })).toBeVisible();

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/accounting/group');
    await expect(page.getByTestId('net-profit')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: test.info().outputPath(`group-${width}.png`), fullPage: true });
  }

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/accounting/group');
  await page.getByRole('button', { name: 'Remove Kano Branch Ltd' }).click();
  await dialog.getByRole('button', { name: 'Remove company' }).click();
  await expect(page.getByText('No other companies yet')).toBeVisible();
});
