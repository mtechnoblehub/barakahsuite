import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lagosDate } from '../src/accounting/sales.service.js';
import { bootPlatform, PASSWORD, type Platform } from './platform-helpers.js';

let P: Platform;
const TODAY = lagosDate(new Date());

beforeAll(async () => {
  P = await bootPlatform();
}, 30_000);

afterAll(async () => {
  await P?.close();
});

describe('Product refinements (WHT quick sale, external commission, marketplace sync, admin toggles & cooperative)', () => {
  it('supports WHT on Quick Sale, external invoice-linked commission under Expenses, marketplace order sync, and Admin toggles for Till Count & Cooperative', async () => {
    const admin = await P.staff('super_admin', 'Feature Admin');
    const b = await P.business(`Refinements Co ${Date.now()}`, { confirm: true });
    const login = await P.http
      .post('/auth/login')
      .send({ email: b.email, password: PASSWORD })
      .expect(200);
    const token = login.body.accessToken as string;

    // 1. Quick Sale with 5% WHT: total ₦10,000, WHT ₦500, collectible cash ₦9,500
    const qs = await P.post(token, '/accounting/quick-sales', {
      method: 'cash',
      amountTendered: '950000',
      lines: [
        {
          description: 'Consulting service',
          quantity: '1',
          unitPrice: '1000000',
          discountBp: 0,
          taxRateBp: 0,
          whtRateBp: 500,
        },
      ],
    }).expect(201);
    expect(qs.body.invoice.totals.total).toBe('950000');
    expect(qs.body.invoice.totals.wht).toBe('50000');
    expect(qs.body.receipt.amount).toBe('950000');

    // 2. External person (not on system) commission attached to that invoice -> shows under Expenses
    const ext = await P.post(token, '/accounting/external-commissions', {
      payeeName: 'Malam Musa Broker',
      payeePhone: '08099998888',
      invoiceId: qs.body.invoice.id,
      amountKobo: '50000',
      paymentDate: TODAY,
      method: 'cash',
      notes: 'Referral brokerage',
    }).expect(201);
    expect(ext.body.number).toMatch(/^ECOM-/);

    const expList = await P.get(token, '/accounting/expenses').expect(200);
    const extHit = expList.body.expenses.find(
      (e: { id: string; source?: string }) => e.id === ext.body.id,
    );
    expect(extHit).toBeDefined();
    expect(extHit.source).toBe('external_commission');

    // 3. Marketplace integration (Jumia) syncing an order -> creates Invoice + Receipt automatically
    const mkt = await P.post(token, '/accounting/marketplace-integrations', {
      provider: 'jumia',
      storeName: 'Barakah Jumia Store',
      apiKey: 'jumia_live_1234567890',
      syncInventory: true,
      autoInvoice: true,
      autoReceipt: true,
    }).expect(201);

    const synced = await P.post(
      token,
      `/accounting/marketplace-integrations/${mkt.body.id}/sync-order`,
      {
        orderRef: `JM-${Date.now()}`,
        method: 'bank_transfer',
        lines: [
          {
            description: 'Kuli Kuli Pack',
            quantity: '2',
            unitPrice: '150000',
            taxRateBp: 0,
          },
        ],
      },
    ).expect(201);
    expect(synced.body.invoiceId).toBeTruthy();
    expect(synced.body.receiptId).toBeTruthy();

    // 4. Admin Console toggles Till Count off and Cooperative on
    const f0 = await P.get(token, '/accounting/features');
    expect(f0.status, JSON.stringify(f0.body)).toBe(200);
    expect(f0.body).toEqual({ tillCountEnabled: true, cooperativeEnabled: false });

    await P.http
      .patch(`/admin/companies/${b.id}/features`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ tillCountEnabled: false, cooperativeEnabled: true })
      .expect(200);

    const f1 = await P.get(token, '/accounting/features').expect(200);
    expect(f1.body).toEqual({ tillCountEnabled: false, cooperativeEnabled: true });

    // 5. Organization joins Barakah Cooperative as a member & records Savings + Ajo under Savings
    await P.post(token, '/accounting/cooperative-membership/join', {
      notes: 'Monthly Ajo group',
    }).expect(201);

    await P.post(token, '/accounting/cooperative-membership/savings', {
      kind: 'savings',
      amountKobo: '500000',
      contributionDate: TODAY,
    }).expect(201);

    await P.post(token, '/accounting/cooperative-membership/savings', {
      kind: 'ajo_collection',
      amountKobo: '250000',
      contributionDate: TODAY,
    }).expect(201);

    // Admin sees member in Cooperative directory and approves membership
    const members = await P.get(admin.token, '/admin/cooperative/members').expect(200);
    const mem = members.body.members.find((m: { tenantId: string }) => m.tenantId === b.id);
    expect(mem).toBeDefined();
    expect(mem.savingsKobo).toBe('500000');
    expect(mem.ajoKobo).toBe('250000');

    await P.http
      .patch(`/admin/cooperative/members/${b.id}`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'active' })
      .expect(200);

    const coopAfter = await P.get(token, '/accounting/cooperative-membership').expect(200);
    expect(coopAfter.body.membership.status).toBe('active');
    expect(coopAfter.body.totals.combinedKobo).toBe('750000');
  });
});
