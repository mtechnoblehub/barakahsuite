import { execFileSync } from 'node:child_process';
import { expect, type Page, test } from '@playwright/test';
import {
  API,
  apiLogin,
  expectAccessible,
  expectNoHorizontalScroll,
  signUpAndLogIn,
} from './helpers';

test.use({ actionTimeout: 10_000 });
const DESK = { width: 1280, height: 900 };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

async function fits(page: Page, name: string) {
  await expectAccessible(page);
  await page.screenshot({ path: `e2e/.tmp/${name}.png`, fullPage: true });
  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: `e2e/.tmp/${name}-phone.png`, fullPage: true });
  await page.setViewportSize(DESK);
}

test('year-end records, the cash forecast, a guarantee called on, and its note', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESK);
  const h = await apiLogin(
    request,
    await signUpAndLogIn(page, { business: 'Amana Planning', owner: 'Hauwa Planner' }),
  );
  await page.goto('/accounting/year-end-records');
  await expect(
    page.getByRole('heading', { name: 'Segments, shares & going concern' }),
  ).toBeVisible();
  await fits(page, 'year-end-records');
  await page.goto('/accounting/cash-forecast');
  await expect(page.getByRole('heading', { name: 'Week by week' })).toBeVisible();
  await fits(page, 'cash-forecast');

  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()) as { id: string };
  };
  const party = await post('/islamic/financing/parties', {
    name: 'Bello Traders',
    kind: 'business',
  });
  const contract = await post('/islamic/financing/contracts', {
    type: 'kafala',
    side: 'provided',
    partyId: party.id,
    title: 'Guarantee for Bello Traders',
    startDate: today(),
    amountKobo: '10000000',
  });
  await post(`/islamic/financing/contracts/${contract.id}/approve`, {
    shariahApprovedBy: 'Sheikh Adviser',
    shariahReference: 'SR-9',
  });
  await page.goto(`/halal-finance/financing/${contract.id}`);
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Record', exact: true }).click();
  await dialog.getByLabel('What happened').selectOption({ label: 'We now expect to have to pay' });
  await dialog.getByLabel('Amount').fill('30000');
  await dialog.getByLabel('Why we expect to pay').fill('They missed two payments');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole('cell', { name: /We now expect to have to pay/ }).first(),
  ).toBeVisible();
  await fits(page, 'guarantee');

  const notes = await request.get(`${API}/accounting/reports/notes`, { headers: h });
  expect((await notes.json()).contingencies).toMatchObject([{ amountKobo: '7000000' }]);
});

/** The charity workspace has its own plan. Nobody is charged for it here, so the test database is told directly. */
function putOnCharityPlan(email: string) {
  execFileSync(
    'node',
    [
      '-e',
      `const { Client } = require('pg');
       (async () => {
         const c = new Client({ connectionString: 'postgres://barakah_migrator:migrator_dev@localhost:5440/barakah_e2e' });
         await c.connect();
         const r = await c.query(
           "UPDATE subscriptions SET plan_version_id = (SELECT pv.id FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id WHERE p.key = 'zakah-waqf-foundation' AND pv.is_current) WHERE tenant_id IN (SELECT tu.tenant_id FROM tenant_users tu JOIN users u ON u.id = tu.user_id WHERE u.email = $1)",
           [process.argv[1]],
         );
         await c.end();
         if (r.rowCount !== 1) process.exit(1);
       })().catch((e) => { console.error(e); process.exit(1); });`,
      email,
    ],
    { cwd: '../api', stdio: 'inherit' },
  );
}

test('regular donations: a promise is waited for, arrives once, and is on the donor’s statement', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESK);
  const email = await signUpAndLogIn(page, { business: 'Khair Trust', owner: 'Zainab Giver' });
  putOnCharityPlan(email);
  const h = await apiLogin(request, email);
  const post = async (path: string, data: object) => {
    const r = await request.post(`${API}${path}`, { headers: h, data });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()) as { id: string };
  };
  await post('/islamic/funds', {
    fundType: 'sadaqah',
    code: 'SAD',
    name: 'Relief fund',
    purpose: 'Relief for families',
  });
  const donor = await post('/islamic/donors', {
    donorType: 'individual',
    name: 'Aisha Bello',
    anonymous: false,
  });
  const dialog = page.getByRole('dialog');
  await page.goto('/foundation/donors');
  await page.getByRole('button', { name: 'Add regular donation' }).click();
  await dialog.getByLabel('Donor').selectOption({ label: 'Aisha Bello' });
  await dialog.getByLabel('Fund').selectOption({ label: 'Relief fund' });
  await dialog.getByLabel('Amount each time').fill('5000');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/1 promised and not yet recorded/)).toBeVisible();
  await fits(page, 'regular-donations');

  await page.goto(`/foundation/donors/${donor.id}`);
  const row = page.getByRole('row', { name: /Every month/ });
  await row.getByRole('button').first().click();
  await dialog.getByRole('button', { name: 'Record it' }).click();
  await dialog.getByLabel('Amount received').fill('4500');
  await dialog.getByRole('button', { name: 'Record donation' }).click();
  await expect(page.getByText('1 received, 0 missed')).toBeVisible();
  await expect(page.getByText(/^Next on/)).toBeVisible();
  const file = page.waitForEvent('download');
  await page.getByRole('button', { name: 'PDF' }).click();
  expect((await file).suggestedFilename()).toContain('Aisha Bello');
  await fits(page, 'donor');
});
