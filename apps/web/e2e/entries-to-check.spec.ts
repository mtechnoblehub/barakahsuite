import { expect, type Page, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

const DESK = { width: 1280, height: 900 };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

async function fits(page: Page, name: string) {
  await expectAccessible(page);
  await page.screenshot({ path: `e2e/.tmp/${name}.png`, fullPage: true });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
  }
  await page.screenshot({ path: `e2e/.tmp/${name}-phone.png`, fullPage: true });
  await page.setViewportSize(DESK);
}

test('a sale recorded as capital is caught, and a bank line is put right', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESK);
  const owner = await signUpAndLogIn(page, { business: 'Second Look', owner: 'Rabi Review' });
  const h = await apiLogin(request, owner);
  const get = async (path: string) =>
    (await (await request.get(`${API}${path}`, { headers: h })).json()) as any;
  const post = async (path: string, data: unknown = {}) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  const accounts = (await get('/accounting/chart')).accounts as Array<{ id: string; code: string }>;
  const id = (code: string) => accounts.find((a) => a.code === code)!.id;

  // an unpaid invoice, and a bank line of the same amount recorded as capital
  const buyer = await post('/accounting/contacts', { name: 'Kano Stores' });
  const inv = await post('/accounting/invoices', {
    contactId: buyer.id,
    issueDate: today(),
    lines: [{ description: 'Rice', quantity: '1', unitPrice: '8000000', taxRateBp: 0 }],
  });
  const issued = await post(`/accounting/invoices/${inv.id}/issue`);
  const bank = await post('/accounting/bank-accounts', { name: 'Jaiz Main' });
  await post(`/accounting/bank-accounts/${bank.id}/statements`, {
    rows: [
      { date: today(), description: 'Transfer from Kano Stores', amount: '8000000' },
      { date: today(), description: 'Owner top up', amount: '2500000' },
    ],
  });
  for (const l of (await get(`/accounting/bank-accounts/${bank.id}/statement-lines`)).lines)
    await post(`/accounting/statement-lines/${l.id}/book`, { accountId: id('3101') });

  await page.goto('/accounting/reconciliation');
  await expect(page.getByRole('heading', { name: 'Entries to check' })).toBeVisible();
  const wrong = page.getByRole('row', { name: /80,000\.00/ }).filter({ hasText: 'capital' });
  await expect(wrong).toContainText(`Same amount as unpaid ${issued.number}`);
  await fits(page, 'entries-to-check');

  // the owner's own money is right
  const right = page.getByRole('row', { name: /25,000\.00/ });
  await right.getByRole('button', { name: /is right/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Note (optional)').fill('My own money');
  await fits(page, 'entries-to-check-confirm');
  await dialog.getByRole('button', { name: 'Yes, it is right' }).click();
  await expect(right).toHaveCount(0);

  // the customer's money is not: reversed, approved, posted
  await wrong.getByRole('link', { name: /^Entry/ }).click();
  await page.getByRole('button', { name: 'Reverse this entry' }).click();
  await expect(dialog).toContainText('free to be recorded again');
  await dialog.getByLabel('Why is it being reversed?').fill('A customer paid this');
  await dialog.getByRole('button', { name: 'Start the reversal' }).click();
  await expect(page).toHaveURL(/\/accounting\/journals\/[0-9a-f-]{36}/);
  const journalId = page.url().split('/').pop()!;
  const j = await get(`/accounting/journals/${journalId}`);
  await post(`/workflow/instances/${j.workflowId}/submit`);
  await post(`/workflow/instances/${j.workflowId}/approve`);
  await post(`/accounting/journals/${journalId}/post`);

  await page.goto('/accounting/reconciliation');
  await expect(page.getByRole('heading', { name: 'Reconciliation' })).toBeVisible();
  await expect(page.getByText('Everything agrees')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Entries to check' })).toHaveCount(0);
  const left = (await get(`/accounting/bank-accounts/${bank.id}/statement-lines?status=unmatched`))
    .lines;
  expect(left.map((l: any) => l.description)).toEqual(['Transfer from Kano Stores']);
});
