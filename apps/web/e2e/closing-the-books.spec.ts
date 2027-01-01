import { expect, type Page, test } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll, signUpAndLogIn } from './helpers';

const PHONE = { width: 390, height: 844 };
const DESK = { width: 1280, height: 900 };

/** Readable by assistive technology, and nothing pushed off a phone's screen. */
async function fits(page: Page, name: string) {
  await expectAccessible(page);
  await page.screenshot({ path: `e2e/.tmp/${name}.png`, fullPage: true });
  await page.setViewportSize(PHONE);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `e2e/.tmp/${name}-phone.png`, fullPage: true });
  await page.setViewportSize(DESK);
}

async function fillRent(page: Page) {
  await page.getByLabel('Account, line 1').selectOption({ label: '6201 Office rent' });
  await page.getByLabel('Debit, line 1').fill('50000');
  await page.getByLabel('Account, line 2').selectOption({ label: '3101 Owner’s capital' });
  await page.getByLabel('Credit, line 2').fill('50000');
}

test('recurring journals, statements, reconciliation, and closing a month', async ({ page }) => {
  await page.setViewportSize(DESK);
  await signUpAndLogIn(page, { business: 'Closing Co', owner: 'Karima Closing' });

  // a journal that repeats, and one made from it now
  await page.goto('/accounting/recurring');
  await expect(page.getByText('No recurring journals yet')).toBeVisible();
  await page.getByRole('button', { name: 'New recurring journal' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Monthly rent');
  await page.getByLabel('Description on each journal').fill('Rent for the month');
  await page.getByLabel('How often').selectOption('');
  await fillRent(page);
  await fits(page, 'recurring-form');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Monthly rent' })).toBeVisible();
  await fits(page, 'recurring');
  await page.getByRole('button', { name: 'Use now' }).click();
  await page.getByRole('button', { name: 'Make the draft' }).click();
  await expect(page).toHaveURL(/\/accounting\/journals\/[0-9a-f-]{36}/);

  // the same journal by hand is questioned, and saved only when meant
  await page.goto('/accounting/journals/new');
  await page.getByLabel('Description').fill('Rent again');
  await fillRent(page);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Is this journal already recorded?')).toBeVisible();
  await page.getByRole('button', { name: 'Save it anyway' }).click();
  await expect(page).toHaveURL(/\/accounting\/journals\/[0-9a-f-]{36}/);

  // every statement, with its choices
  await page.goto('/accounting/reports');
  await expect(page.getByTestId('net-profit')).toBeVisible();
  // from last year, so there are several quarters and a total even in the first months of a year
  const lastYear =
    Number(new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }).slice(0, 4)) - 1;
  await page.getByLabel('From', { exact: true }).fill(`${lastYear}-01-01`);
  await page.getByLabel('Split by').selectOption('quarter');
  await expect(page.getByRole('columnheader', { name: 'Total' })).toBeVisible();
  await expect(page.getByLabel('Compare with')).toBeDisabled();
  await fits(page, 'profit-and-loss');
  await page.getByRole('link', { name: 'Balance sheet' }).click();
  await page.getByLabel('Compare with').selectOption('year_start');
  await expect(page.getByText('Balanced')).toBeVisible();
  await fits(page, 'balance-sheet');
  await page.getByRole('link', { name: 'Trial balance' }).click();
  await page.getByLabel('View').selectOption('post_closing');
  await expect(page.getByText('Balanced')).toBeVisible();
  await fits(page, 'trial-balance');
  await page.getByRole('link', { name: 'Cash flow' }).click();
  await page.getByLabel('Method').selectOption('direct');
  await expect(page.getByText('Direct method')).toBeVisible();
  await fits(page, 'cash-flow');
  await page.getByRole('link', { name: 'Changes in equity' }).click();
  await expect(page.getByText('Agrees with the balance sheet')).toBeVisible();
  await fits(page, 'changes-in-equity');
  await page.getByRole('link', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: 'Write: Related parties' }).click();
  await page.getByLabel('Related parties').last().fill('The owner lent the shop its van.');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByText('The owner lent the shop its van.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit: Related parties' })).toBeVisible();
  await fits(page, 'notes');

  await page.goto('/accounting/reconciliation');
  await expect(page.getByRole('heading', { name: 'Reconciliation' })).toBeVisible();
  await fits(page, 'reconciliation');

  // the first month of the year is closed after its checks, then reopened with a reason
  await page.goto('/accounting/fiscal-years');
  const row = page.getByRole('region', { name: 'Periods' }).locator('tbody tr').last();
  await expect(page.getByRole('button', { name: 'Close year' })).toBeDisabled();
  await fits(page, 'fiscal-years');
  await row.getByRole('button', { name: 'Close period' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('list', { name: 'Checks before closing' })).toBeVisible();
  await fits(page, 'checklist');
  const note = dialog.getByRole('textbox');
  await note.fill('Checked with the owner');
  await dialog.getByRole('button', { name: /^(Accept and close|Close period)$/ }).click();
  await expect(row.getByText('Closed', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Reopen' }).click();
  await dialog.getByLabel('Reason').fill('A late bill arrived');
  await dialog.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(row.getByText('Open', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: /^History of/ }).click();
  await expect(dialog.getByText('A late bill arrived')).toBeVisible();
  await expect(dialog.getByText('Checked with the owner')).toBeVisible();
});
