import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('a cooperative registers members, holds their money, and runs an Ajo', async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Farmers Union', owner: 'Bala Chair' });
  const h = await apiLogin(request, owner);
  const dialog = page.getByRole('dialog');

  await page.goto('/accounting/cooperative');
  for (const name of ['Aisha Bello', 'Musa Danladi']) {
    await page.getByRole('button', { name: 'Register a member' }).click();
    await dialog.getByLabel('Full name').fill(name);
    if (name === 'Aisha Bello') await expectAccessible(page);
    await dialog.getByRole('button', { name: 'Register', exact: true }).click();
    await expect(page.getByRole('link', { name })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Set share rules' }).click();
  await dialog.getByLabel('Price of one share (₦)').fill('1,000');
  await dialog.getByLabel('Can a member ask for the money back?').selectOption('false');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('One share costs ₦1,000.00.')).toBeVisible();

  const pay = async (what: string, amount: string) => {
    await page.getByRole('button', { name: 'Record a payment' }).click();
    await dialog.getByLabel('Member', { exact: true }).selectOption({ index: 1 });
    await dialog.getByLabel('What is it for?').selectOption({ label: what });
    await dialog.getByLabel('Amount (₦)').fill(amount);
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).toBeHidden();
  };
  await pay('Shares bought', '5,000');
  await pay('Savings paid in', '20,000');
  await expectAccessible(page);

  await page.getByRole('button', { name: 'Ajo/Esusu', exact: true }).click();
  await page.getByRole('button', { name: 'Start an Ajo' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Market Ajo');
  await dialog.getByLabel('Each member pays (₦)').fill('10,000');
  await dialog.getByLabel(/Aisha Bello/).check();
  await dialog.getByLabel(/Musa Danladi/).check();
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  for (const name of ['Aisha Bello', 'Musa Danladi']) {
    await page.getByRole('button', { name: `${name} pays round 1` }).click();
    await dialog.getByRole('button', { name: 'Record payment' }).click();
    await expect(dialog).toBeHidden();
  }
  await page.getByRole('button', { name: 'Pay out round 1 to Aisha Bello' }).click();
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await expect(page.getByText('Collected', { exact: true })).toBeVisible();
  await expectAccessible(page);

  await page.getByRole('button', { name: 'Members', exact: true }).click();
  const savers = page.getByRole('row').filter({ hasText: '₦20,000.00' });
  await savers.getByRole('link').click();
  await expect(page.getByTestId('pot-savings')).toHaveText('₦20,000.00');
  await expect(page.getByTestId('pot-shares')).toHaveText('₦5,000.00');
  await expectAccessible(page);

  const r = await request.get(`${API}/accounting/control-checks`, { headers: h });
  const { checks } = (await r.json()) as { checks: Array<{ agrees: boolean }> };
  expect(checks.filter((c) => !c.agrees)).toEqual([]);

  const paths = { list: '/accounting/cooperative', member: new URL(page.url()).pathname };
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
