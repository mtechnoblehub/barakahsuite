import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

/** A business with 1,000,000 naira in the bank, and a way to call the API as its owner. */
async function business(page: Page, request: APIRequestContext, name: string) {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: name, owner: 'Fati Forms' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const patch = async (path: string, data: object) => {
    const r = await request.patch(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
  };
  const get = async (path: string) => {
    const r = await request.get(`${API}${path}`, { headers: h });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const accounts = (await get('/accounting/chart')).accounts as Array<{ id: string; code: string }>;
  const id = (code: string) => accounts.find((a) => a.code === code)!.id;
  const approve = async (workflowId: string | null) => {
    if (!workflowId) return;
    await post(`/workflow/instances/${workflowId}/submit`, {});
    await post(`/workflow/instances/${workflowId}/approve`, {});
  };
  const journal = await post('/accounting/journals', {
    date: today,
    memo: 'Money the owner put in',
    type: 'J26',
    lines: [
      { accountId: id('1103'), debit: '100000000' },
      { accountId: id('3101'), credit: '100000000' },
    ],
  });
  await approve(journal.workflowId);
  await post(`/accounting/journals/${journal.id}/post`, {});
  return { post, patch, get, id, approve };
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('leases, capital projects, shared costs and revaluations are recorded on the screen', async ({
  page,
  request,
}) => {
  const b = await business(page, request, 'Builders Co');
  for (const name of ['Retail', 'Wholesale']) await b.post('/hr/departments', { name });
  await b.post('/accounting/management/leases', {
    title: 'Shop on Zoo Road',
    lessorName: 'Alhaji Sani',
    commencementDate: today,
    termMonths: 12,
    initialValueKobo: '12000000',
    monthlyPaymentKobo: '1000000',
  });
  await page.goto('/accounting/management');
  const form = page.getByRole('dialog');

  await button(page, 'Pay').click();
  await expect(form.getByRole('button', { name: 'Record payment' })).toBeDisabled();
  await form.getByLabel('Part that reduces the lease owed').fill('10,000');
  await form.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Lease payment recorded')).toBeVisible();
  await button(page, 'Depreciate').click();
  await form.getByLabel('Amount (₦)').fill('10000');
  await form.getByRole('button', { name: 'Post depreciation' }).click();
  await expect(page.getByText('Depreciation posted')).toBeVisible();
  await expect(page.getByRole('cell', { name: '₦110,000.00' })).toHaveCount(2);

  await button(page, 'New project').click();
  await form.getByLabel('What is being built').fill('Cold room');
  await form.getByLabel('Fixed asset account it will belong to').selectOption(b.id('1502'));
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Start project' }).click();
  await button(page, 'Add cost').click();
  await form.getByLabel('Amount (₦)').fill('200000');
  await form.getByLabel('What it was for').fill('Panels and compressor');
  await form.getByRole('button', { name: 'Record cost' }).click();
  await expect(page.getByText('Cost added to the project')).toBeVisible();
  const category = (
    (await b.get('/assets/categories')).categories as Array<{
      id: string;
      assetAccountId: string | null;
    }>
  ).find((c) => c.assetAccountId === b.id('1502'));
  await button(page, 'Finish').click();
  if (category) await form.getByLabel('Asset category').selectOption(category.id);
  await form.getByRole('button', { name: 'Finish and add to assets' }).click();
  await expect(page.getByText('Added to the asset register')).toBeVisible();

  await button(page, 'New way to share a cost').click();
  await form.getByLabel('Name').fill('Rent by floor space');
  await form.getByLabel('Cost account to share').selectOption({ index: 1 });
  await form.getByLabel('Department 1', { exact: true }).selectOption({ label: 'Retail' });
  await form.getByLabel('Share 1 (%)').fill('60');
  await form.getByLabel('Department 2', { exact: true }).selectOption({ label: 'Wholesale' });
  await form.getByLabel('Share 2 (%)').fill('30');
  await expect(form.getByRole('button', { name: 'Save' })).toBeDisabled();
  await form.getByLabel('Share 2 (%)').fill('40');
  await form.getByRole('button', { name: 'Save' }).click();
  await button(page, 'Share an amount').click();
  await form.getByLabel('Amount to share').fill('5000');
  await form.getByRole('button', { name: 'Share the cost' }).click();
  await expect(page.getByText('Cost shared between the departments')).toBeVisible();

  await button(page, 'Revalue an asset').click();
  const asset = form.getByLabel('Asset', { exact: true });
  await asset.selectOption({
    label: await asset.locator('option', { hasText: 'Cold room' }).innerText(),
  });
  await form.getByLabel('Months of use left').fill('100');
  await form.getByLabel('Change in value').fill('50000');
  await form.getByLabel('Valued by').fill('Kano Valuers');
  await form.getByLabel('How it was valued').fill('Market price');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(page.getByText('New value recorded')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Kano Valuers' })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole('link', { name: 'See the asset' }).click();
  await expect(page.getByText('Cold room').first()).toBeVisible();
  await expect(page.getByText('Added by revaluation')).toBeVisible();
  await expect(page.getByText('₦250,000.00').first()).toBeVisible();

  // the valuation was a mistake: undone from its entry, and the asset is worth what it was
  await page.goto('/accounting/management');
  const row = page.getByRole('row', { name: /Kano Valuers/ });
  await row.getByRole('link').click();
  await button(page, 'Reverse this entry').click();
  await form.getByLabel('Why is it being reversed?').fill('Wrong valuation report');
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Reverse', exact: true }).click();
  await expect(page.getByText('This entry has been reversed.')).toBeVisible();
  await page.goto('/accounting/management');
  await expect(row.getByText('Reversed')).toBeVisible();
  await page.getByRole('link', { name: 'See the asset' }).click();
  await expect(page.getByText('Net book value')).toBeVisible();
  await expect(page.getByText('Added by revaluation')).toHaveCount(0);
});

test('expected cash, a signed-off report and extra cash in a till are shown on the screen', async ({
  page,
  request,
}) => {
  const b = await business(page, request, 'Corner Shop');
  await page.goto('/accounting/management');
  const steps = page.getByRole('region', { name: 'Expected cash' });
  await expect(steps.getByRole('row', { name: /90 days/ })).toContainText('₦1,000,000.00');
  await page.getByLabel('From', { exact: true }).fill('2020-01-01');
  await page.getByLabel('To', { exact: true }).fill('2020-12-31');
  await expect(steps.getByRole('row', { name: /90 days/ })).toContainText('₦0.00');
  await expectAccessible(page);

  for (const statementType of ['balance_sheet', 'oci'])
    await b.post('/accounting/v2-extras/snapshots', {
      statementType,
      periodLabel: `Year (${statementType})`,
      fromDate: `${today.slice(0, 4)}-01-01`,
      asOfDate: today,
    });
  await page.goto('/accounting/standards');
  await button(page, 'Signed-off reports').click();
  const form = page.getByRole('dialog');
  const report = (type: string) => page.getByRole('row', { name: new RegExp(`\\(${type}\\)`) });
  await report('balance_sheet').getByRole('button', { name: /^Open/ }).click();
  await expect(form.getByText('Balanced')).toBeVisible();
  await expect(form.getByText('₦1,000,000.00').first()).toBeVisible();
  await expectAccessible(page);
  await page.keyboard.press('Escape');
  await report('oci').getByRole('button', { name: /^Open/ }).click();
  await expect(form.getByText('Total income for the period')).toBeVisible();
  await page.keyboard.press('Escape');

  const till = await b.post('/accounting/till', { openingFloat: '0' });
  await b.post(`/accounting/till/${till.id}/close`, { counted: '150000', note: 'Counted twice' });
  await b.post(`/accounting/till/${till.id}/decide`, { decision: 'approved' });
  await page.goto('/accounting/till');
  await expect(page.getByText('Extra cash not explained yet')).toBeVisible();
  await page.getByRole('button', { name: /^Explain the extra cash/ }).click();
  await form.getByLabel('Where it belongs').selectOption(b.id('4101'));
  await form.getByLabel('What happened').fill('A sale that was not rung up');
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Move it' }).click();
  await expect(page.getByText('Extra cash explained')).toBeVisible();
  await expect(page.getByText('Extra cash not explained yet')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 800 });
  await expectNoHorizontalScroll(page);
});

test('investment pools and investor accounts are run from the screen', async ({
  page,
  request,
}) => {
  const b = await business(page, request, 'Amana Capital');
  await b.patch('/org/settings', { accountingFramework: 'aaoifi' });
  await page.goto('/halal-finance/institutional');
  const form = page.getByRole('dialog');
  for (const name of ['Trade pool', 'Property pool']) {
    await button(page, 'New pool').click();
    await form.getByLabel('Pool name').fill(name);
    await form.getByLabel('Account its investments are kept in').selectOption({ index: 3 });
    await form.getByLabel('Shariah approval reference').fill('SSB-1');
    await form.getByRole('button', { name: 'Create pool' }).click();
    await expect(form).toHaveCount(0);
  }
  const pool = page.getByRole('row', { name: /Trade pool/ });
  await pool.getByRole('button', { name: 'Money in or out' }).click();
  await form.getByLabel('Amount (₦)').fill('1000');
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(pool.getByText('₦1,000.00')).toBeVisible();

  // more than the pool holds is refused, in naira
  await button(page, 'Move between pools').click();
  await form.getByLabel('From').selectOption({
    label: await form.getByLabel('From').locator('option', { hasText: 'Trade' }).innerText(),
  });
  await form.getByLabel('To', { exact: true }).selectOption({
    label: await form
      .getByLabel('To', { exact: true })
      .locator('option', { hasText: 'Property' })
      .innerText(),
  });
  await form.getByLabel('Amount (₦)').fill('2000');
  await form.getByLabel('How the amount was valued').fill('Book value');
  await form.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByText('Trade pool holds only ₦1,000.00')).toBeVisible();
  await form.getByLabel('Amount (₦)').fill('400');
  await form.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(pool.getByText('₦600.00')).toBeVisible();

  await button(page, 'New investor account').click();
  await form.getByLabel('Investor', { exact: true }).fill('Hajiya Amina');
  await form.getByLabel('share of profit').fill('40');
  await form.getByLabel('Shariah approval reference').fill('SSB-2');
  await form.getByRole('button', { name: 'Open account' }).click();
  const investor = page.getByRole('row', { name: /Hajiya Amina/ });
  await investor.getByRole('button', { name: 'Money in or out' }).click();
  await form.getByLabel('Amount (₦)').fill('5000');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(investor.getByText('₦5,000.00')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  await expectNoHorizontalScroll(page);
});

test('petty cash, tax filings, e-invoices and a supplier advance can be finished on the screen', async ({
  page,
  request,
}) => {
  const b = await business(page, request, 'Finishers Co');
  const form = page.getByRole('dialog');

  const fund = await b.post('/accounting/petty-cash/funds', {
    name: 'Shop float',
    floatLimitKobo: '5000000',
  });
  await b.post(`/accounting/petty-cash/funds/${fund.id}/vouchers`, {
    kind: 'fund',
    date: today,
    description: 'First float',
    amountKobo: '5000000',
  });
  await page.goto('/accounting/petty-cash');
  await button(page, 'Edit').click();
  await form.getByLabel('Limit for one voucher').fill('5000');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Petty cash fund saved')).toBeVisible();
  await button(page, 'Reverse').click();
  await form.getByLabel('Reason').fill('Wrong amount');
  await form.getByRole('button', { name: 'Reverse' }).click();
  await expect(page.getByRole('cell', { name: 'reversed' })).toBeVisible();

  await b.post('/accounting/tax-compliance/filings', {
    taxType: 'cit',
    periodLabel: 'FY2026',
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    dueDate: '2027-06-30',
    accountingProfitKobo: '1000000',
    rateBp: 3000,
  });
  await page.goto('/accounting/tax-compliance');
  await button(page, 'Mark as filed').click();
  await form.getByLabel('Reference from the tax authority').fill('NRS-778');
  await form.getByRole('button', { name: 'Mark as filed' }).click();
  await expect(page.getByText('Ref: NRS-778')).toBeVisible();

  const customer = await b.post('/accounting/contacts', {
    name: 'Musa Traders',
    isCustomer: true,
    isSupplier: true,
  });
  const invoice = await b.post('/accounting/invoices', {
    contactId: customer.id,
    issueDate: today,
    dueDate: today,
    lines: [{ description: 'Rice', quantity: '1', unitPrice: '1000000', taxRateBp: 750 }],
  });
  await b.post(`/accounting/invoices/${invoice.id}/issue`, {});
  await button(page, 'Prepare an e-invoice').click();
  await form.getByLabel('Invoice', { exact: true }).selectOption({ index: 1 });
  await form.getByRole('button', { name: 'Prepare', exact: true }).click();
  await expect(page.getByText(/tax identification number in Company settings/)).toBeVisible();
  await b.patch('/org/settings', { companyTaxId: '12345678-0001' });
  await form.getByRole('button', { name: 'Prepare', exact: true }).click();
  await expect(page.getByText(/Add your NRS e-invoice details first/)).toBeVisible();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await button(page, 'NRS details').click();
  await form.getByLabel('Business ID').fill('1c6eaf77-d0bd-455c-9c5c-500a3f1dbfb2');
  await form.getByLabel('Service ID').fill('6AF0BD');
  await form.getByLabel('Town or city').fill('Lagos');
  await form.getByLabel('Usual product code').fill('1006.30');
  await form.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('NRS details saved')).toBeVisible();
  await b.patch('/org/profile', {
    address: '1 Broad Street, Lagos',
    phone: '08030000000',
    email: 'books@finishers.example',
  });
  await button(page, 'Prepare an e-invoice').click();
  await form.getByLabel('Invoice', { exact: true }).selectOption({ index: 1 });
  await form.getByRole('button', { name: 'Prepare', exact: true }).click();
  await expect(page.getByText('E-invoice prepared', { exact: true })).toBeVisible();
  await button(page, 'Record answer').click();
  await form.getByLabel('Answer').selectOption('rejected');
  await form.getByLabel('Reason given').fill('Buyer number is missing');
  await form.getByRole('button', { name: 'Save answer' }).click();
  await expect(page.getByText('Buyer number is missing')).toBeVisible();
  // prepared again under the same number, and sent this time
  await button(page, 'Prepare an e-invoice').click();
  await form.getByLabel('Invoice', { exact: true }).selectOption({ index: 1 });
  await form.getByRole('button', { name: 'Prepare', exact: true }).click();
  await button(page, 'Send to NRS').click();
  await expect(page.getByText('NRS accepted it')).toBeVisible();
  await expect(page.getByText(/Ref: TEST-/)).toBeVisible();
  await expectAccessible(page);

  // an advance to a supplier, used on a bill that came later
  const payment = await b.post('/accounting/supplier-payments', {
    contactId: customer.id,
    paymentDate: today,
    method: 'bank_transfer',
    amount: '1000000',
  });
  await b.approve((await b.get(`/accounting/supplier-payments/${payment.id}`)).workflowId);
  await page.goto(`/accounting/supplier-payments/${payment.id}`);
  await page.getByRole('button', { name: 'Make payment' }).click();
  await expect(page.getByText(/There are no unpaid bills for Musa Traders/)).toBeVisible();
  const bill = await b.post('/accounting/bills', {
    contactId: customer.id,
    billDate: today,
    dueDate: today,
    lines: [
      {
        description: 'Delivery',
        accountId: (await b.get('/accounting/expense-categories')).categories[0].id,
        quantity: '1',
        unitPrice: '400000',
        taxRateBp: 0,
      },
    ],
  });
  await b.post(`/accounting/bills/${bill.id}/post`, {});
  await page.reload();
  await page.getByLabel('Bill', { exact: true }).selectOption({ index: 1 });
  await expect(page.getByLabel('Amount (₦)', { exact: true }).first()).toHaveValue('4,000.00');
  await button(page, 'Apply').click();
  await expect(page.getByText('Applied to the bill')).toBeVisible();
  await page.goto(`/accounting/bills/${bill.id}`);
  await expect(page.getByTestId('unpaid')).toHaveText('₦0.00');
});
