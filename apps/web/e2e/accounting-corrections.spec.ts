import { expect, test } from '@playwright/test';
import {
  acceptInvitation,
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
  uniqueEmail,
} from './helpers';

test('a lease waits for a second person, who posts it', async ({ page, browser }) => {
  page.setDefaultTimeout(15_000);
  await signUpAndLogIn(page, { business: 'Lease Co', owner: 'Lola Lease' });
  const approver = uniqueEmail('approver');
  await page.getByRole('link', { name: 'Organization' }).click();
  await page.getByRole('button', { name: 'Invite someone' }).click();
  await page.getByLabel('Email').fill(approver);
  await page.getByLabel('Role').selectOption({ label: 'Accountant' });
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByRole('cell', { name: approver })).toBeVisible();
  const { ctx, page: theirs } = await acceptInvitation(browser, approver, 'Ada Approver');

  await page.goto('/accounting/management');
  await page.getByRole('button', { name: 'New lease contract' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Leased asset description').fill('Shop on Zoo Road');
  await form.getByLabel(/lessor/i).fill('Alhaji Sani');
  await form.getByLabel(/initial/i).fill('1200000');
  await form.getByLabel(/monthly/i).fill('100000');
  await form.getByRole('button', { name: /recognise|save|post/i }).click();
  await expect(page.getByText(/^Sent for approval/)).toBeVisible();
  await expect(page.getByText('Waiting for approval')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  await expectAccessible(page);

  await theirs.goto('/accounting/management');
  await theirs.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(theirs.getByText('Approved and posted')).toBeVisible();
  await expect(theirs.getByText('Waiting for approval')).toHaveCount(0);
  await expect(theirs.getByText('Shop on Zoo Road').first()).toBeVisible();
  await ctx.close();
});

test('a production batch takes materials out of stock and puts the finished item in', async ({
  page,
  request,
}) => {
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Soap Works', owner: 'Sade Soap' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  const get = async (path: string) => (await request.get(`${API}${path}`, { headers: h })).json();
  const main = (await get('/inventory/warehouses')).warehouses[0].id as string;
  const oil = (
    await post('/accounting/items', { name: 'Palm oil', unitPrice: '200000', trackStock: true })
  ).id as string;
  await post('/accounting/items', { name: 'Bar soap', unitPrice: '50000', trackStock: true });
  const accounts = (await get('/accounting/accounts')).accounts as Array<{
    id: string;
    type: string;
    isControl?: boolean;
  }>;
  await post('/inventory/stock-entries', {
    kind: 'opening',
    entryDate: new Date(Date.now() + 3_600_000).toISOString().slice(0, 10),
    warehouseId: main,
    contraAccountId: accounts.find((a) => a.type === 'equity' && !a.isControl)!.id,
    lines: [{ itemId: oil, quantity: '10', unitCost: '100000' }],
  });
  const stock = async (name: string) =>
    (
      (await get('/accounting/items?limit=200')).items as Array<{
        name: string;
        stockMilli: string;
      }>
    ).find((i) => i.name === name)!.stockMilli;

  await page.goto('/accounting/standards');
  await page.getByRole('button', { name: 'Manufacturing & WIP' }).click();
  await page.getByRole('button', { name: 'Start batch' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel('What is being made').selectOption({ label: 'Bar soap' });
  await form.getByLabel('Material 1', { exact: true }).selectOption({ index: 1 });
  await form.getByLabel('Quantity used').fill('4');
  await expectAccessible(page);
  await form.getByRole('button', { name: 'Start batch' }).click();
  await expect(page.getByText('Batch started and materials taken out of stock')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Bar soap' })).toBeVisible();
  expect(await stock('Palm oil')).toBe('6000');

  await page.getByRole('button', { name: 'Complete', exact: true }).click();
  await form.getByLabel('Good units produced').fill('80');
  await form.getByRole('button', { name: 'Complete batch' }).click();
  await expect(page.getByText('Batch completed and added to stock')).toBeVisible();
  expect(await stock('Bar soap')).toBe('80000');

  // buying a company outside the group still records, and says it is not in the group statements
  await page.getByRole('button', { name: 'Group Goodwill (IFRS 3)' }).click();
  await page.getByRole('button', { name: 'Record acquisition' }).click();
  await form.getByLabel('Subsidiary name').fill('Kano Oils');
  await form.getByLabel('Consideration (NGN)').fill('1000000');
  await expect(form.getByText(/first add the company to your group/)).toBeVisible();
  await form.getByRole('button', { name: 'Record acquisition' }).click();
  await expect(page.getByRole('cell', { name: 'Kano Oils' })).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText(/reverse that first/)).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  for (const path of ['/accounting/standards', '/accounting/tax-compliance']) {
    await page.goto(path);
    await expect(page.getByRole('navigation', { name: 'Accounting sections' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
  await expect(page.getByText(/They are not sent to NRS/)).toBeVisible();
});
