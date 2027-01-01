import { z } from 'zod';

const base = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_APP_URL: z.string().url(),

  DB_POOL_MAX: z.coerce.number().int().min(5).max(100).default(25),

  DATABASE_PLATFORM_URL: z.string().url().optional(),

  PLATFORM_JWT_SECRET: z.string().min(32).optional(),

  // how long a staff member may be idle before the console signs them out (SEC-12): the one value behind the
  // console's timer and its wording, which the API sends with every staff session
  ADMIN_IDLE_SECONDS: z.coerce
    .number()
    .int()
    .min(10)
    .max(4 * 3600)
    .default(900),
  ADMIN_BASE_URL: z.string().url().default('http://localhost:3003'),
  PARTNER_BASE_URL: z.string().url().default('http://localhost:3004'),

  DATABASE_WORKER_URL: z.string().url().optional(),

  JOBS_ENABLED: z.enum(['true', 'false']).default('false'),

  // Funding eligibility gate (Barakah Amanah Index). Defaults are the specified rules: score 75+, 90 days of
  // history, 75+ held for 30 days. Set all three to 0 to open funding applications to every business while testing.
  FUNDING_MIN_AMANAH_SCORE: z.coerce.number().min(0).max(100).default(75),
  FUNDING_MIN_HISTORY_DAYS: z.coerce.number().int().min(0).max(365).default(90),
  FUNDING_MIN_STREAK_DAYS: z.coerce.number().int().min(0).max(365).default(30),
  FREE_TIER_DOC_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(125),
  FREE_TIER_BILL_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(15),
  FREE_TIER_CUSTOMER_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(100),
  FREE_TIER_SUPPLIER_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(25),

  // OPS-02: extra addresses for error alerts, comma separated, on top of staff who may see system health
  ALERT_EMAILS: z.string().max(1000).optional(),
  // FEAT-05: let webhooks reach http:// and private addresses. Only for local development and tests.
  WEBHOOK_ALLOW_PRIVATE_URLS: z.enum(['true', 'false']).default('false'),

  CRON_SECRET: z.string().min(32).optional(),

  // Where the web apps leave their production source maps (never served to visitors): browser errors are reported
  // with the real file and line instead of the compressed code's. Unset, they are reported as they arrive.
  SOURCE_MAPS_DIR: z.string().min(1).optional(),

  // Browser push for the engagement nudges (web-push VAPID keys: npx web-push generate-vapid-keys). Without them the
  // nudges still reach the in-app bell; only the phone and desktop notifications are off.
  VAPID_PUBLIC_KEY: z.string().min(40).optional(),
  VAPID_PRIVATE_KEY: z.string().min(20).optional(),
  VAPID_SUBJECT: z.string().min(8).default('mailto:support@barakahsuite.com'),

  REDIS_URL: z.string().url().optional(),

  PAYMENT_PROVIDER: z.enum(['paystack', 'fake']).default('fake'),
  PAYSTACK_SECRET_KEY: z.string().min(8).optional(),
  PAYSTACK_BASE_URL: z.string().url().default('https://api.paystack.co'),
  // The Paystack subaccount (ACCT_...) that the platform's own takings settle into: plan subscriptions and vendor
  // plans. Unset, they stay in the main Paystack balance. Invoice payments always go to each business's own subaccount.
  PAYSTACK_PLATFORM_SUBACCOUNT: z
    .string()
    .trim()
    .regex(/^ACCT_[A-Za-z0-9]+$/, 'must be a Paystack subaccount code, such as ACCT_xxxxxxxx')
    .optional(),
  // Virtual accounts opened at sign-up (Mtech). 'fake' issues made-up numbers, for development only (production
  // treats it as 'off'). 'off' hides the bank choice at sign-up.
  VIRTUAL_ACCOUNT_PROVIDER: z.enum(['mtech', 'fake', 'off']).default('fake'),
  MTECH_BASE_URL: z.string().url().default('https://dev-api.mtechnoblehub.com'),
  // The secret API key (sk_test_... or sk_live_...) used for every partner bank without a key of its own.
  MTECH_SECRET_KEY: z
    .string()
    .trim()
    .regex(/^sk_(test|live)_\S+$/, 'must be an Mtech secret key, sk_test_... or sk_live_...')
    .optional(),
  // A key per partner bank, when each bank is a separate Mtech merchant: JSON such as {"jaiz":"sk_live_..."}.
  MTECH_BANK_KEYS: z.string().max(4000).optional(),
  // The signing secret(s) of the webhook endpoint registered in the Mtech dashboard, comma separated.
  MTECH_WEBHOOK_SECRETS: z.string().max(4000).optional(),
  // NRS e-invoices, sent through an access point provider. 'fake' is for development only (production treats it as 'off').
  EINVOICE_PROVIDER: z.enum(['interswitch', 'fake', 'off']).default('off'),
  EINVOICE_BASE_URL: z.string().url().optional(),
  EINVOICE_CLIENT_ID: z.string().min(2).optional(),
  EINVOICE_CLIENT_SECRET: z.string().min(8).optional(),
  // Bills filled in by AI. 'fake' is for development only (production treats it as 'off'). Each company also has to turn it on.
  AI_PROVIDER: z.enum(['claude', 'fake', 'off']).default('off'),
  ANTHROPIC_API_KEY: z.string().min(8).optional(),
  // How many documents each company can have read in a month.
  AI_MONTHLY_READINGS: z.coerce.number().int().min(0).max(100_000).default(100),
  DEFAULT_TRIAL_PLAN: z.string().default('growth-standard'),
  TRIAL_DAYS: z.coerce.number().int().min(0).max(90).default(14),
  DEFAULT_GRACE_DAYS: z.coerce.number().int().min(0).max(60).default(7),
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).default('true'),

  RATE_LIMIT_SCALE: z.coerce.number().positive().default(1),

  RATE_LIMIT_PREFIX: z.string().default('rl:'),

  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  JWT_SECRET: z.string().min(32),

  TOTP_ENC_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64'),

  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
  APP_BASE_URL: z.string().url().default('http://localhost:3001'),

  GOOGLE_CLIENT_ID: z.string().min(10).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(10).optional(),

  API_BASE_URL: z.string().url().default('http://localhost:3000'),

  SITE_BASE_URL: z.string().url().default('http://localhost:3002'),
  EMAIL_TRANSPORT: z.enum(['log', 'file', 'ses', 'resend', 'zeptomail']).default('log'),

  ZEPTOMAIL_API_KEY: z.string().min(8).optional(),

  ZEPTOMAIL_API_URL: z.string().url().default('https://api.zeptomail.com/v1.1/email'),

  RESEND_API_KEY: z.string().min(8).optional(),

  EMAIL_FROM: z.string().min(5).optional(),
  AWS_REGION: z.string().default('af-south-1'),
  EMAIL_FILE: z.string().optional(),

  ATTACHMENT_STORAGE: z.enum(['db', 's3']).default('db'),
  S3_BUCKET: z.string().min(2).optional(),

  S3_ENDPOINT: z.string().url().optional(),
  // the bucket's region; Cloudflare R2 uses "auto". Falls back to AWS_REGION, which e-mail (SES) also uses
  S3_REGION: z.string().min(2).optional(),
  S3_ACCESS_KEY_ID: z.string().min(4).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(8).optional(),

  MALWARE_SCANNER: z.enum(['none', 'eicar', 'clamav']).default('none'),
  CLAMAV_HOST: z.string().default('127.0.0.1'),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
});

const schema = base.superRefine((v, ctx) => {
  if (v.PLATFORM_JWT_SECRET && v.PLATFORM_JWT_SECRET === v.JWT_SECRET)
    ctx.addIssue({
      code: 'custom',
      path: ['PLATFORM_JWT_SECRET'],
      message: 'must differ from JWT_SECRET: the two realms never share a key',
    });
  if (Boolean(v.GOOGLE_CLIENT_ID) !== Boolean(v.GOOGLE_CLIENT_SECRET))
    ctx.addIssue({
      code: 'custom',
      path: ['GOOGLE_CLIENT_SECRET'],
      message: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together',
    });
  if (v.EMAIL_TRANSPORT === 'file' && v.NODE_ENV === 'production')
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_TRANSPORT'],
      message:
        'the file e-mail transport writes secret links to disk and is not allowed in production',
    });
  if (v.EMAIL_TRANSPORT === 'file' && !v.EMAIL_FILE)
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_FILE'],
      message: 'required when EMAIL_TRANSPORT=file',
    });
  if (v.EMAIL_TRANSPORT === 'resend' && !v.RESEND_API_KEY)
    ctx.addIssue({
      code: 'custom',
      path: ['RESEND_API_KEY'],
      message: 'required when EMAIL_TRANSPORT=resend',
    });
  if (v.EMAIL_TRANSPORT === 'zeptomail' && !v.ZEPTOMAIL_API_KEY)
    ctx.addIssue({
      code: 'custom',
      path: ['ZEPTOMAIL_API_KEY'],
      message: 'required when EMAIL_TRANSPORT=zeptomail',
    });
  if (
    (v.EMAIL_TRANSPORT === 'ses' ||
      v.EMAIL_TRANSPORT === 'resend' ||
      v.EMAIL_TRANSPORT === 'zeptomail') &&
    !v.EMAIL_FROM
  )
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_FROM'],
      message: 'required when EMAIL_TRANSPORT=ses, resend or zeptomail',
    });
  if (v.NODE_ENV === 'production' && v.EMAIL_TRANSPORT === 'log')
    ctx.addIssue({
      code: 'custom',
      path: ['EMAIL_TRANSPORT'],
      message:
        'the log transport delivers nothing, so sign-up and reset e-mails would never arrive. Use ses, resend or zeptomail',
    });
  if (v.NODE_ENV === 'production' && v.WEBHOOK_ALLOW_PRIVATE_URLS === 'true')
    ctx.addIssue({
      code: 'custom',
      path: ['WEBHOOK_ALLOW_PRIVATE_URLS'],
      message: 'webhooks must never reach private networks in production',
    });
  if (v.NODE_ENV === 'production' && v.RATE_LIMIT_ENABLED === 'true' && !v.REDIS_URL)
    ctx.addIssue({
      code: 'custom',
      path: ['REDIS_URL'],
      message:
        'required in production: without it no request is rate limited, sign-in guessing included',
    });
  if (v.NODE_ENV === 'production' && v.PAYMENT_PROVIDER === 'fake')
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENT_PROVIDER'],
      message: 'the fake payment provider is not allowed in production',
    });
  // (In production 'fake' is treated as 'off': see virtual-accounts.module.ts.)
  if (v.VIRTUAL_ACCOUNT_PROVIDER === 'mtech') {
    if (!v.MTECH_SECRET_KEY && !v.MTECH_BANK_KEYS)
      ctx.addIssue({
        code: 'custom',
        path: ['MTECH_SECRET_KEY'],
        message:
          'MTECH_SECRET_KEY or MTECH_BANK_KEYS is required when VIRTUAL_ACCOUNT_PROVIDER=mtech',
      });
    if (!v.MTECH_WEBHOOK_SECRETS)
      ctx.addIssue({
        code: 'custom',
        path: ['MTECH_WEBHOOK_SECRETS'],
        message: 'required when VIRTUAL_ACCOUNT_PROVIDER=mtech, or payments are never recorded',
      });
    if (v.MTECH_BANK_KEYS) {
      let ok = false;
      try {
        const m = JSON.parse(v.MTECH_BANK_KEYS) as unknown;
        ok =
          !!m &&
          typeof m === 'object' &&
          !Array.isArray(m) &&
          Object.entries(m).every(
            ([k, s]) =>
              /^[a-z0-9_]{2,40}$/.test(k) &&
              typeof s === 'string' &&
              /^sk_(test|live)_\S+$/.test(s),
          );
      } catch {
        ok = false;
      }
      if (!ok)
        ctx.addIssue({
          code: 'custom',
          path: ['MTECH_BANK_KEYS'],
          message:
            'must be JSON mapping bank keys to Mtech secret keys, such as {"jaiz":"sk_live_..."}',
        });
    }
  }
  if (v.PAYMENT_PROVIDER === 'paystack' && !v.PAYSTACK_SECRET_KEY)
    ctx.addIssue({
      code: 'custom',
      path: ['PAYSTACK_SECRET_KEY'],
      message: 'required when PAYMENT_PROVIDER=paystack',
    });
  if (v.EINVOICE_PROVIDER === 'interswitch')
    for (const key of [
      'EINVOICE_BASE_URL',
      'EINVOICE_CLIENT_ID',
      'EINVOICE_CLIENT_SECRET',
    ] as const)
      if (!v[key])
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when EINVOICE_PROVIDER=interswitch',
        });
  if (v.AI_PROVIDER === 'claude' && !v.ANTHROPIC_API_KEY)
    ctx.addIssue({
      code: 'custom',
      path: ['ANTHROPIC_API_KEY'],
      message: 'required when AI_PROVIDER=claude',
    });
  if (v.ATTACHMENT_STORAGE === 's3') {
    for (const key of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (!v[key])
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when ATTACHMENT_STORAGE=s3',
        });
    }
  }
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Hosting dashboards often leave an unfilled optional setting as an empty string. For these, empty means "not set", not "invalid".
  const env = { ...source };
  for (const k of [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'API_BASE_URL',
    'ZEPTOMAIL_API_URL',
    'S3_BUCKET',
    'S3_ENDPOINT',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_REGION',
    'ANTHROPIC_API_KEY',
  ])
    if (env[k] === '') delete env[k];
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  return parsed.data;
}

export const ENV = Symbol('ENV');
