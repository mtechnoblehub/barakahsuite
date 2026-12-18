import { expect, test, type Page } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  latestMail,
  logIn,
  PASSWORD,
  signUpAndLogIn,
  uniqueEmail,
} from './helpers';

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Main navigation' });

/** Join as a Vendor, from the same sign-in page everyone uses, and confirm the e-mail. */
async function joinAsVendor(page: Page, name: string): Promise<string> {
  await page.goto('/login');
  await page.getByRole('link', { name: /Join as a Vendor/ }).click();
  await expect(page).toHaveURL(/\/vendor-signup/);
  const email = uniqueEmail('vendor');
  await page.getByLabel('Business / Trading name').fill(name);
  await page.getByLabel('State / Location').fill('Kano');
  await page.getByLabel('Contact person name').fill('Musa Kabir');
  await page.getByLabel('Business e-mail').fill(email);
  await page.getByLabel('Phone / WhatsApp number').fill('+234 803 000 0000');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create Vendor Account' }).click();
  await expect(page).toHaveURL(/verify-email/);
  const mail = await latestMail('verify_email', email);
  await page.goto(`/verify-email?token=${mail.token}`);
  await expect(page.getByText('Your e-mail is confirmed')).toBeVisible();
  return email;
}

test('a vendor signs up apart from businesses, stays in the Vendor Portal, and upgrades to the full app', async ({
  page,
  request,
}) => {
  const email = await joinAsVendor(page, 'Kano Grains Wholesale');

  // signing in lands in the Vendor Portal, with none of the business menu
  await logIn(page, email);
  await expect(page.getByRole('heading', { name: 'My Vendor Business' })).toBeVisible();
  await expect(page).toHaveURL(/\/vendor$/);
  await expect(sidebar(page).getByRole('link', { name: 'Vendor Dashboard' })).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: 'Accounting' })).toHaveCount(0);
  await expectAccessible(page);

  // a reload keeps the Vendor Portal (the session restored on reload says it is a vendor)
  await page.reload();
  await expect(page.getByRole('heading', { name: 'My Vendor Business' })).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: 'Vendor Dashboard' })).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: 'Accounting' })).toHaveCount(0);

  // typing a business address goes back to the portal, and the API refuses it as well
  await page.goto('/accounting/invoices');
  await expect(page).toHaveURL(/\/vendor$/);
  await expect(page.getByRole('heading', { name: 'My Vendor Business' })).toBeVisible();
  const h = await apiLogin(request, email);
  const refused = await request.get(`${API}/accounting/invoices`, { headers: h });
  expect(refused.status()).toBe(403);
  expect(((await refused.json()) as { code: string }).code).toBe('VENDOR_ONLY');

  // the portal pages a vendor needs still open
  await page.goto('/settings/kyc');
  await expect(page).toHaveURL(/\/settings\/kyc$/);

  // upgrading opens the business app, keeping the vendor profile
  await page.goto('/vendor');
  await page.getByRole('button', { name: 'Upgrade to Full ERP' }).click();
  await expect(page.getByText(/Upgraded to full Barakah ERP/)).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: 'Accounting' })).toBeVisible();
  await page.goto('/accounting/invoices');
  await expect(page).toHaveURL(/\/accounting\/invoices$/);
  expect((await request.get(`${API}/accounting/invoices`, { headers: h })).status()).toBe(200);
});

test('an ordinary business is never sent to the Vendor Portal', async ({ page, request }) => {
  const email = await signUpAndLogIn(page, { business: 'Plain Stores', owner: 'Pat Plain' });
  await expect(sidebar(page).getByRole('link', { name: 'Accounting' })).toBeVisible();
  await page.goto('/accounting/invoices');
  await expect(page).toHaveURL(/\/accounting\/invoices$/);
  const h = await apiLogin(request, email);
  expect((await request.get(`${API}/accounting/invoices`, { headers: h })).status()).toBe(200);
});

test('a vendor is asked to pay for the vendor plan, and the plan is paid only through the payment page', async ({
  page,
}) => {
  const email = await joinAsVendor(page, 'Zaria Spices Trading');
  await logIn(page, email);
  await expect(page.getByRole('heading', { name: 'My Vendor Business' })).toBeVisible();

  // the sidebar offers the vendor plan, never the business plan a vendor cannot open
  const card = sidebar(page).getByRole('link', { name: /Vendor plan trial/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Pay to stay listed');
  await expect(sidebar(page).getByText('Choose a plan')).toHaveCount(0);

  // the portal says how long the trial lasts, and offers to pay
  await expect(page.getByText(/Free trial: 1[34] days left/)).toBeVisible();
  await expectAccessible(page);
  await page
    .getByRole('button', { name: /^Pay ₦/ })
    .first()
    .click();

  // the payment page (Paystack in real use), then back to the portal
  await expect(page).toHaveURL(/\/dev\/fake-pay/);
  await page.getByRole('button', { name: /^Pay ₦/ }).click();
  await expect(page.getByText('Payment received. Your vendor plan is active')).toBeVisible();
  await expect(page).toHaveURL(/\/vendor(\?tab=subscription)?$/);
  await expect(page.getByText(/Free trial:/)).toHaveCount(0);
  await expect(sidebar(page).getByRole('link', { name: /Vendor plan/ })).toContainText(
    /Paid · 30 days left/,
  );
});
