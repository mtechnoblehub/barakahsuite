import { expect, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test('cooperative route redirects to central Barakah Suite Cooperative member view', async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  const owner = await signUpAndLogIn(page, { business: 'Farmers Union', owner: 'Bala Chair' });
  const h = await apiLogin(request, owner);

  // Legacy /accounting/cooperative redirects to the member-only settings page
  await page.goto('/accounting/cooperative');
  await expect(page).toHaveURL(/\/settings\/cooperative$/);
  await expect(page.getByRole('heading', { name: 'Barakah Suite Cooperative' })).toBeVisible();

  // Companies cannot self-enable or administer the cooperative; Barakah Suite Admin enables access
  await expect(
    page.getByText(/Barakah Suite Cooperative is currently turned off for your organization/i),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Register a member' })).toHaveCount(0);
  await expectAccessible(page);

  const r = await request.get(`${API}/accounting/control-checks`, { headers: h });
  const { checks } = (await r.json()) as { checks: Array<{ agrees: boolean }> };
  expect(checks.filter((c) => !c.agrees)).toEqual([]);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/settings/cooperative');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page);
    await page.screenshot({
      path: test.info().outputPath(`cooperative-${width}.png`),
      fullPage: true,
    });
  }
});
