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

/** The menu at the end of a row. */
async function act(page: Page, row: RegExp | string, action: string) {
  await page.getByRole('row', { name: row }).getByRole('button').last().click();
  await page
    .getByRole('button', { name: action })
    .or(page.getByRole('menuitem', { name: action }))
    .click();
}

test('funds, charity given, Zakah, Qard Hasan and Waqf, each through to the books', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESK);
  const owner = await signUpAndLogIn(page, { business: 'Amanah Co', owner: 'Faruk Funds' });
  const h = await apiLogin(request, owner);
  const post = async (path: string, data: unknown) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
    return (await r.json()) as Record<string, any>;
  };
  const dialog = page.getByRole('dialog');

  // ---- a fund held for others, and one of the organisation's own
  await page.goto('/halal-finance/fund-accounts');
  await expect(page.getByText('No funds yet')).toBeVisible();
  for (const [name, type, whose] of [
    ['Community Zakah', 'zakah', 'agency'],
    ['Welfare Qard', 'qard_hasan', 'own'],
    ['School Waqf', 'waqf', 'own'],
  ] as const) {
    await page.getByRole('button', { name: 'New fund' }).click();
    await dialog.getByLabel('Code').fill(name.replace(' ', '-').toUpperCase());
    await dialog.getByLabel('Fund name').fill(name);
    await dialog.getByLabel('Fund type').selectOption(type);
    await dialog
      .getByLabel(/purpose/i)
      .first()
      .fill('For people in need');
    await dialog.getByLabel('Whose money is it?').selectOption(whose);
    if (name === 'Community Zakah') await fits(page, 'fund-new');
    await dialog.getByRole('button', { name: 'Create fund' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('link', { name })).toBeVisible();
  }
  await expect(page.getByRole('row', { name: /Community Zakah/ })).toContainText('Held for others');

  const funds = (await (await request.get(`${API}/islamic/funds`, { headers: h })).json()).funds;
  const id = (name: string) => funds.find((f: { name: string }) => f.name === name).id as string;
  for (const [name, amount] of [
    ['Community Zakah', '50000000'],
    ['Welfare Qard', '30000000'],
    ['School Waqf', '20000000'],
  ] as const)
    await post('/islamic/donations', {
      fundId: id(name),
      amountKobo: amount,
      donationDate: today(),
      method: 'bank_transfer',
    });

  // ---- running cost of a fund, waiting for someone else to approve it
  await page.reload();
  await page.getByRole('button', { name: 'Move or use fund money' }).click();
  await dialog.getByLabel('What for').selectOption('administration');
  await dialog.getByLabel('From').selectOption({ label: 'Community Zakah' });
  await dialog.getByLabel('Amount').fill('5000');
  await dialog.getByLabel('Reason').fill('Transport to deliver Zakah');
  await dialog.getByLabel('What allows it').fill('Ruling of the Shariah board');
  await dialog.getByRole('button', { name: 'Ask for approval' }).click();
  await expect(page.getByText('Running cost of Community Zakah')).toBeVisible();
  await fits(page, 'fund-accounts');

  await page.getByRole('link', { name: 'Community Zakah' }).click();
  await expect(page.getByText('Agrees', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: /Closing balance/ })).toContainText('500,000.00');
  await fits(page, 'fund-statement');

  // ---- charity the business gives
  await page.goto('/halal-finance/charity');
  await page.getByRole('button', { name: 'Record charity given' }).click();
  await dialog.getByLabel('Given to').fill('Fagge orphanage');
  await dialog.getByLabel('Amount').fill('15000');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByRole('row', { name: /Fagge orphanage/ })).toContainText('15,000.00');
  await fits(page, 'charity-given');

  // ---- Zakah: the owner's own, with an amount added, paid and then reversed
  await page.goto('/halal-finance/zakah');
  await page.getByRole('button', { name: 'New Zakah Assessment' }).click();
  await dialog.getByLabel('Calculation mode').selectOption('manual');
  await dialog.getByLabel('Whose Zakah is it?').selectOption('owner');
  await dialog.getByLabel('Cash & Bank').fill('90000000');
  await dialog.getByRole('button', { name: 'Add an amount' }).click();
  await dialog.getByLabel('What it is').fill('Gold held');
  await dialog.getByLabel('Amount', { exact: true }).fill('10000000');
  await dialog.getByLabel('Why').fill('Kept at home');
  await fits(page, 'zakah-new');
  await dialog.getByRole('button', { name: /Compute/ }).click();
  await expect(page.getByText('the owner’s own Zakah')).toBeVisible();
  await expect(page.getByText('Gold held')).toBeVisible();
  await act(page, /ZAK/, 'Approve');
  await expect(page.getByText('Zakah assessment approved')).toBeVisible();
  await act(page, /ZAK/, 'Record payment');
  await dialog.getByLabel('Amount').fill('100000');
  await dialog.getByLabel('Paid by').selectOption('cash');
  await dialog.getByLabel('Recipient / Foundation').fill('Malam Isa');
  await dialog.getByRole('button', { name: 'Record payment' }).click();
  await act(page, /Malam Isa/, 'Reverse payment');
  await dialog.getByLabel('Reason').fill('Paid to the wrong person');
  await dialog.getByRole('button', { name: 'Reverse payment' }).click();
  await expect(page.getByRole('row', { name: /Malam Isa/ })).toContainText('Reversed');
  await fits(page, 'zakah');

  // ---- Qard Hasan lent from a fund: set aside, forgiven, and one received
  const ben = await post('/islamic/beneficiaries', {
    name: 'Zainab Trader',
    category: 'miskin',
  });
  await page.goto('/halal-finance/qard-hasan');
  await page.getByRole('button', { name: 'Issue Qard Hasan Loan' }).click();
  await dialog.getByLabel('Lend to').selectOption('beneficiary');
  await dialog.getByLabel('Beneficiary', { exact: true }).selectOption(ben.id);
  await dialog.getByLabel('Lend from').selectOption({ label: 'Welfare Qard' });
  await dialog.getByLabel(/^Principal/).fill('60000');
  await dialog.getByLabel('Monthly repayment').fill('10000');
  await dialog.getByLabel('Purpose').fill('Market stall');
  await fits(page, 'qard-new');
  await dialog.getByRole('button', { name: 'Issue loan' }).click();
  await expect(page.getByRole('row', { name: /Zainab Trader/ })).toContainText('from Welfare Qard');
  await act(page, /Zainab Trader/, 'Set aside for loss');
  await dialog.getByLabel('Amount you do not expect back').fill('20000');
  await dialog.getByLabel('Reason').fill('Stall burnt down');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('20,000.00 not expected back')).toBeVisible();
  await act(page, /Zainab Trader/, 'Forgive');
  await dialog.getByLabel('Amount forgiven').fill('20000');
  await dialog.getByLabel('Reason').fill('Stall burnt down');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('20,000.00 forgiven')).toBeVisible();
  await act(page, /Zainab Trader/, 'Change repayments');
  await dialog.getByLabel('New monthly repayment').fill('5000');
  await dialog.getByLabel('Reason').fill('Lower income now');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('New repayment plan saved')).toBeVisible();
  await act(page, /Zainab Trader/, 'See history');
  await expect(dialog.getByText(/^Forgiven/)).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Record loan received' }).click();
  await dialog.getByLabel('Who lent it').fill('Uncle Sani');
  await dialog.getByLabel('Amount').fill('200000');
  await dialog.getByLabel('What it is for').fill('Working money');
  await dialog.getByRole('button', { name: 'Record loan' }).click();
  await act(page, /Uncle Sani/, 'Record repayment');
  await dialog.getByLabel('Amount').fill('50000');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: /Uncle Sani/ })).toContainText('150,000.00');
  await fits(page, 'qard');

  // ---- Waqf: a building given into the fund, its rent, and a fall in value
  await page.goto('/halal-finance/waqf');
  await page.getByRole('button', { name: 'Add Waqf Asset' }).click();
  await dialog.getByLabel('Asset code').fill('WQF-1');
  await dialog.getByLabel('Asset name').fill('Fagge shops');
  await dialog.getByLabel('Capital value').fill('1000000');
  await dialog.getByLabel('Waqf fund').selectOption({ label: 'School Waqf' });
  await dialog.getByLabel('Endowment purpose').fill('School fees');
  await dialog.getByRole('button', { name: 'Save asset' }).click();
  await expect(page.getByRole('row', { name: /Fagge shops/ })).toContainText('School Waqf');
  await act(page, /Fagge shops/, 'Record entry');
  await dialog.getByLabel('Entry type').selectOption('income');
  await dialog.getByLabel('Amount').fill('120000');
  await dialog.getByLabel('Description').fill('Rent');
  await dialog.getByRole('button', { name: 'Save entry' }).click();
  await expect(page.getByRole('row', { name: /Fagge shops/ })).toContainText('120,000.00');
  await act(page, /Fagge shops/, 'Record entry');
  await dialog.getByLabel('Entry type').selectOption('impairment');
  await dialog.getByLabel('Amount').fill('100000');
  await dialog.getByLabel('Description').fill('Roof damage');
  await dialog.getByRole('button', { name: 'Save entry' }).click();
  await expect(page.getByText('Now ₦900,000.00')).toBeVisible();
  await fits(page, 'waqf');

  // the registers and the books say the same
  const books = (await (
    await request.get(`${API}/accounting/control-checks`, { headers: h })
  ).json()) as { checks: Array<{ agrees: boolean }>; differences: number };
  expect(books.checks.filter((c) => !c.agrees)).toEqual([]);
  expect(books.checks.length).toBeGreaterThan(5);
});
