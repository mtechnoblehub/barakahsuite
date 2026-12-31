import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

// Bad debts, retention, disputes, debit notes, recurring documents, landed costs and the till.
test('money held back, lost, disputed, charged again or repeated is handled on screen', async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  const owner = await signUpAndLogIn(page, { business: 'Features Co', owner: 'Funmi Feature' });
  const h = await apiLogin(request, owner);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
  const post = async (path: string, data: object = {}) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  const get = async (path: string) =>
    (await (await request.get(`${API}${path}`, { headers: h })).json()) as Record<string, any>;
  const customer = await post('/accounting/contacts', { name: 'Bello Builders' });
  const supplier = await post('/accounting/contacts', {
    name: 'Kano Freight',
    isSupplier: true,
    isCustomer: false,
  });
  const item = await post('/accounting/items', {
    name: 'Cement',
    unit: 'bag',
    unitPrice: '900000',
    costPrice: '500000',
    taxRateBp: 0,
    trackStock: true,
  });
  const accounts = (await get('/accounting/accounts?active=true')).accounts as Array<{
    id: string;
    type: string;
    subtype: string | null;
    code: string;
  }>;
  const stock = accounts.find((a) => a.subtype === 'inventory')!;
  const cost = accounts.find((a) => a.type === 'expense' && a.code.startsWith('61'))!;
  const invoice = async (naira: string) => {
    const d = await post('/accounting/invoices', {
      contactId: customer.id,
      issueDate: today,
      lines: [
        { description: 'Building work', quantity: '1', unitPrice: `${naira}00`, taxRateBp: 0 },
      ],
    });
    return post(`/accounting/invoices/${d.id}/issue`);
  };
  const bill = async (line: object) => {
    const b = await post('/accounting/bills', {
      contactId: supplier.id,
      billDate: today,
      lines: [{ taxRateBp: 0, ...line }],
    });
    return post(`/accounting/bills/${b.id}/post`);
  };
  const dialog = page.getByRole('dialog');

  // ---- retention on an invoice, held and released
  const work = await invoice('100000');
  await page.goto(`/accounting/invoices/${work.id}`);
  await page.getByRole('button', { name: 'Hold retention' }).click();
  await dialog.getByLabel('Amount (₦)').fill('10,000');
  await dialog.getByLabel('Reason').fill('Kept until the work is accepted');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByTestId('balance-due')).toHaveText('₦90,000.00');
  await page.goto('/accounting/retention');
  await expect(page.getByText('Retention receivable').first()).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('button', { name: /^Release: / }).click();
  await dialog.getByLabel('Reason').fill('Work accepted');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByText('Finished')).toBeVisible();

  // ---- a debit note on it
  await page.goto(`/accounting/invoices/${work.id}`);
  await expect(page.getByTestId('balance-due')).toHaveText('₦100,000.00');
  await page.getByRole('link', { name: 'Debit note' }).click();
  await page.getByLabel('Description, line 1').fill('Extra day on site');
  await page.getByLabel('Price, line 1').fill('5,000');
  await page.getByLabel('Reason').fill('One more day was agreed');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Save debit note' }).click();
  await expect(page.getByRole('heading', { name: 'Draft debit note' })).toBeVisible();
  await page.getByRole('button', { name: 'Issue debit note' }).click();
  await expect(page.getByRole('heading', { name: /^Debit note DN-/ })).toBeVisible();
  await expect(page.getByText('One more day was agreed')).toBeVisible();

  // ---- a bad debt: money set aside, then a debt written off and part of it recovered
  await page.goto('/accounting/bad-debts');
  await page.getByRole('button', { name: 'Set money aside' }).click();
  await dialog.getByLabel('Amount (₦)').fill('15,000');
  await dialog.getByLabel('Reason').fill('Year-end review');
  await dialog.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByRole('button', { name: /^Approve ADJ-/ }).click();
  await expect(page.locator('.stats')).toContainText('₦15,000.00');
  const lost = await invoice('20000');
  await page.goto(`/accounting/invoices/${lost.id}`);
  await page.getByRole('button', { name: 'Write off' }).click();
  await dialog.getByLabel('Reason').fill('The customer has closed down');
  await dialog.getByRole('button', { name: 'Send for approval' }).click();
  await page.getByRole('button', { name: /^Approve ADJ-/ }).click();
  await expect(page.getByTestId('balance-due')).toHaveText('₦0.00');
  await expect(page.getByText('₦15,000.00 came from what was set aside')).toBeVisible();
  await page.goto('/accounting/bad-debts');
  await page.getByRole('button', { name: /^Record money recovered: / }).click();
  await dialog.getByLabel('Amount (₦)').fill('4,000');
  await dialog.getByLabel('Reason').fill('Paid by the owner');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByRole('cell', { name: /^Bad debt recovered/ })).toBeVisible();
  await expectAccessible(page);

  // ---- a card payment the bank took back, then lost
  const paid = await invoice('30000');
  const receipt = await post('/accounting/receipts', {
    contactId: customer.id,
    receivedDate: today,
    method: 'pos',
    amount: '3000000',
    allocations: [{ invoiceId: paid.id, amount: '3000000' }],
  });
  await page.goto(`/accounting/receipts/${receipt.id}`);
  await expect(page.getByText('Waiting to be paid out')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record a dispute' })).toHaveCount(0);
  await post('/accounting/settlements', {
    channel: 'pos',
    receiptIds: [receipt.id],
    date: today,
    received: '2980000',
  });
  await page.reload();
  await page.getByRole('button', { name: 'Record a dispute' }).click();
  await dialog.getByLabel('Reason').fill('The card holder denies it');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByText('Card payment disputed')).toBeVisible();
  await page.goto('/banking/settlements');
  await page.getByRole('button', { name: /^Customer owes again: / }).click();
  await dialog.getByLabel('Reason').fill('The bank agreed with the card holder');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByText('Dispute lost, customer owes again')).toBeVisible();
  await expectAccessible(page);
  await page.goto(`/accounting/invoices/${paid.id}`);
  await expect(page.getByTestId('balance-due')).toHaveText('₦30,000.00');

  // ---- goods, and the freight that brought them
  const goods = await bill({
    description: 'Cement',
    itemId: item.id,
    accountId: stock.id,
    quantity: '10',
    unitPrice: '500000',
  });
  const freight = await bill({
    description: 'Freight',
    accountId: cost.id,
    quantity: '1',
    unitPrice: '1000000',
  });
  await page.goto('/accounting/landed-costs');
  await page.getByRole('button', { name: 'Add a charge' }).click();
  const charge = page.getByLabel('Charge').locator('option', { hasText: freight.number });
  await page.getByLabel('Charge').selectOption((await charge.getAttribute('value'))!);
  await page.getByRole('checkbox', { name: new RegExp(goods.number) }).check();
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Add to cost' }).click();
  await expect(page.getByText(/₦10,000\.00 went into stock/)).toBeVisible();

  // ---- a debit note to the supplier, and retention on what is owed
  await page.goto(`/accounting/bills/${goods.id}`);
  await page.getByRole('link', { name: 'Debit note' }).click();
  await page.getByLabel('Quantity to credit, line 1').fill('1');
  await page.getByLabel('Reason').fill('One bag was torn');
  await page.getByRole('button', { name: 'Save debit note' }).click();
  await page.getByRole('button', { name: 'Record debit note' }).click();
  await expect(page.getByRole('heading', { name: /^Supplier debit note SDN-/ })).toBeVisible();
  await page.goto(`/accounting/bills/${goods.id}`);
  await expect(page.getByTestId('unpaid')).toHaveText('₦45,000.00');
  await page.getByRole('button', { name: 'Hold retention' }).click();
  await dialog.getByLabel('Amount (₦)').fill('5,000');
  await dialog.getByLabel('Reason').fill('Until the rest is checked');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByTestId('unpaid')).toHaveText('₦40,000.00');
  await expectAccessible(page);

  // ---- an invoice and a bill that come round again
  await page.goto(`/accounting/invoices/${work.id}`);
  await page.getByRole('link', { name: 'Repeat this invoice' }).click();
  await expect(page.getByLabel('Price, line 1')).toHaveValue('100,000.00');
  await page.getByLabel('Name').fill('Monthly building work');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Monthly building work' })).toBeVisible();
  await page.getByRole('button', { name: 'Issue without review' }).click();
  await expect(page.getByText('Issues by itself')).toBeVisible();
  await page.getByRole('button', { name: 'Make those due now' }).click();
  await expect(page.getByText('1 invoice made, 1 issued')).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Made from Monthly building work' }).getByRole('link'),
  ).toHaveCount(1);
  await page.goto('/accounting/recurring-bills');
  await page.getByRole('button', { name: 'New recurring bill' }).click();
  await page.getByLabel('Name').fill('Shop internet');
  await page.getByLabel('Supplier').selectOption({ label: 'Kano Freight' });
  await page.getByLabel('Description, line 1').fill('Internet');
  await page.getByLabel('Cost account, line 1').selectOption(cost.id);
  await page.getByLabel('Price, line 1').fill('25,000');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Make those due now' }).click();
  await expect(
    page.getByRole('list', { name: 'Made from Shop internet' }).getByRole('link'),
  ).toHaveText('Draft');

  // ---- the till: opened with a float, one cash sale, and a count that is short
  await page.goto('/accounting/quick-sale');
  await page.getByRole('button', { name: 'Open till' }).click();
  await dialog.getByLabel('Cash in the till now (₦)').fill('2,000');
  await dialog.getByRole('button', { name: 'Open till' }).click();
  await expect(page.getByText(/opened .* with ₦2,000\.00/)).toBeVisible();
  await post('/accounting/quick-sales', {
    lines: [{ description: 'Nails', quantity: '1', unitPrice: '300000', taxRateBp: 0 }],
    method: 'cash',
  });
  await page.getByRole('button', { name: 'Count and close' }).click();
  await dialog.getByLabel('Cash counted (₦)').fill('4,900');
  await dialog.getByRole('button', { name: 'Close till' }).click();
  await expect(dialog.getByText('This is not what the books expect.')).toBeVisible();
  // the cashier is not told what was expected
  await expect(dialog.getByText('5,000')).toHaveCount(0);
  await dialog.getByLabel('What may have happened').fill('Wrong change given');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Close till' }).click();
  await page.goto('/accounting/till');
  await expect(page.getByText('₦100.00 short')).toBeVisible();
  await page.getByRole('button', { name: /^Agree TILL-/ }).click();
  await expect(page.getByText('Agreed by Funmi Feature')).toBeVisible();
  await expectAccessible(page);

  // ---- every register still agrees with the books
  await page.goto('/accounting/reconciliation');
  await expect(page.getByRole('heading', { name: 'Reconciliation' })).toBeVisible();
  const checks = await get('/accounting/control-checks');
  expect(JSON.stringify(checks)).toContain('etention');
  for (const c of checks.checks as Array<{ label: string; difference: string }>)
    expect(c.difference, c.label).toBe('0');

  // ---- and all of it on the smallest phone
  await page.setViewportSize({ width: 320, height: 640 });
  for (const [name, url] of [
    ['invoice', `/accounting/invoices/${lost.id}`],
    ['bill', `/accounting/bills/${goods.id}`],
    ['receipt', `/accounting/receipts/${receipt.id}`],
    ['bad-debts', '/accounting/bad-debts'],
    ['retention', '/accounting/retention'],
    ['payouts', '/banking/settlements'],
    ['landed-costs', '/accounting/landed-costs'],
    ['recurring-invoices', '/accounting/recurring-invoices'],
    ['repeat-bill', `/accounting/recurring-bills?from=${goods.id}`],
    ['debit-note', `/accounting/debit-notes/new?invoiceId=${work.id}`],
    ['till', '/accounting/till'],
    ['quick-sale', '/accounting/quick-sale'],
  ] as const) {
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: `e2e/.tmp/p9-${name}.png`, fullPage: true });
  }
});
