import { expect, test } from '@playwright/test';
import { expectAccessible } from './helpers';

test('the public page of a job opens once the job has loaded', async ({ page }) => {
  await page.route('**/public/careers/sample-job', (route) =>
    route.fulfill({
      json: {
        company: { name: 'Hiring Co', state: 'Lagos' },
        title: 'Store keeper',
        department: null,
        description: 'Looks after the store.',
        requirements: null,
        employmentType: 'full_time',
        location: 'Lagos',
        deadline: null,
        positions: 1,
        salary: null,
        questions: [],
        open: true,
      },
      headers: { 'access-control-allow-origin': '*' },
    }),
  );
  await page.goto('/careers/sample-job');
  await expect(page.getByRole('heading', { name: 'Store keeper' })).toBeVisible();
  await expectAccessible(page);
});
