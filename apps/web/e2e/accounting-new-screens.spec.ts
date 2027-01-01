import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

const SCREENS = [
  '/accounting',
  '/accounting/receivables',
  '/accounting/payables',
  '/accounting/quotes',
  '/accounting/unidentified-receipts',
  '/accounting/grni',
  '/accounting/general-ledger',
  '/accounting/posting-exceptions',
  '/accounting/readiness',
  '/accounting/related-parties',
];

for (const width of [1280, 390])
  test(`the overview and the screens around it open and fit at ${width}px`, async ({
    page,
    request,
  }) => {
    const owner = await signUpAndLogIn(page, { business: 'Screens Co', owner: 'Sani Screens' });
    const headers = await apiLogin(request, owner);
    const post = async (path: string, data: object) => {
      const r = await request.post(`${API}/accounting/${path}`, { headers, data });
      expect(r.ok(), `${path}: ${await r.text()}`).toBe(true);
      return (await r.json()) as { id: string };
    };
    // something to show on each screen, so a row that cannot be drawn is noticed too
    const lines = [{ description: 'Rice', quantity: '1', unitPrice: '5000000', taxRateBp: 0 }];
    const buyer = await post('contacts', { name: 'Yaba Traders' });
    const seller = await post('contacts', {
      name: 'Kano Mills',
      isCustomer: false,
      isSupplier: true,
    });
    const inv = await post('invoices', { contactId: buyer.id, issueDate: today, lines });
    await post(`invoices/${inv.id}/issue`, {});
    await post('quotes', { contactId: buyer.id, issueDate: today, validUntil: today, lines });
    await post('treasury/unidentified-receipts', {
      date: today,
      amountKobo: '250000',
      description: 'Transfer with no name',
    });
    await post('reports/related-parties', {
      partyName: 'Sani Screens',
      relationshipType: 'director',
      effectiveDate: today,
      transactionType: 'Loan',
      description: 'Loan from a director',
      amountKobo: '100000',
    });
    const chart = (await (await request.get(`${API}/accounting/accounts`, { headers })).json()) as {
      accounts: Array<{ id: string; code: string }>;
    };
    const accountId = chart.accounts.find((x) => x.code === '6201')!.id;
    const bill = await post('bills', {
      contactId: seller.id,
      billDate: today,
      lines: [{ ...lines[0], accountId }],
    });
    await post(`bills/${bill.id}/post`, {});
    const SHOWN: Record<string, string> = {
      '/accounting/receivables': 'Yaba Traders',
      '/accounting/payables': 'Kano Mills',
      '/accounting/quotes': 'Yaba Traders',
      '/accounting/unidentified-receipts': 'Transfer with no name',
      '/accounting/related-parties': 'Loan from a director',
    };
    await page.setViewportSize({ width, height: 844 });
    for (const path of SCREENS)
      await test.step(path, async () => {
        await page.goto(path);
        await expect(page.locator('h1').first()).toBeVisible();
        await page.waitForLoadState('networkidle');
        await expect.soft(page.getByText('This screen ran into a problem')).toHaveCount(0);
        await expect.soft(page.locator('.alert-danger')).toHaveCount(0);
        if (SHOWN[path]) await expect.soft(page.getByText(SHOWN[path]).first()).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectAccessible(page);
      });
  });
