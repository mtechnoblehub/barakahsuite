import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { billReaderFor } from '../src/ai/ai.module.js';
import { decimal } from '../src/ai/ai.service.js';
import { ReaderUnavailable } from '../src/ai/bill-reader.js';
import { loadEnv } from '../src/config/env.js';
import { testEnv } from './helpers.js';
import {
  accountId,
  agrees,
  balance,
  type Co,
  company,
  member,
  P,
  supplier,
  TODAY,
} from './framework-helpers.js';

// The management accounting framework, phase 14: a bill filled in by AI is only ever a suggestion to a person.
process.env.AI_PROVIDER = 'fake';
process.env.AI_MONTHLY_READINGS = '3';
afterAll(() => {
  delete process.env.AI_PROVIDER;
  delete process.env.AI_MONTHLY_READINGS;
});

const pdf = (body: unknown) =>
  Buffer.from(`%PDF-1.4\n${typeof body === 'string' ? body : JSON.stringify(body)}`).toString(
    'base64',
  );
const read = (token: string, body: unknown = '', name = 'bill.pdf') =>
  P.post(token, '/accounting/ai/bill', { name, dataBase64: pdf(body) });
const turnOn = (c: Co) =>
  P.http
    .patch('/org/settings')
    .set({ Authorization: `Bearer ${c.token}` })
    .send({ aiDraftsEnabled: true })
    .expect(204);
const entries = (c: Co) =>
  P.asBusiness(
    c.id,
    async (tx) => (await tx.query(`SELECT count(*)::int AS n FROM journal_entries`)).rows[0].n,
  );

describe('bills filled in by AI', () => {
  it('is off until the company turns it on, and only for people who may record bills', async () => {
    const c = await company('Off');
    expect((await P.get(c.token, '/accounting/ai').expect(200)).body).toEqual({
      available: true,
      enabled: false,
      used: 0,
      limit: 3,
    });
    expect((await read(c.token).expect(409)).body.code).toBe('AI_OFF');
    await turnOn(c);
    await read(c.token).expect(200);
    await read(await member(c, 'employee')).expect(403);
  });

  it('fills in the form without writing a bill or an entry; the saved bill passes the usual approval', async () => {
    const c = await company('Reads');
    await turnOn(c);
    const approver = await member(c, 'accountant');
    await P.put(c.token, '/workflow/settings/bill', { enabled: true }).expect(204);
    const contactId = await supplier(c);
    const name = (await P.get(c.token, `/accounting/contacts/${contactId}`).expect(200)).body
      .name as string;
    const expense = await accountId(c, `type='expense' AND subtype='operating'`);
    const code = await P.asBusiness(
      c.id,
      async (tx) =>
        (await tx.query(`SELECT code FROM accounts WHERE id=$1`, [expense])).rows[0].code,
    );
    const before = await entries(c);
    const d = (
      await read(c.token, {
        supplierName: `${name.toUpperCase()} NIG. LTD`,
        supplierRef: 'A-77',
        billDate: TODAY,
        total: '10,750.00',
        lines: [
          {
            description: 'Paper',
            quantity: '2',
            unitPrice: '5,000.00',
            vatPercent: '7.5',
            accountCode: code,
          },
        ],
      }).expect(200)
    ).body;
    expect(d).toMatchObject({
      supplier: { contactId },
      supplierRef: 'A-77',
      billDate: TODAY,
      currency: 'NGN',
      warnings: [],
      lines: [{ quantity: '2', unitPrice: '500000', taxRateBp: 750, accountId: expense }],
    });
    expect((await P.get(c.token, '/accounting/bills').expect(200)).body.bills).toEqual([]);
    expect(await entries(c)).toBe(before);

    const body = {
      contactId,
      billDate: d.billDate,
      supplierRef: d.supplierRef,
      aiReadingId: d.readingId,
      lines: d.lines,
    };
    const b = (await P.post(c.token, '/accounting/bills', body).expect(201)).body;
    expect(b.aiDocument).toBe('bill.pdf');
    expect(b.status).toBe('draft');
    expect(await entries(c)).toBe(before);
    await P.post(c.token, `/accounting/bills/${b.id}/post`).expect(409);
    // the rules for any other bill hold: its document has to be there before it is submitted
    await P.post(c.token, `/workflow/instances/${b.workflowId}/submit`, {})
      .expect(422)
      .expect((r) => expect(r.body.code).toBe('DOCUMENT_REQUIRED'));
    await P.post(c.token, `/attachments/bill/${b.id}`, {
      name: 'bill.pdf',
      dataBase64: pdf('the bill'),
    }).expect(201);
    await P.post(c.token, `/workflow/instances/${b.workflowId}/submit`, {}).expect(200);
    await P.post(approver, `/workflow/instances/${b.workflowId}/approve`, {}).expect(200);
    if ((await P.get(c.token, `/accounting/bills/${b.id}`)).body.status === 'draft')
      await P.post(c.token, `/accounting/bills/${b.id}/post`).expect(200);
    expect(await balance(c, 'AP_CONTROL')).toBe(-1_075_000n);
    await agrees(c);
  });

  it('says what it could not check, and never guesses', async () => {
    const c = await company('Doubts');
    await turnOn(c);
    const d = (
      await read(c.token, {
        supplierName: 'Nobody We Know',
        billDate: '2026-02-31',
        currency: 'USD',
        total: '999.00',
        lines: [
          {
            description: 'Thing',
            quantity: 'two',
            unitPrice: '-5',
            vatPercent: '0',
            accountCode: '9999',
          },
        ],
      }).expect(200)
    ).body;
    expect(d.supplier.contactId).toBeNull();
    expect(d.billDate).toBeNull();
    expect(d.lines[0]).toMatchObject({ quantity: '1', unitPrice: '0', accountId: null });
    const said = d.warnings.join(' ');
    for (const w of ['not matched', 'date was not found', 'USD', 'could not be read', 'add up'])
      expect(said).toContain(w);
  });

  it('counts what was read against the month, but not what the service could not take', async () => {
    const c = await company('Limits');
    await turnOn(c);
    expect((await read(c.token, 'busy').expect(503)).body.code).toBe('AI_BUSY');
    expect((await read(c.token, 'unreadable').expect(422)).body.code).toBe('AI_COULD_NOT_READ');
    expect((await read(c.token, { isBill: false }).expect(422)).body.code).toBe(
      'AI_COULD_NOT_READ',
    );
    await read(c.token).expect(200);
    expect((await read(c.token).expect(429)).body.code).toBe('AI_LIMIT');
    expect((await P.get(c.token, '/accounting/ai').expect(200)).body.used).toBe(3);
    await read(c.token, '', 'notes.docx').expect(422);
  });

  it('keeps a reading to the business and the person it was made for', async () => {
    const [a, b] = [await company('Mine'), await company('Theirs')];
    await turnOn(a);
    const d = (await read(a.token).expect(200)).body;
    const r = await P.post(b.token, '/accounting/bills', {
      contactId: await supplier(b),
      billDate: TODAY,
      aiReadingId: d.readingId,
      lines: [
        {
          description: 'X',
          quantity: '1',
          unitPrice: '100',
          taxRateBp: 0,
          accountId: await accountId(b, `type='expense' AND subtype='operating'`),
        },
      ],
    }).expect(201);
    expect(r.body.aiDocument).toBeNull();
    const seen = await P.asBusiness(
      b.id,
      async (tx) => (await tx.query(`SELECT id FROM ai_readings`)).rows,
    );
    expect(seen).toEqual([]);
  });

  it('reads plain amounts only', () => {
    expect(decimal('1,250.005', 2)).toBe(125001n);
    expect(decimal('7.5', 2)).toBe(750n);
    for (const x of ['', '-1', '1e5', 'NGN 5']) expect(decimal(x, 2)).toBeNull();
  });
});

describe('the Anthropic service', () => {
  it('needs a key, and the pretend reader is never used in production', () => {
    expect(() => loadEnv(testEnv({ AI_PROVIDER: 'claude' }))).toThrow(/ANTHROPIC_API_KEY/);
    expect(billReaderFor({ ...loadEnv(testEnv()), AI_PROVIDER: 'off' })).toBeNull();
    expect(
      billReaderFor({ ...loadEnv(testEnv()), AI_PROVIDER: 'fake', NODE_ENV: 'production' }),
    ).toBeNull();
  });

  it('is sent the document and the account list, and its answers and failures are understood', async () => {
    const bill = {
      isBill: true,
      supplierName: 'A',
      supplierRef: '',
      billDate: '',
      dueDate: '',
      currency: 'NGN',
      total: '1',
      lines: [],
    };
    const reply = (text: string, stop_reason = 'end_turn') => ({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [{ type: 'text', text }],
      stop_reason,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    let next: { status: number; body: unknown } = { status: 200, body: {} };
    let sent: any;
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (x) => (raw += x));
      req.on('end', () => {
        sent = JSON.parse(raw);
        res.writeHead(next.status, {
          'content-type': 'application/json',
          'x-should-retry': 'false',
        });
        res.end(JSON.stringify(next.body));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const was = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const reader = billReaderFor(
        loadEnv(testEnv({ AI_PROVIDER: 'claude', ANTHROPIC_API_KEY: 'test-key-not-real' })),
      )!;
      const ask = () =>
        reader.read({
          mime: 'application/pdf',
          content: Buffer.from('%PDF-'),
          accounts: [{ code: '6101', name: 'Rent' }],
        });
      next = { status: 200, body: reply(JSON.stringify(bill)) };
      expect(await ask()).toEqual(bill);
      expect(sent.messages[0].content[0].type).toBe('document');
      expect(sent.messages[0].content[1].text).toContain('6101 Rent');
      expect(sent.output_config.format.type).toBe('json_schema');

      next = { status: 200, body: reply(JSON.stringify(bill), 'refusal') };
      expect(await ask()).toBeNull();
      next = { status: 200, body: reply('{"isBill": tr', 'max_tokens') };
      expect(await ask()).toBeNull();
      const error = (status: number, type: string, message: string) => ({
        status,
        body: { type: 'error', error: { type, message } },
      });
      next = error(400, 'invalid_request_error', 'The PDF is not valid');
      expect(await ask()).toBeNull();
      next = error(400, 'invalid_request_error', 'Your credit balance is too low');
      await expect(ask()).rejects.toBeInstanceOf(ReaderUnavailable);
      next = error(401, 'authentication_error', 'invalid x-api-key');
      await expect(ask()).rejects.toBeInstanceOf(ReaderUnavailable);
      next = error(529, 'overloaded_error', 'Overloaded');
      await expect(ask()).rejects.toBeInstanceOf(ReaderUnavailable);
    } finally {
      if (was === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = was;
      server.close();
    }
  });
});
