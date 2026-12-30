import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AiBillDraft, aiReadSchema, AiStatus } from '@barakah/contracts';
import type { z } from 'zod';
import { lagosDate } from '../accounting/shared.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { checkUpload } from '../files/upload-policy.js';
import { BillReader, type BillReading, ReaderUnavailable } from './bill-reader.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const LEGAL = / (limited|ltd|plc|nig|nigeria|enterprises?|ventures|co|company)(?= |$)/g;
/** The same business is written in several ways: "Dangote Nig. Ltd" and "DANGOTE LIMITED". */
const nameKey = (s: string) => plain(s).replace(LEGAL, '').trim();

/** Decimal text to whole units of 10^-places, or null when it is not a plain positive number. */
export function decimal(s: string, places: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,8}))?$/.exec(s.replace(/[,\s]/g, ''));
  if (!m) return null;
  const frac = (m[2] ?? '').padEnd(places + 1, '0');
  const kept = BigInt(m[1]! + frac.slice(0, places));
  return kept + (Number(frac[places]) >= 5 ? 1n : 0n);
}
const realDay = (s: string) =>
  DAY.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s) ? s : null;
const quantityText = (milli: bigint) =>
  `${milli / 1000n}.${String(milli % 1000n).padStart(3, '0')}`.replace(/\.?0+$/, '');

/**
 * Bills filled in by AI. It writes no bill and no entry: it gives a form its first values, and the person who saves
 * the bill goes through the same permissions, checks and approval as when they type it.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(BillReader) private readonly reader: BillReader | null,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private async state(tx: Tx): Promise<AiStatus> {
    const month = `${lagosDate(this.clock.now()).slice(0, 7)}-01`;
    const r = (
      await tx.query(
        `SELECT (SELECT ai_drafts_enabled FROM tenant_settings) AS enabled,
                -- one that the service could not take is not counted
                (SELECT COUNT(*) FROM ai_readings WHERE status <> 'failed'
                    AND created_at >= ($1::date::timestamp AT TIME ZONE 'Africa/Lagos'))::int AS used`,
        [month],
      )
    ).rows[0];
    return {
      available: this.reader !== null,
      enabled: r.enabled === true,
      used: r.used as number,
      limit: this.env.AI_MONTHLY_READINGS,
    };
  }
  status(a: { tenantId: string }) {
    return this.db.forTenant(a.tenantId, (tx) => this.state(tx));
  }

  async readBill(
    a: { tenantId: string; userId: string },
    i: z.infer<typeof aiReadSchema>,
  ): Promise<AiBillDraft> {
    if (!this.reader) throw fail('AI_NOT_SET_UP', 409, 'Reading bills with AI is not set up here');
    const content = Buffer.from(i.dataBase64, 'base64');
    const file = checkUpload('attachment', { name: i.name, size: content.length, content });
    if (!['pdf', 'png', 'jpg', 'jpeg', 'webp'].includes(file.ext))
      throw fail('TYPE_NOT_ALLOWED', 422, 'Choose a photo or a PDF of the bill');
    // the service takes an image of up to 10 MB once it is encoded
    if (file.ext !== 'pdf' && content.length > 7 * 1024 * 1024)
      throw fail('FILE_TOO_LARGE', 422, 'The photo is too large. The limit is 7 MB');

    const id = randomUUID();
    const { accounts, contacts } = await this.db.forTenant(a.tenantId, async (tx) => {
      // one at a time, so the monthly limit holds
      await tx.query(`SELECT 1 FROM tenant_settings FOR UPDATE`);
      const s = await this.state(tx);
      if (!s.enabled)
        throw fail('AI_OFF', 409, 'Reading bills with AI is turned off in the company settings');
      if (s.used >= s.limit)
        throw fail('AI_LIMIT', 429, `All ${s.limit} readings of this month are used`);
      await tx.query(
        `INSERT INTO ai_readings (id, tenant_id, requested_by, file_name, file_hash, status, model) VALUES ($1,$2,$3,$4,$5,'started',$6)`,
        [
          id,
          a.tenantId,
          a.userId,
          file.safeName,
          createHash('sha256').update(content).digest('hex'),
          this.reader!.model,
        ],
      );
      return {
        accounts: (
          await tx.query(
            `SELECT id, code, name FROM accounts WHERE is_active AND subtype IS DISTINCT FROM 'header'
                AND (type = 'expense' OR (type = 'asset' AND subtype = 'inventory')) ORDER BY code`,
          )
        ).rows as Array<{ id: string; code: string; name: string }>,
        contacts: (await tx.query(`SELECT id, name FROM contacts WHERE is_supplier AND is_active`))
          .rows as Array<{ id: string; name: string }>,
      };
    });

    // outside a transaction: it can take a minute
    let read: BillReading | null = null;
    let busy = false;
    try {
      read = await this.reader.read({
        mime: file.mime,
        content,
        accounts: accounts.map(({ code, name }) => ({ code, name })),
      });
    } catch (e) {
      busy = e instanceof ReaderUnavailable;
      this.logger.error(`Reading ${id} failed: ${(e as Error).message}`);
    }
    const draft =
      read?.isBill && read.lines.length > 0
        ? this.toDraft(id, file.safeName, read, accounts, contacts)
        : null;
    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(`UPDATE ai_readings SET status=$2, result=$3 WHERE id=$1`, [
        id,
        draft ? 'read' : busy ? 'failed' : 'unreadable',
        draft ? JSON.stringify(draft) : null,
      ]);
      await this.audit.record(tx, {
        module: 'accounting',
        action: draft ? 'ai_bill_read' : 'ai_bill_not_read',
        category: 'financial',
        entityType: 'ai_reading',
        entityId: id,
        summary: `${file.safeName} was sent to be read by AI${draft ? '' : ', and could not be read'}`,
      });
    });
    if (busy)
      throw fail(
        'AI_BUSY',
        503,
        'The AI service cannot be reached. Try again, or type the bill in',
      );
    if (!draft)
      throw fail('AI_COULD_NOT_READ', 422, 'This could not be read as a bill. Try a clearer photo');
    return draft;
  }

  /** Only what can be checked is passed on: known accounts, known suppliers, real dates and plain amounts. */
  private toDraft(
    readingId: string,
    fileName: string,
    r: BillReading,
    accounts: Array<{ id: string; code: string }>,
    contacts: Array<{ id: string; name: string }>,
  ): AiBillDraft {
    const warnings: string[] = [];
    const today = lagosDate(this.clock.now());
    const name = r.supplierName.trim().slice(0, 200);
    const exact = contacts.filter((c) => plain(c.name) === plain(name));
    const close = contacts.filter((c) => nameKey(c.name) && nameKey(c.name) === nameKey(name));
    const found = exact.length ? exact : close;
    const contactId = found.length === 1 ? found[0]!.id : null;
    if (!contactId)
      warnings.push(
        name
          ? `${name} was not matched to one of your suppliers. Choose the supplier, or add them first.`
          : 'The supplier’s name was not found. Choose the supplier.',
      );
    const billDate = realDay(r.billDate.trim());
    if (!billDate) warnings.push('The date was not found. Enter it.');
    else if (billDate > today) warnings.push('The date is in the future. Check it.');
    const due = realDay(r.dueDate.trim());
    const currency = /^[A-Z]{3}$/.test(r.currency.trim().toUpperCase())
      ? r.currency.trim().toUpperCase()
      : 'NGN';
    if (currency !== 'NGN') warnings.push(`The amounts are in ${currency}. Check the currency.`);

    let total = 0n;
    let unclear = false;
    const lines = r.lines.slice(0, 200).map((l) => {
      const milli = decimal(l.quantity, 3);
      const price = decimal(l.unitPrice, 2);
      const vat = decimal(l.vatPercent, 2);
      if (!milli || price === null || vat === null || vat > 10_000n) unclear = true;
      const [q, p, t] = [milli || 1000n, price ?? 0n, vat !== null && vat <= 10_000n ? vat : 0n];
      const net = (q * p + 500n) / 1000n;
      total += net + (net * t + 5000n) / 10_000n;
      return {
        description: l.description.trim().slice(0, 300),
        quantity: quantityText(q),
        unitPrice: p.toString(),
        taxRateBp: Number(t),
        accountId: accounts.find((x) => x.code === l.accountCode.trim())?.id ?? null,
      };
    });
    if (r.lines.length > 200) warnings.push('Only the first 200 lines are filled in.');
    if (unclear) warnings.push('Some amounts could not be read. Check every line.');
    if (lines.some((l) => !l.accountId))
      warnings.push('Choose the account for the lines that have none.');
    const printed = decimal(r.total, 2);
    const gap = printed === null ? 0n : printed > total ? printed - total : total - printed;
    if (printed === null) warnings.push('The total was not found. Compare it with the document.');
    else if (gap > BigInt(lines.length))
      warnings.push(
        `The lines do not add up to the total on the document, ${currency} ${printed / 100n}.${String(printed % 100n).padStart(2, '0')}. Check every line.`,
      );
    return {
      readingId,
      fileName,
      supplier: { name, contactId },
      supplierRef: r.supplierRef.trim().slice(0, 100),
      billDate,
      dueDate: due && (!billDate || due >= billDate) ? due : null,
      currency,
      lines,
      warnings,
    };
  }
}
