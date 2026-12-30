import { execFileSync } from 'node:child_process';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { expectAccessible, expectNoHorizontalScroll, signUpAndLogIn, totp } from './helpers';

const ADMIN = 'http://localhost:3103';

function createStaff(email: string, name = 'Sade Platform', role?: string) {
  const out = execFileSync(
    'pnpm',
    [
      '--filter',
      '@barakah/api',
      'platform:create-staff',
      '--email',
      email,
      '--name',
      name,
      ...(role ? ['--role', role] : []),
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_APP_URL: 'postgres://barakah_app:app_dev@localhost:5440/barakah_e2e',
        DATABASE_PLATFORM_URL:
          'postgres://barakah_platform:platform_dev@localhost:5440/barakah_e2e',
        JWT_SECRET: 'e2e-only-secret-e2e-only-secret-0123456789',
        TOTP_ENC_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      },
    },
  );
  const password = /Password:\s+(\S+)/.exec(out)?.[1];
  const secret = /Authenticator secret:\s+(\S+)/.exec(out)?.[1];
  if (!password || !secret) throw new Error(`The staff command printed no credentials:\n${out}`);
  return { email, password, secret };
}
let n = 0;
/** A table row's actions sit behind its three-dot button: open it and press the action. */
async function rowAction(page: Page, row: Locator, action: string) {
  await row.getByRole('button', { name: /^Actions:/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: action, exact: true }).click();
}

/** Whether a row offers an action: open its menu, look, close it again. */
async function expectRowAction(page: Page, row: Locator, action: string) {
  await row.getByRole('button', { name: /^Actions:/ }).click();
  await expect(
    page.getByRole('dialog').getByRole('button', { name: action, exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

const staffEmail = () => `staff.${Date.now()}.${++n}@barakah.test`;

async function signIn(page: Page, s: { email: string; password: string; secret: string }) {
  await page.goto(`${ADMIN}/login`);
  await page.getByLabel('Email').fill(s.email);
  await page.getByLabel('Password').fill(s.password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Two-step check' })).toBeVisible();
  await page.getByLabel('Code').fill(totp(s.secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(
    page.getByRole('heading', { name: /^Good (morning|afternoon|evening),/ }),
  ).toBeVisible();
}

const OUT = '/private/tmp/claude-501/s/995025710246/scratchpad/cmp/';
async function compare(page: Page, base: string, paths: string[], tag: string) {
  const report: string[] = [];
  const cells: string[] = [];
  for (const path of paths) {
    await page.goto(base + path);
    await page.locator('#main').first().waitFor();
    await page.waitForTimeout(1300);
    const wide = () =>
      page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const main = page.locator('#main').first();
    const after = await main.screenshot();
    const aw = await wide();
    const n = await page.evaluate(() => {
      let c = 0;
      const walk = (o: CSSStyleSheet | CSSGroupingRule) => {
        for (let i = o.cssRules.length - 1; i >= 0; i--) {
          const r = o.cssRules[i]!;
          if (
            r instanceof CSSStyleRule &&
            r.selectorText.startsWith(':where(') &&
            /\.(stack|row)\b/.test(r.selectorText)
          ) {
            o.deleteRule(i);
            c++;
          }
        }
      };
      for (const s of document.styleSheets) walk(s);
      return c;
    });
    const before = await main.screenshot();
    report.push(
      `${path} rules=${n} overflow before=${await wide()} after=${aw} same=${before.equals(after)}`,
    );
    if (!before.equals(after))
      cells.push(
        `<div><b>${path}</b><br><img src="data:image/png;base64,${before.toString('base64')}"><img src="data:image/png;base64,${after.toString('base64')}"></div>`,
      );
  }
  console.log(report.join('\n'));
  const p = await page.context().newPage();
  await p.setViewportSize({ width: 1240, height: 800 });
  for (let i = 0; i < cells.length; i += 6) {
    await p.setContent(
      `<style>body{margin:4px;font:13px sans-serif;columns:2}div{break-inside:avoid;margin-bottom:10px}img{width:49%;vertical-align:top;border:1px solid red;box-sizing:border-box}</style>${cells.slice(i, i + 6).join('')}`,
    );
    await p.screenshot({ path: `${OUT}${tag}-${i / 6}.png`, fullPage: true });
  }
  await p.close();
}
const WEB = [
  'accounting/petty-cash',
  'accounting/schedules',
  'accounting/vouchers',
  'accounting/memorandum',
  'accounting/treasury-controls',
  'accounting/standards',
  'accounting/group',
  'accounting/cooperative',
  'accounting/commission',
  'accounting/marketplaces',
  'accounting/recurring',
  'accounting/fiscal-years',
  'accounting/quick-sale',
  'accounting/receipts/new',
  'accounting/journal-entries/new',
  'accounting/reports',
  'accounting/customers',
  'settings/company',
  'settings/developer',
  'settings/payment-methods',
  'settings/attendance-devices',
  'banking/settlements',
  'banking/virtual-account',
  'crm',
  'hr',
  'payroll/structures',
  'payroll/statutory',
  'payroll',
  'foundation/listing',
].map((x) => '/' + x);
test('cards', async ({ page }) => {
  await signUpAndLogIn(page, { business: 'Card Co', owner: 'Lami Look' });
  for (const [tag, w] of [
    ['desk', 1280],
    ['phone', 390],
  ] as const) {
    await page.setViewportSize({ width: w, height: 1000 });
    for (const x of [
      'accounting/management',
      'accounting/tax-compliance',
      'halal-finance/institutional',
    ]) {
      await page.goto('/' + x);
      await page.waitForTimeout(1500);
      await page
        .locator('h1')
        .first()
        .evaluate((e) => e.scrollIntoView());
      await page.screenshot({ path: `${OUT}card-${x.split('/')[1]}-${tag}.png` });
    }
  }
});
