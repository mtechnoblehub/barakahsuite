import { expect, type Page, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

// a wrong step fails quickly instead of waiting out the whole test
test.use({ actionTimeout: 10_000 });

const DESK = { width: 1280, height: 900 };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

/** Readable by assistive technology, and nothing pushed off the smallest phone's screen. */
async function fits(page: Page, name: string) {
  await expectAccessible(page);
  await page.screenshot({ path: `e2e/.tmp/${name}.png`, fullPage: true });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
    // nothing in a list of details is cut off or squeezed to a letter a line
    const squeezed = await page
      .locator('dl.kv dd')
      .evaluateAll((els) =>
        els
          .filter((e) => e.clientWidth < 90 || e.scrollWidth > e.clientWidth + 1)
          .map((e) => e.textContent),
      );
    expect(squeezed).toEqual([]);
  }
  await page.screenshot({ path: `e2e/.tmp/${name}-phone.png`, fullPage: true });
  await page.setViewportSize(DESK);
}

test('a financier, a Mudarabah with shared profit, and a Murabaha sale, through to the books', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESK);
  const owner = await signUpAndLogIn(page, { business: 'Tijara Co', owner: 'Faruk Financing' });
  const h = await apiLogin(request, owner);
  const dialog = page.getByRole('dialog');
  const record = async (what: string, amount: string, proof?: [string, string]) => {
    await page.getByRole('button', { name: 'Record', exact: true }).click();
    await dialog.getByLabel('What happened').selectOption({ label: what });
    await dialog.getByLabel('Amount').fill(amount);
    if (proof) await dialog.getByLabel(proof[0]).fill(proof[1]);
    await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  };
  const approve = async () => {
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await dialog.getByLabel('Who gave Shariah approval').fill('Sheikh Adviser');
    await dialog.getByLabel('Approval reference').fill('SR-2026-1');
    await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(dialog).toBeHidden();
  };

  // ---- a financier, then the contract with them
  await page.goto('/halal-finance/financing');
  await expect(page.getByText('No financiers yet')).toBeVisible();
  await page.getByRole('button', { name: 'New financier' }).click();
  await dialog.getByLabel('Name').fill('Musa Investor');
  await dialog.getByRole('button', { name: 'Add financier' }).click();
  await expect(page.getByRole('link', { name: 'Musa Investor' })).toBeVisible();

  await page.getByRole('button', { name: 'New contract' }).click();
  await dialog.getByLabel('What it is for').fill('Trading capital');
  await dialog.getByLabel('Capital agreed').fill('1000000');
  await dialog.getByLabel('Their share of profit (%)').fill('30');
  await dialog.getByLabel('Starts on').fill(today());
  await fits(page, 'contract-new');
  await dialog.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('heading', { name: 'Trading capital' })).toBeVisible();
  await expect(page.getByText('This is a draft')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Record', exact: true })).toHaveCount(0);
  await approve();
  await record('Capital received', '1000000');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('row', { name: /Capital received/ })).toContainText('1,000,000.00');

  // ---- the period's profit, shared only once it is approved
  await page.goto('/halal-finance/profit-sharing');
  await page.getByRole('button', { name: 'Share a profit or loss' }).click();
  await expect(dialog.getByText(/Your books show a profit of/)).toBeVisible();
  await dialog.getByLabel('Amount to share').fill('200000');
  await dialog.getByLabel('Note').fill('Trading result agreed with the partner');
  await dialog.getByRole('button', { name: 'Work out the shares' }).click();
  await expect(dialog.getByRole('row', { name: /Musa Investor/ })).toContainText('60,000.00');
  await fits(page, 'profit-new');
  await dialog.getByRole('button', { name: 'Ask for approval' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Trading result agreed with the partner')).toBeVisible();
  await page.getByRole('button', { name: /PSB-/ }).click();
  await page
    .getByRole('button', { name: 'Approve and record' })
    .or(page.getByRole('menuitem', { name: 'Approve and record' }))
    .click();
  await dialog.getByLabel('Record it on').fill(today());
  await dialog.getByRole('button', { name: 'Approve and record' }).click();
  await expect(page.getByText('Shared and recorded in your books')).toBeVisible();
  await fits(page, 'profit-sharing');

  // ---- part of it is paid; the rest is still owed, and the capital is whole
  await page.goto('/halal-finance/financing');
  await page.getByRole('link', { name: 'Trading capital' }).click();
  await record('Profit paid', '40000');
  await expect(dialog).toBeHidden();
  const owed = page.locator('dt', { hasText: 'Profit or rent owed to them' }).locator('+ dd');
  await expect(owed).toContainText('20,000.00');
  await fits(page, 'contract');
  await page.getByRole('link', { name: 'Musa Investor' }).click();
  await expect(page.getByRole('row', { name: /Share of profit/ })).toContainText('60,000.00');
  await fits(page, 'financier');

  // ---- goods bought and sold on for payment later
  await page.goto('/halal-finance/financing');
  await page.getByRole('button', { name: 'New contract' }).click();
  await dialog.getByLabel('Contract', { exact: true }).selectOption('murabaha');
  await dialog.getByLabel('Your side of it').selectOption('provided');
  await dialog.getByLabel('What it is for').fill('Generator for Musa');
  await dialog.getByLabel('Cost of the goods').fill('100000');
  await dialog.getByLabel('Agreed profit').fill('20000');
  await dialog.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('heading', { name: 'Generator for Musa' })).toBeVisible();
  await approve();
  await record('Goods bought', '100000', ['Proof that we own the goods', 'Receipt 12']);
  await expect(dialog).toBeHidden();
  await record('Goods sold to the customer', '100000', [
    'Sale agreement showing the cost and the profit',
    'Agreement 4',
  ]);
  await expect(dialog).toBeHidden();
  await record('Payment', '60000');
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Profit in it:')).toContainText('10,000.00');

  // the same payment again is questioned before it is saved
  await record('Payment', '60000');
  await expect(dialog.getByText(/already recorded for this day/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Yes, record another one' }).click();
  await expect(dialog).toBeHidden();
  const left = page.locator('dt', { hasText: 'Outstanding now' }).locator('+ dd');
  await expect(left).toContainText('0.00');

  // a mistake is reversed with a reason, and the contract is then changed
  await page
    .getByRole('row', { name: /Payment/ })
    .last()
    .getByRole('button')
    .click();
  await page
    .getByRole('button', { name: 'Reverse' })
    .or(page.getByRole('menuitem', { name: 'Reverse' }))
    .click();
  await dialog.getByLabel('Reason').fill('Entered twice');
  await dialog.getByRole('button', { name: 'Reverse' }).click();
  await expect(page.getByText('Undone: Payment')).toBeVisible();
  await page.getByRole('button', { name: 'Change terms' }).click();
  await dialog.getByLabel('Agreed profit').fill('15000');
  await dialog.getByLabel('Reason for the change').fill('Paid early');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Changes to the terms')).toBeVisible();
  await fits(page, 'contract-murabaha');
  await page.goto('/halal-finance/financing');
  await fits(page, 'financing');

  // ---- a Qard Hasan from the same financier shows with the rest
  await page.goto('/halal-finance/qard-hasan');
  await page.getByRole('button', { name: 'Record loan received' }).click();
  await dialog.getByLabel('From your financiers').selectOption({ label: 'Musa Investor' });
  await expect(dialog.getByLabel('Who lent it')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // ---- the registers and the books say the same
  const r = await request.get(`${API}/accounting/control-checks`, { headers: h });
  const { checks } = (await r.json()) as { checks: Array<{ key: string; agrees: boolean }> };
  expect(checks.filter((c) => !c.agrees)).toEqual([]);
  expect(checks.map((c) => c.key)).toEqual(
    expect.arrayContaining(['financing_received', 'financing_provided', 'financier_profit']),
  );
});
