import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

// What the accounting framework asks of every entry: who, what for, in which currency, with what evidence.
test('a journal carries its department, currency and evidence, and every screen shows it', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const owner = await signUpAndLogIn(page, { business: 'Fields Co', owner: 'Farida Fields' });
  const h = await apiLogin(request, owner);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  const post = async (path: string, data: object = {}) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  await post('/hr/departments', { name: 'Night team' });

  await page.goto('/settings/company');
  await page.getByRole('button', { name: 'Require evidence' }).click();
  await expect(page.getByText('Evidence is now required')).toBeVisible();

  // ---- a journal in dollars, for one department
  await page.goto('/accounting/journals/new');
  await page.getByLabel('Description').fill('Hosting bill paid in dollars');
  await page.getByLabel('Currency', { exact: true }).selectOption('USD');
  await page.getByLabel('Naira for 1 USD').fill('1,550.25');
  const cost = page.getByLabel('Account, line 1').locator('option', { hasText: /^6101 / });
  await page.getByLabel('Account, line 1').selectOption((await cost.getAttribute('value'))!);
  const bank = page.getByLabel('Account, line 2').locator('option', { hasText: /^1103 / });
  await page.getByLabel('Account, line 2').selectOption((await bank.getAttribute('value'))!);
  await page.getByLabel('Debit, line 1').fill('100');
  await page.getByLabel('Credit, line 2').fill('100');
  await expect(page.getByText('The journal comes to ₦155,025.00.')).toBeVisible();
  await page.getByRole('button', { name: 'Details, line 1' }).click();
  await page.getByLabel('Department').selectOption({ label: 'Night team' });
  await page.getByLabel('Note').fill('December hosting');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Your company asks for evidence on every journal.')).toBeVisible();
  await expect(page.getByText('Night team')).toBeVisible();
  await expect(page.getByText('USD 100.00').first()).toBeVisible();

  // ---- the evidence, then approval and posting
  await page.locator('input[type="file"]').setInputFiles({
    name: 'hosting.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'),
  });
  await expect(page.getByText('hosting.pdf')).toBeVisible();
  const id = page.url().split('/').pop()!;
  const j = (await (
    await request.get(`${API}/accounting/journals/${id}`, { headers: h })
  ).json()) as { workflowId: string };
  await post(`/workflow/instances/${j.workflowId}/submit`);
  await post(`/workflow/instances/${j.workflowId}/approve`);
  await page.reload();
  await page.getByRole('button', { name: 'Post to the books' }).click();
  await page.getByRole('link', { name: 'View entry' }).click();
  await expect(page.getByText('Came from')).toBeVisible();
  await expect(page.getByRole('link', { name: /^JE-/ })).toBeVisible();
  await expect(page.getByText(/Farida Fields/).first()).toBeVisible();
  await expect(page.getByText('USD 100.00 at ₦1550.25').first()).toBeVisible();
  await expectAccessible(page);

  // ---- found by amount in the register, and cut to one department in the reports
  await page.goto('/accounting/journal-entries');
  await page.getByLabel('Amount from (₦)').fill('200,000');
  await expect(page.getByText('No entries match')).toBeVisible();
  await page.getByLabel('Amount from (₦)').fill('100,000');
  await expect(page.getByRole('cell', { name: /Hosting bill/ })).toBeVisible();
  await expectAccessible(page);
  await page.goto('/accounting/reports?r=general-ledger');
  await page.getByLabel('Department').selectOption({ label: 'Night team' });
  await expect(page.getByText('Only Department: Night team.')).toBeVisible();
  await expect(page.getByText('Closing balance').first()).toBeVisible();
  await expectAccessible(page);
  await page.goto('/accounting/reports?r=trial-balance');
  await expect(page.getByRole('cell', { name: /Expense$/ }).first()).toBeVisible();

  // ---- what an account will take, a dated tax rate, and a Waqf deed
  await page.goto('/accounting/chart');
  await expect(page.getByRole('columnheader', { name: 'Normal balance' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'New account' }).click();
  await page.getByLabel('Account code').fill('6995');
  await page.getByLabel('Account name').fill('Dollar costs');
  await page.getByLabel('Kind').selectOption('expense');
  await page.getByText('What it will take (optional)').click();
  await page.getByLabel('Currency', { exact: true }).selectOption('USD');
  await page.getByLabel('First day in use').fill(today);
  await page.getByRole('button', { name: 'Add account' }).click();
  await expect(page.getByText(/^Only USD · From/)).toBeVisible();
  await expectAccessible(page);

  await page.goto('/accounting/tax');
  await page
    .getByRole('button', { name: /^Dates of / })
    .first()
    .click();
  await page.getByLabel('Last day').fill('2027-12-31');
  await page.getByRole('button', { name: 'Save dates' }).click();
  await expect(page.getByText(/^Until .*2027/)).toBeVisible();

  await page.goto('/halal-finance/waqf');
  await page.getByRole('button', { name: 'Add Waqf Asset' }).click();
  await page.getByLabel('Asset code').fill('WQF-1');
  await page.getByLabel('Asset name').fill('Shop at Kasuwa');
  await page.getByLabel('Capital value').fill('100000');
  await page.getByLabel('Endowment purpose').fill('Rent for orphans');
  await page.getByLabel('Deed reference (optional)').fill('DEED/14');
  await page.getByLabel('Named beneficiaries (optional)').fill('Orphans home, 60%\nMosque');
  await page.getByRole('button', { name: 'Save asset' }).click();
  await expect(page.getByText('For Orphans home, 60%; Mosque')).toBeVisible();

  // ---- a bank line nobody can explain
  const { bankAccounts } = (await (
    await request.get(`${API}/accounting/bank-accounts`, { headers: h })
  ).json()) as { bankAccounts: Array<{ id: string }> };
  const old = new Date(Date.parse(today) - 3 * 86_400_000).toISOString().slice(0, 10);
  await post(`/accounting/bank-accounts/${bankAccounts[0]!.id}/statements`, {
    csv: `Date,Description,Amount\n${old},Strange money,150.00\n`,
    fileName: 's.csv',
  });
  await page.goto(`/banking/accounts/${bankAccounts[0]!.id}`);
  await expect(page.getByText('Waiting 3 days')).toBeVisible();
  await page.getByRole('button', { name: 'Find match' }).click();
  await page.getByLabel('Who is finding out?').selectOption({ label: 'Farida Fields' });
  await page.getByLabel('Note').fill('Asked the bank');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('With Farida Fields: Asked the bank')).toBeVisible();
  await expectAccessible(page);

  // ---- and all of it on the smallest phone
  await page.setViewportSize({ width: 320, height: 640 });
  for (const path of [
    '/accounting/journals/new',
    `/accounting/journals/${id}`,
    '/accounting/journal-entries',
    '/accounting/reports?r=general-ledger',
    '/accounting/chart',
    '/accounting/tax',
    '/halal-finance/waqf',
    `/banking/accounts/${bankAccounts[0]!.id}`,
  ]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: `e2e/.tmp/p8-${path.replace(/[^a-z]+/gi, '-').slice(1, 30)}.png`,
    });
  }
});
