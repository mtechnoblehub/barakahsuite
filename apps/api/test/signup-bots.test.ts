import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { EmailSender, MemoryEmailSender } from '../src/auth/email-sender.js';
import { gmailInbox } from '../src/auth/signup-inbox.js';
import { loadEnv } from '../src/config/env.js';
import { configureApp } from '../src/security/http.js';
import { platformPool, testEnv } from './helpers.js';

const mail = new MemoryEmailSender();
const pool = platformPool();
let app: INestApplication;
let ip = 0;

beforeAll(async () => {
  const e = testEnv({
    RATE_LIMIT_SCALE: '1',
    RATE_LIMIT_PREFIX: `rl:t:${randomUUID()}:`,
    TRUST_PROXY_HOPS: '1',
  });
  Object.assign(process.env, e);
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(EmailSender)
    .useValue(mail)
    .compile();
  app = mod.createNestApplication();
  configureApp(app, loadEnv(e));
  await app.init();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const signUp = (email: string, over: object = {}, from = `10.9.0.${++ip}`) =>
  request(app.getHttpServer())
    .post('/auth/register')
    .set('x-forwarded-for', from)
    .send({
      state: 'Lagos',
      lga: 'Ikeja',
      businessName: 'Bot Check Co',
      ownerName: 'Owner',
      email,
      phone: '+234 803 000 0000',
      password: 'Harmattan-wind-2026',
      ...over,
    });

describe('sign-up bots', () => {
  it('answers a filled-in hidden field like a real sign-up, but creates and sends nothing', async () => {
    const blocked = async () =>
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM audit_log WHERE action = 'user.register_blocked'`,
        )
      ).rows[0].n as number;
    const before = await blocked();
    const email = `bot${randomUUID()}@example.ng`;
    const bot = await signUp(email, { website: 'https://spam.example' }).expect(201);
    const real = await signUp(`real${randomUUID()}@example.ng`, { website: '' }).expect(201);
    expect(Object.keys(bot.body)).toEqual(Object.keys(real.body));
    expect(bot.body.message).toBe(real.body.message);
    expect((await pool.query('SELECT 1 FROM users WHERE email = $1', [email])).rowCount).toBe(0);
    expect(mail.last('verify_email', email)).toBeUndefined();
    expect(await blocked()).toBe(before + 1);
  });

  it('allows 5 sign-ups an hour from one address', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await signUp(`ip${randomUUID()}@example.ng`, {}, '10.8.0.1')).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('allows 3 sign-ups a day per Gmail inbox, and does not count a refused form', async () => {
    const id = `g${randomUUID().slice(0, 8)}`;
    await signUp(`${id}@gmail.com`, { password: 'short' }).expect(422);
    await signUp(`${id}@gmail.com`).expect(201);
    await signUp(`${id}+a@gmail.com`).expect(201);
    await signUp(`${id[0]}.${id.slice(1)}@googlemail.com`).expect(201);
    await signUp(`${id}+b@gmail.com`).expect(429);
  });

  it('only joins addresses together for Gmail', () => {
    expect(gmailInbox('A.b.C+x@Gmail.com')).toBe('abc@gmail.com');
    expect(gmailInbox('a.b+x@company.ng')).toBeNull();
  });
});
