import { describe, expect, it } from 'vitest';
import {
  accountId,
  agrees,
  auth,
  bill,
  type Co,
  company,
  P,
  sale,
  TODAY,
} from './framework-helpers.js';

const approve = async (c: Co, workflowId: string | null) => {
  if (!workflowId) return;
  await P.post(c.token, `/workflow/instances/${workflowId}/submit`).expect(200);
  await P.post(c.token, `/workflow/instances/${workflowId}/approve`).expect(200);
};

describe('Tier 1 operational workflows', () => {
  it('supports batch journal posting, non-posting quotes/proforma conversion, and migration completeness check', async () => {
    const c = await company('T1-Ops');
    const cashId = await accountId(c, `code = '1101'`);
    const expId = await accountId(c, `code = '6205'`);
    const revId = await accountId(c, `code = '4101'`);

    // 1. Create two draft manual journals and batch-post them in one call
    const j1 = (
      await P.post(c.token, '/accounting/journals', {
        date: TODAY,
        memo: 'Batch journal 1',
        lines: [
          { accountId: expId, debit: '500000', credit: '0' },
          { accountId: cashId, debit: '0', credit: '500000' },
        ],
      }).expect(201)
    ).body;
    const j2 = (
      await P.post(c.token, '/accounting/journals', {
        date: TODAY,
        memo: 'Batch journal 2',
        lines: [
          { accountId: cashId, debit: '750000', credit: '0' },
          { accountId: revId, debit: '0', credit: '750000' },
        ],
      }).expect(201)
    ).body;

    await approve(c, j1.workflowId);
    await approve(c, j2.workflowId);

    const batchRes = (
      await P.post(c.token, '/accounting/journals/batch-post', {
        journalIds: [j1.id, j2.id],
      }).expect(200)
    ).body;
    expect(batchRes.posted.length).toBe(2);
    expect(batchRes.failed.length).toBe(0);

    // 2. Non-posting Quote & Proforma (TX206) -> ZERO GL impact until converted & posted
    const customer = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Quote Buyer Ltd',
        isCustomer: true,
      }).expect(201)
    ).body;

    const glBefore = (
      await P.get(c.token, `/accounting/reports/trial-balance?asOf=${TODAY}`).expect(200)
    ).body;

    const quote = (
      await P.post(c.token, '/accounting/quotes', {
        kind: 'proforma',
        contactId: customer.id,
        issueDate: TODAY,
        validUntil: TODAY,
        currency: 'NGN',
        notes: 'Valid 14 days',
        lines: [
          {
            description: 'Consulting retainer',
            quantity: '2',
            unitPrice: '2500000',
            taxRateBp: 750,
          },
        ],
      }).expect(201)
    ).body;
    expect(quote.number).toMatch(/^PRF-/);
    expect(quote.status).toBe('draft');

    // Trial balance unchanged after creating proforma
    const glAfterQuote = (
      await P.get(c.token, `/accounting/reports/trial-balance?asOf=${TODAY}`).expect(200)
    ).body;
    expect(glAfterQuote.totalDebit).toBe(glBefore.totalDebit);
    expect(glAfterQuote.totalCredit).toBe(glBefore.totalCredit);

    // Status transitions & convert to draft invoice
    await P.http
      .patch(`/accounting/quotes/${quote.id}/status`)
      .set(auth(c.token))
      .send({ status: 'sent' })
      .expect(200);
    await P.http
      .patch(`/accounting/quotes/${quote.id}/status`)
      .set(auth(c.token))
      .send({ status: 'accepted' })
      .expect(200);
    const converted = (
      await P.post(c.token, `/accounting/quotes/${quote.id}/convert`, {}).expect(200)
    ).body;
    expect(converted.status).toBe('converted');
    expect(converted.invoiceId).toBeTruthy();

    const listQuotes = (await P.get(c.token, '/accounting/quotes').expect(200)).body;
    expect(
      listQuotes.quotes.some(
        (q: { id: string; status: string }) => q.id === quote.id && q.status === 'converted',
      ),
    ).toBe(true);

    // 3. Migration / opening-balance completeness check
    const mig = (await P.get(c.token, '/accounting/periods/migration-check').expect(200)).body;
    expect(mig.openingBalanced).toBe(true);
    expect(mig.controls.inventoryAgrees).toBe(true);
  });

  it('handles invoice/bill disputes, AP payment allocation moves without extra GL cash entries, remittance PDF, and bank recon export', async () => {
    const c = await company('T1-Dispute');
    const expId = await accountId(c, `code = '6205'`);
    const contact = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Vendor & Buyer Co',
        isCustomer: true,
        isSupplier: true,
      }).expect(201)
    ).body;

    // 1. Invoice dispute toggle
    const inv = await sale(c, contact.id, '50000');
    const dispInv = (
      await P.post(c.token, `/accounting/invoices/${inv.id}/dispute`, {
        disputed: true,
        reason: 'Quantity mismatch on delivery note',
      }).expect(200)
    ).body;
    expect(dispInv.disputed).toBe(true);
    expect(dispInv.reason).toBe('Quantity mismatch on delivery note');

    // 2. Two bills + supplier payment allocated to Bill 1 -> move allocation to Bill 2
    const b1 = await bill(c, contact.id, {
      description: 'Supply batch 1',
      quantity: '1',
      unitPrice: '3000000',
      accountId: expId,
    });
    const b2 = await bill(c, contact.id, {
      description: 'Supply batch 2',
      quantity: '1',
      unitPrice: '3000000',
      accountId: expId,
    });

    const pay = (
      await P.post(c.token, '/accounting/supplier-payments', {
        contactId: contact.id,
        paymentDate: TODAY,
        amount: '3000000',
        method: 'cash',
        allocations: [{ billId: b1.id, amount: '3000000' }],
      }).expect(201)
    ).body;
    if (pay.workflowId) await approve(c, pay.workflowId);
    if (pay.status !== 'posted') {
      await P.post(c.token, `/accounting/supplier-payments/${pay.id}/post`, {}).expect(200);
    }

    // Dispute Bill 2 -> move-allocation to Bill 2 must be blocked (409 BILL_DISPUTED)
    await P.post(c.token, `/accounting/bills/${b2.id}/dispute`, {
      disputed: true,
      reason: 'Damaged items',
    }).expect(200);

    await P.post(c.token, `/accounting/supplier-payments/${pay.id}/move-allocation`, {
      fromBillId: b1.id,
      toBillId: b2.id,
      amount: '3000000',
    }).expect(409);

    // Clear dispute on Bill 2 -> move allocation succeeds with 0 new GL entries
    await P.post(c.token, `/accounting/bills/${b2.id}/dispute`, {
      disputed: false,
    }).expect(200);

    const moved = (
      await P.post(c.token, `/accounting/supplier-payments/${pay.id}/move-allocation`, {
        fromBillId: b1.id,
        toBillId: b2.id,
        amount: '3000000',
      }).expect(200)
    ).body;
    expect(moved.amount).toBe('3000000');

    const b1After = (await P.get(c.token, `/accounting/bills/${b1.id}`).expect(200)).body;
    const b2After = (await P.get(c.token, `/accounting/bills/${b2.id}`).expect(200)).body;
    expect(b1After.status).toBe('open');
    expect(b2After.status).toBe('paid');
    await agrees(c);

    // 3. Remittance advice PDF download
    const remRes = await P.get(
      c.token,
      `/accounting/supplier-payments/${pay.id}/remittance.pdf`,
    ).expect(200);
    expect(remRes.headers['content-type']).toContain('application/pdf');

    // 4. Bank reconciliation PDF & CSV export
    const banks = (await P.get(c.token, '/accounting/bank-accounts').expect(200)).body.bankAccounts;
    const recon = (
      await P.post(c.token, `/accounting/bank-accounts/${banks[0].id}/reconciliations`, {
        asOf: TODAY,
        statementBalance: '0',
      }).expect(201)
    ).body;

    const reconPdf = await P.get(
      c.token,
      `/accounting/reconciliations/${recon.id}/export?format=pdf`,
    ).expect(200);
    expect(reconPdf.headers['content-type']).toContain('application/pdf');

    const reconCsv = await P.get(
      c.token,
      `/accounting/reconciliations/${recon.id}/export?format=csv`,
    ).expect(200);
    expect(reconCsv.headers['content-type']).toContain('text/csv');
    expect(reconCsv.text).toContain('Bank statement balance');
  });
});
