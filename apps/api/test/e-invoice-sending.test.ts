import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EInvoiceError,
  FakeEInvoiceProvider,
  InterswitchEInvoiceProvider,
} from '../src/accounting/e-invoice.provider.js';
import { EInvoiceJobs, EInvoicesService } from '../src/accounting/e-invoices.service.js';
import { loadEnv } from '../src/config/env.js';
import { auth, type Co, company, customer, enrol, P, TODAY } from './framework-helpers.js';
import { testEnv } from './helpers.js';

// Sending e-invoices to NRS: the published layout, one send for one invoice whatever goes wrong on the way, and the
// reference number and QR code on the printed invoice.

const provider = new FakeEInvoiceProvider();
beforeEach(() => {
  provider.sent.length = 0;
  provider.failNext = [];
  // the service was built with sending off, as it is unless a server is connected
  (P.app.get(EInvoicesService) as unknown as { provider: unknown }).provider = provider;
});
afterEach(() => {
  (P.app.get(EInvoicesService) as unknown as { provider: unknown }).provider = null;
});

const PATH = '/accounting/tax-compliance';
async function seller(name: string) {
  const c = await company(name);
  await P.http
    .patch('/org/settings')
    .set(auth(c.token))
    .send({ companyTaxId: '12345678-0001' })
    .expect(204);
  await enrol(c);
  return c;
}
async function invoice(c: Co, contactId: string, lines: object[], over: object = {}) {
  const d = await P.post(c.token, '/accounting/invoices', {
    contactId,
    issueDate: TODAY,
    lines,
    ...over,
  }).expect(201);
  await P.post(c.token, `/accounting/invoices/${d.body.id}/issue`).expect(200);
  return d.body.id as string;
}
const rice = { description: 'Rice', quantity: '2', unitPrice: '1000000', taxRateBp: 750 };
const prepare = (c: Co, sourceId: string, sourceType = 'sales_invoice') =>
  P.post(c.token, `${PATH}/e-invoices`, { sourceType, sourceId });
const send = (c: Co, id: string) => P.post(c.token, `${PATH}/e-invoices/${id}/send`);
const row = async (c: Co, id: string) =>
  P.asBusiness(
    c.id,
    async (tx) =>
      (await tx.query(`SELECT * FROM fiscal_invoice_submissions WHERE id = $1`, [id])).rows[0],
  );
const comeDue = (c: Co, id: string) =>
  P.asBusiness(c.id, (tx) =>
    tx.query(
      `UPDATE fiscal_invoice_submissions SET next_attempt_at = now() - interval '1 second' WHERE id = $1 AND next_attempt_at IS NOT NULL`,
      [id],
    ),
  );
const tick = () => P.app.get(EInvoiceJobs).tick();

describe('the document', () => {
  it('follows the layout NRS publishes, and adds up', async () => {
    const c = await seller('NRS-Layout');
    const item = (
      await P.post(c.token, '/accounting/items', {
        name: 'Advice',
        unitPrice: '500000',
        nrsCode: '6201',
      }).expect(201)
    ).body;
    expect(item.nrsCode).toBe('6201');
    const buyer = (
      await P.post(c.token, '/accounting/contacts', {
        name: 'Musa Traders',
        taxId: '87654321-0001',
        email: 'musa@example.ng',
        phone: '08031112222',
      }).expect(201)
    ).body.id;
    const id = await invoice(c, buyer, [
      { ...rice, discountBp: 1000 },
      { description: 'Advice', quantity: '1', unitPrice: '500000', taxRateBp: 0, itemId: item.id },
    ]);
    const lacking = await prepare(c, id).expect(422);
    expect(JSON.stringify(lacking.body)).toContain('the customer’s address');
    await P.http
      .patch(`/accounting/contacts/${buyer}`)
      .set(auth(c.token))
      .send({ address: '12 Allen Avenue, Ikeja' })
      .expect(200);
    const made = (await prepare(c, id).expect(201)).body;
    const p = (await row(c, made.id)).payload;
    expect(made.irn).toMatch(new RegExp(`^[A-Z0-9]+-6AF0BD-${TODAY.replaceAll('-', '')}$`));
    expect(p).toMatchObject({
      irn: made.irn,
      invoice_kind: 'B2B',
      invoice_type_code: '381',
      payment_status: 'PENDING',
      accounting_supplier_party: { telephone: '+2348030000000', postal_address: { country: 'NG' } },
      accounting_customer_party: { postal_address: { city_name: 'Ikeja' } },
      // 20,000 less a tenth, and 5,000 of advice without VAT
      legal_monetary_total: {
        line_extension_amount: 23000,
        tax_inclusive_amount: 24350,
        payable_amount: 24350,
      },
      tax_total: [
        {
          tax_amount: 1350,
          tax_subtotal: [
            { taxable_amount: 18000, tax_category: { id: 'STANDARD_VAT', percent: 7.5 } },
            { taxable_amount: 5000, tax_category: { id: 'ZERO_VAT', percent: 0 } },
          ],
        },
      ],
    });
    expect(p.invoice_line[0]).toMatchObject({
      hsn_code: '1006.30',
      invoiced_quantity: 2,
      discount_amount: 2000,
      line_extension_amount: 18000,
    });
    expect(p.invoice_line[1]).toMatchObject({ isic_code: '6201' });
    expect(p.invoice_line[1].hsn_code).toBeUndefined();
  });
});

describe('sending', () => {
  it('sends once, keeps the answer, and prints it on the invoice', async () => {
    const c = await seller('NRS-Send');
    const id = await invoice(c, await customer(c), [rice]);
    const { id: e, irn } = (await prepare(c, id).expect(201)).body;
    expect(provider.sent).toHaveLength(0); // preparing sends nothing
    expect((await send(c, e).expect(200)).body).toMatchObject({ status: 'accepted' });
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]).not.toHaveProperty('accounting_customer_party'); // no tax number
    await send(c, e).expect(409);
    await tick();
    expect(provider.sent).toHaveLength(1);
    const layout = await P.http
      .get(`/accounting/invoices/${id}/pdf`)
      .set(auth(c.token))
      .expect(200);
    expect(layout.headers['content-type']).toContain('pdf');
    const { DocumentsService } = await import('../src/accounting/documents.service.js');
    const doc = await P.app.get(DocumentsService).invoiceLayout(c.id, id);
    expect(doc.qr).toBe(`TEST ${irn}`);
    expect(doc.meta).toContainEqual(['NRS reference', irn]);
  });

  it('tries again by itself when it did not get through', async () => {
    const c = await seller('NRS-Retry');
    const { id } = (await prepare(c, await invoice(c, await customer(c), [rice])).expect(201)).body;
    provider.failNext = [
      new EInvoiceError('Could not sign in', 'not_sent'),
      new EInvoiceError('No answer', 'unknown'),
    ];
    expect((await send(c, id).expect(200)).body).toMatchObject({
      status: 'pending',
      waiting: true,
    });
    await tick();
    expect(provider.failNext).toHaveLength(1); // not before its time
    await comeDue(c, id);
    await tick();
    await comeDue(c, id);
    await tick();
    expect(await row(c, id)).toMatchObject({ status: 'accepted', maybe_sent: false });
    expect(provider.sent).toHaveLength(1);
  });

  it('keeps a refusal, and sends again under the same number once put right', async () => {
    const c = await seller('NRS-Refused');
    const inv = await invoice(c, await customer(c), [rice]);
    const { id, irn } = (await prepare(c, inv).expect(201)).body;
    provider.failNext = [new EInvoiceError('hsn code is not valid', 'refused')];
    expect((await send(c, id).expect(200)).body).toMatchObject({
      status: 'rejected',
      reason: 'hsn code is not valid',
    });
    await send(c, id).expect(409);
    const again = (await prepare(c, inv).expect(201)).body;
    expect(again).toMatchObject({ id, irn, attemptCount: 2 });
    expect((await send(c, id).expect(200)).body.status).toBe('accepted');
  });

  it('does not call an invoice refused when NRS may already have it', async () => {
    const c = await seller('NRS-Maybe');
    const { id } = (await prepare(c, await invoice(c, await customer(c), [rice])).expect(201)).body;
    provider.failNext = [
      new EInvoiceError('No answer', 'unknown'),
      new EInvoiceError('duplicate request', 'refused'),
    ];
    await send(c, id).expect(200);
    await comeDue(c, id);
    await tick();
    const held = await row(c, id);
    expect(held).toMatchObject({ status: 'pending', next_attempt_at: null, maybe_sent: true });
    expect(held.last_error).toContain('NRS portal');
    expect((await send(c, id).expect(409)).body.code).toBe('E_INVOICE_CHECK_FIRST');
    await P.post(c.token, `${PATH}/e-invoices/${id}/response`, {
      status: 'accepted',
      authorityReference: 'Seen on the portal',
    }).expect(200);
    expect(provider.sent).toHaveLength(0);
  });

  it('sends a credit note only after its invoice, and names it', async () => {
    const c = await seller('NRS-Credit');
    const inv = await invoice(c, await customer(c), [rice]);
    const note = (
      await P.post(c.token, '/accounting/credit-notes', {
        invoiceId: inv,
        issueDate: TODAY,
        reason: 'One bag returned',
        lines: [{ ...rice, quantity: '1' }],
      }).expect(201)
    ).body.id;
    await P.post(c.token, `/accounting/credit-notes/${note}/issue`).expect(200);
    expect((await prepare(c, note, 'credit_note').expect(409)).body.code).toBe(
      'ORIGINAL_E_INVOICE_REQUIRED',
    );
    const first = (await prepare(c, inv).expect(201)).body;
    const credit = (await prepare(c, note, 'credit_note').expect(201)).body;
    expect((await send(c, credit.id).expect(409)).body.code).toBe('ORIGINAL_NOT_ACCEPTED');
    await send(c, first.id).expect(200);
    await send(c, credit.id).expect(200);
    expect(provider.sent[1]).toMatchObject({
      invoice_type_code: '380',
      billing_reference: [{ irn: first.irn, issue_date: TODAY }],
    });
  });

  it('says so when this server is not connected to a provider', async () => {
    const c = await seller('NRS-Off');
    const { id } = (await prepare(c, await invoice(c, await customer(c), [rice])).expect(201)).body;
    (P.app.get(EInvoicesService) as unknown as { provider: unknown }).provider = null;
    expect((await send(c, id).expect(409)).body.code).toBe('E_INVOICE_SENDING_OFF');
  });
});

describe('the Interswitch connection', () => {
  it('signs in once, sends, and tells a refusal from no answer', async () => {
    const calls: string[] = [];
    const answers: Array<[number, object]> = [];
    const read = async (r: IncomingMessage) => {
      let s = '';
      for await (const x of r) s += x;
      return JSON.parse(s || '{}');
    };
    const server = createServer(async (req, res) => {
      const body = await read(req);
      calls.push(req.url!);
      const say = (status: number, b: object) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (req.url!.endsWith('/Token'))
        return body.ClientId === 'id' && body.ClientSecret === 'secret-secret'
          ? say(200, { Token: 't1', expires_in: 3600 })
          : say(401, {});
      if (req.headers.authorization !== 'Bearer t1') return say(401, {});
      const [status, b] = answers.shift()!;
      return say(status, b);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const env = loadEnv(
        testEnv({
          EINVOICE_PROVIDER: 'interswitch',
          EINVOICE_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
          EINVOICE_CLIENT_ID: 'id',
          EINVOICE_CLIENT_SECRET: 'secret-secret',
        }),
      );
      const p = new InterswitchEInvoiceProvider(env);
      answers.push(
        [201, { code: 201, data: { IRN: 'A-B-20270101', QRCodeData: 'cXI=' } }],
        [400, { code: 400, data: null, error: { details: 'tin must be at least 5' } }],
        [200, { code: 400, error: { details: 'refused inside a success' } }],
        [503, {}],
        [200, {}],
      );
      expect(await p.send({ irn: 'x' })).toEqual({ reference: 'A-B-20270101', qrCode: 'cXI=' });
      await expect(p.send({})).rejects.toMatchObject({
        kind: 'refused',
        message: 'tin must be at least 5',
      });
      await expect(p.send({})).rejects.toMatchObject({ kind: 'refused' });
      await expect(p.send({})).rejects.toMatchObject({ kind: 'unknown' });
      await expect(p.send({})).rejects.toMatchObject({ kind: 'unknown' });
      expect(calls.filter((x) => x === '/Api/SwitchTax/Token')).toHaveLength(1);
      expect(calls).toContain('/Api/SwitchTax/postInvoice');
      const wrong = new InterswitchEInvoiceProvider({ ...env, EINVOICE_CLIENT_ID: 'other' });
      await expect(wrong.send({})).rejects.toMatchObject({ kind: 'not_sent' });
    } finally {
      server.close();
    }
  });
});
