import { describe, expect, it } from 'vitest';
import {
  accBalance,
  accountId,
  agrees,
  bill,
  company,
  member,
  P,
  sale,
  TODAY,
} from './framework-helpers.js';

describe('Wave 1 critical accounting controls', () => {
  it('AR/AP set-off allocates directly against individual invoice & bill, reconciles GL, and requires 2nd-person approval when another approver exists', async () => {
    const c = await company('W1-Offset');
    const secondToken = await member(c, 'accountant');

    // Create dual party (customer + supplier)
    const contact = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Dual Party Ltd',
        isCustomer: true,
        isSupplier: true,
      }).expect(201)
    ).body;

    // Issue ₦100,000 invoice and ₦60,000 bill
    const inv = await sale(c, contact.id, '100000');
    const expId = await accountId(c, `code = '6205'`);
    const bl = await bill(c, contact.id, {
      description: 'Supplies',
      quantity: '1',
      unitPrice: '6000000',
      accountId: expId,
    });

    // First user requests set-off of ₦60,000 -> must wait for 2nd-person approval
    const req = (
      await P.post(c.token, '/accounting/treasury/ar-ap-offsets', {
        contactId: contact.id,
        date: TODAY,
        amountKobo: '6000000',
        agreementRef: 'SETOFF-2027-01',
      }).expect(201)
    ).body;
    expect(req.approval).toBe('requested');

    // Same user cannot self-approve
    await P.post(c.token, `/accounting/posting-requests/${req.requestId}/decide`, {
      decision: 'approved',
    }).expect(403);

    // Second approver approves -> posts GL + allocates against invoice & bill
    const approved = (
      await P.post(secondToken, `/accounting/posting-requests/${req.requestId}/decide`, {
        decision: 'approved',
      }).expect(200)
    ).body;
    const offsetId = approved.result.id as string;

    // Individual bill is now paid (0 outstanding) and invoice is partially_paid (₦40,000 outstanding)
    const invAfter = (await P.get(c.token, `/accounting/invoices/${inv.id}`).expect(200)).body;
    const billAfter = (await P.get(c.token, `/accounting/bills/${bl.id}`).expect(200)).body;
    expect(invAfter.outstanding).toBe('4000000');
    expect(invAfter.status).toBe('partially_paid');
    expect(billAfter.outstanding).toBe('0');
    expect(billAfter.status).toBe('paid');

    // Control checks still agree with GL
    await agrees(c);

    // Reversing the set-off reopens both invoice and bill
    await P.post(secondToken, `/accounting/treasury/ar-ap-offsets/${offsetId}/reverse`, {
      reason: 'Agreement cancelled',
    }).expect(200);
    const invReopened = (await P.get(c.token, `/accounting/invoices/${inv.id}`).expect(200)).body;
    const billReopened = (await P.get(c.token, `/accounting/bills/${bl.id}`).expect(200)).body;
    expect(invReopened.outstanding).toBe('10000000');
    expect(billReopened.outstanding).toBe('6000000');
    await agrees(c);
  });

  it('Bank reconciliation supports draft -> submitted -> finished and blocks self-approval when another approver exists', async () => {
    const c = await company('W1-BankRecon');
    const secondToken = await member(c, 'accountant');

    const bank = (
      await P.post(c.token, '/accounting/bank-accounts', {
        name: 'W1 Operating Bank',
        bankName: 'Jaiz Bank',
        accountNumber: '0001234567',
      }).expect(201)
    ).body;

    // Start reconciliation at 0 balance
    const recon = (
      await P.post(c.token, `/accounting/bank-accounts/${bank.id}/reconciliations`, {
        asOf: TODAY,
        statementBalance: '0',
      }).expect(201)
    ).body;
    expect(recon.status).toBe('draft');

    // Submit for review
    const submitted = (
      await P.post(c.token, `/accounting/reconciliations/${recon.id}/submit`).expect(200)
    ).body;
    expect(submitted.status).toBe('submitted');

    // Preparer cannot self-approve when another approver exists
    const selfFinish = await P.post(c.token, `/accounting/reconciliations/${recon.id}/finish`);
    expect(selfFinish.status).toBe(403);
    expect(selfFinish.body.code).toBe('SAME_PERSON');

    // Second approver approves and locks it
    const finished = (
      await P.post(secondToken, `/accounting/reconciliations/${recon.id}/finish`).expect(200)
    ).body;
    expect(finished.status).toBe('finished');
  });

  it('Islamic Purification supports TX159 (7402/2408) + TX160 (2408/Bank) with Shariah approval workflow', async () => {
    const c = await company('W1-Purify');
    const reviewerToken = await member(c, 'shariah_reviewer');

    // TX159: Request purification designation -> waits for Shariah reviewer
    const desigReq = (
      await P.post(c.token, '/islamic/purification', {
        direction: 'designation',
        amountKobo: '250000',
        entryDate: TODAY,
        sourceOrRecipient: 'Non-compliant bank interest',
        notes: 'Designate for charity under Shariah ruling',
        method: 'bank_transfer',
      }).expect(201)
    ).body;
    expect(desigReq.status).toBe('pending_shariah');
    expect(desigReq.entryId).toBeNull();

    // Preparer cannot self-approve
    await P.post(c.token, `/islamic/purification/${desigReq.id}/decide`, {
      decision: 'approve',
    }).expect(403);

    // Shariah reviewer approves -> posts DR 7402 / CR 2408
    const desigPosted = (
      await P.post(reviewerToken, `/islamic/purification/${desigReq.id}/decide`, {
        decision: 'approve',
        shariahReference: 'SH-RULING-2027-01',
      }).expect(200)
    ).body;
    expect(desigPosted.status).toBe('posted');
    expect(desigPosted.entryId).toBeTruthy();

    const id7402 = await accountId(c, `code = '7402'`);
    const id2408 = await accountId(c, `code = '2408'`);
    expect(await accBalance(c, id7402)).toBe(250000n);
    expect(await accBalance(c, id2408)).toBe(-250000n);

    // TX160: Request disbursement -> Shariah reviewer approves -> posts DR 2408 / CR Bank
    const disbReq = (
      await P.post(c.token, '/islamic/purification', {
        direction: 'disbursement',
        amountKobo: '250000',
        entryDate: TODAY,
        sourceOrRecipient: 'Community Clinic Charity',
        notes: 'Remit purified sum to clinic',
        method: 'bank_transfer',
      }).expect(201)
    ).body;
    expect(disbReq.status).toBe('pending_shariah');

    await P.post(reviewerToken, `/islamic/purification/${disbReq.id}/decide`, {
      decision: 'approve',
      shariahReference: 'SH-RULING-2027-02',
    }).expect(200);

    // 2408 charity payable is now settled to zero and control check agrees
    expect(await accBalance(c, id2408)).toBe(0n);
    await agrees(c);
  });
});
