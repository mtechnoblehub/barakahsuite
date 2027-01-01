import { randomUUID } from 'node:crypto';
import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type {
  eInvoiceSetupSchema,
  recordFiscalResponseSchema,
  submitFiscalInvoiceSchema,
} from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { type Env, ENV } from '../config/env.js';
import { DbService, type Tx } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { WorkerDbService } from '../notifications/worker-db.service.js';
import {
  type EInvoiceLine,
  eInvoicePayload,
  type EInvoiceParty,
  invoiceReference,
  townOf,
} from './e-invoice-payload.js';
import { EInvoiceError, EInvoiceProvider, type EInvoiceReceipt } from './e-invoice.provider.js';
import { fail } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}
type DocType = 'sales_invoice' | 'credit_note' | 'debit_note';

const MINUTE = 60_000;
/** A try is given this long before another may start, in case the server stopped in the middle of it. */
const IN_FLIGHT = 10 * MINUTE;
const MAX_TRIES = 12;
const MAYBE =
  'An earlier try ended without an answer, so NRS may already have this one. Look for its reference number on the NRS portal, then record the answer here';

/** E-invoices for NRS: prepared in its layout, sent through the access point provider, and its answer kept. */
@Injectable()
export class EInvoicesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
    @Inject(EInvoiceProvider) readonly provider: EInvoiceProvider | null,
  ) {}

  async setup(tx: Tx) {
    const s = (await tx.query(`SELECT * FROM einvoice_settings`)).rows[0];
    return {
      /** whether this server is connected to an access point provider */
      canSend: this.provider !== null,
      setup: s
        ? {
            businessId: s.business_id as string,
            serviceId: s.service_id as string,
            city: s.city as string,
            productCode: s.product_code as string,
          }
        : null,
    };
  }

  saveSetup(a: Actor, i: z.infer<typeof eInvoiceSetupSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO einvoice_settings (tenant_id, business_id, service_id, city, product_code, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id) DO UPDATE SET business_id=$2, service_id=$3, city=$4, product_code=$5, updated_by=$6, updated_at=now()`,
        [a.tenantId, i.businessId, i.serviceId, i.city, i.productCode, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'e_invoice_setup_changed',
        category: 'financial',
        entityType: 'einvoice_settings',
        entityId: a.tenantId,
        summary: 'NRS e-invoice details changed',
      });
      return this.setup(tx);
    });
  }

  // ------------------------------------------------------------------ preparing

  /** The document as NRS wants it. Says everything that is missing at once. */
  private async build(tx: Tx, type: DocType, id: string) {
    const credit = type === 'credit_note';
    const doc = (
      await tx.query(
        credit
          ? `SELECT n.number, n.status, n.issue_date::text AS issued, n.issue_date::text AS due, n.lines,
                    to_char(COALESCE(n.issued_at, n.created_at) AT TIME ZONE 'Africa/Lagos', 'HH24:MI:SS') AS time,
                    n.invoice_id AS original_id, 'credit_note' AS kind, 'PAID' AS payment,
                    c.name, c.tax_id, c.email, c.phone, c.address
               FROM credit_notes n JOIN contacts c ON c.id = n.contact_id WHERE n.id = $1`
          : `SELECT i.number, i.status, i.issue_date::text AS issued, i.due_date::text AS due,
                    to_char(COALESCE(i.issued_at, i.created_at) AT TIME ZONE 'Africa/Lagos', 'HH24:MI:SS') AS time,
                    i.related_invoice_id AS original_id, i.kind,
                    CASE WHEN p.paid >= i.total THEN 'PAID' WHEN p.paid > 0 THEN 'PARTIAL' ELSE 'PENDING' END AS payment,
                    c.name, c.tax_id, c.email, c.phone, c.address
               FROM sales_invoices i JOIN contacts c ON c.id = i.contact_id
              CROSS JOIN LATERAL (SELECT COALESCE(SUM(amount), 0) AS paid FROM allocations WHERE invoice_id = i.id) p
              WHERE i.id = $1`,
        [id],
      )
    ).rows[0];
    if (!doc) throw fail('SOURCE_DOCUMENT_NOT_FOUND', 404, 'Source invoice or note not found');
    if (doc.status !== 'issued')
      throw fail(
        'DOCUMENT_NOT_ISSUED',
        409,
        'Only an issued invoice or credit/debit note can be submitted to NRS e-invoicing',
      );
    const co = (
      await tx.query(
        `SELECT t.name, t.address, t.phone, t.email, s.tax_id FROM tenants t JOIN tenant_settings s ON s.tenant_id = t.id`,
      )
    ).rows[0];
    if (!co?.tax_id)
      throw fail(
        'COMPANY_TAX_ID_REQUIRED',
        422,
        'Add the company’s tax identification number in Company settings first. An e-invoice is not valid without it',
      );
    const { setup } = await this.setup(tx);
    if (!setup)
      throw fail(
        'E_INVOICE_SETUP_REQUIRED',
        422,
        'Add your NRS e-invoice details first: the business ID and service ID NRS gave you when you enrolled',
      );
    const missing = [
      ...(!co.address ? ['your company’s address'] : []),
      ...(!co.phone ? ['your company’s phone number'] : []),
      ...(!co.email ? ['your company’s email'] : []),
      // the customer is named only when it has a tax number, and then all of it is asked for
      ...(doc.tax_id && !doc.address ? ['the customer’s address'] : []),
      ...(doc.tax_id && !doc.phone ? ['the customer’s phone number'] : []),
      ...(doc.tax_id && !doc.email ? ['the customer’s email'] : []),
    ];
    if (missing.length)
      throw fail('E_INVOICE_DETAILS_MISSING', 422, `NRS also needs ${missing.join(', ')}`);

    const kind: DocType = credit
      ? type
      : doc.kind === 'debit_note'
        ? 'debit_note'
        : 'sales_invoice';
    let original: { irn: string; issueDate: string } | undefined;
    if (kind !== 'sales_invoice') {
      const o = (
        await tx.query(
          `SELECT f.irn, f.payload->>'issue_date' AS issued FROM fiscal_invoice_submissions f
            WHERE f.source_id = $1 AND f.source_type <> 'credit_note' AND f.payload ? 'issue_date'`,
          [doc.original_id],
        )
      ).rows[0];
      if (!o)
        throw fail(
          'ORIGINAL_E_INVOICE_REQUIRED',
          409,
          'Prepare the e-invoice of the original invoice first. NRS needs its reference number here',
        );
      original = { irn: o.irn, issueDate: o.issued };
    }
    const rows = credit
      ? (doc.lines as Array<Record<string, any>>)
      : (
          await tx.query(
            `SELECT description, quantity_milli AS "quantityMilli", unit_price AS "unitPrice", discount_bp AS "discountBp",
                    tax_rate_bp AS "taxRateBp", net, vat, item_id AS "itemId"
               FROM sales_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`,
            [id],
          )
        ).rows;
    const items = new Map(
      (
        await tx.query(`SELECT id, nrs_code, item_type FROM items WHERE id = ANY($1::uuid[])`, [
          rows.map((r) => r.itemId).filter(Boolean),
        ])
      ).rows.map((r) => [r.id as string, r]),
    );
    const irn = invoiceReference(doc.number, setup.serviceId, doc.issued);
    return {
      type: kind,
      number: doc.number as string,
      irn,
      payload: eInvoicePayload({
        type: kind,
        irn,
        issueDate: doc.issued,
        issueTime: doc.time,
        dueDate: doc.due,
        payment: doc.payment,
        original,
        businessId: setup.businessId,
        supplier: {
          name: co.name,
          tin: co.tax_id,
          email: co.email,
          phone: co.phone,
          street: co.address,
          city: setup.city,
        } as EInvoiceParty,
        customer: doc.tax_id
          ? {
              name: doc.name,
              tin: doc.tax_id,
              email: doc.email,
              phone: doc.phone,
              street: doc.address,
              city: townOf(doc.address),
            }
          : null,
        lines: rows.map((r): EInvoiceLine => {
          const item = items.get(r.itemId);
          return {
            description: r.description,
            quantityMilli: r.quantityMilli,
            unitPrice: r.unitPrice,
            discountBp: r.discountBp,
            taxRateBp: r.taxRateBp,
            net: r.net,
            vat: r.vat,
            code: item?.nrs_code ?? setup.productCode,
            // goods have a code such as 2523.10, services one of four digits
            service: !(item?.nrs_code ?? setup.productCode).includes('.'),
          };
        }),
      }),
    };
  }

  /** Writes the e-invoice and keeps it. One that was refused is written again under the same number (AT53). */
  prepare(a: Actor, input: z.infer<typeof submitFiscalInvoiceSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const view = (r: Record<string, any>, replayed: boolean) => ({
        id: r.id as string,
        irn: r.irn as string,
        status: r.status as 'pending' | 'accepted',
        attemptCount: Number(r.attempt_count),
        authorityReference: (r.authority_reference as string | null) ?? null,
        replayed,
      });
      const old = (
        await tx.query(
          `SELECT * FROM fiscal_invoice_submissions
            WHERE source_id = $1 AND (source_type = 'credit_note') = ($2 = 'credit_note') FOR UPDATE`,
          [input.sourceId, input.sourceType],
        )
      ).rows[0];
      // one written before NRS published its layout is written again, as nobody would take it
      const current = old?.payload?.business_id;
      if (old?.status === 'accepted' || (old?.status === 'pending' && current))
        return view(old, true);
      const d = await this.build(tx, input.sourceType, input.sourceId);
      const point = this.provider?.name ?? 'none';
      const r = old
        ? await tx.query(
            `UPDATE fiscal_invoice_submissions
                SET status = 'pending', attempt_count = attempt_count + $2, access_point = $3, payload = $4::jsonb, irn = $5,
                    rejection_reason = NULL, last_error = NULL, send_tries = 0, maybe_sent = false, next_attempt_at = NULL,
                    submitted_at = now(), updated_at = now()
              WHERE id = $1 RETURNING *`,
            [old.id, old.status === 'rejected' ? 1 : 0, point, JSON.stringify(d.payload), d.irn],
          )
        : await tx.query(
            `INSERT INTO fiscal_invoice_submissions
               (id, tenant_id, source_type, source_id, source_number, irn, access_point, payload, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING *`,
            [
              randomUUID(),
              a.tenantId,
              d.type,
              input.sourceId,
              d.number,
              d.irn,
              point,
              JSON.stringify(d.payload),
              a.userId,
            ],
          );
      await this.audit.record(tx, {
        module: 'accounting',
        action: old ? 'fiscal_invoice_retried' : 'fiscal_invoice_prepared',
        category: 'financial',
        entityType: 'fiscal_invoice_submission',
        entityId: r.rows[0].id as string,
        summary: `E-invoice ${d.irn} prepared${old ? ' again' : ''} for ${d.number}`,
      });
      return view(r.rows[0], false);
    });
  }

  // ------------------------------------------------------------------ sending

  /** Puts a prepared e-invoice in line and tries at once. What does not get through is tried again by itself. */
  async send(a: Actor, id: string) {
    if (!this.provider)
      throw fail(
        'E_INVOICE_SENDING_OFF',
        409,
        'Sending is not switched on yet: no access point provider is connected',
      );
    await this.db.forTenant(a.tenantId, async (tx) => {
      const f = await this.load(tx, id);
      if (f.status === 'accepted')
        throw fail('ALREADY_ACCEPTED', 409, 'This fiscal invoice has already been accepted');
      if (f.status !== 'pending' || !f.payload.business_id)
        throw fail(
          'E_INVOICE_PREPARE_AGAIN',
          409,
          'Prepare this e-invoice again before sending it',
        );
      if (f.maybe_sent && !f.next_attempt_at) throw fail('E_INVOICE_CHECK_FIRST', 409, MAYBE);
      const original = f.payload.billing_reference?.[0]?.irn;
      if (
        original &&
        !(
          await tx.query(
            `SELECT 1 FROM fiscal_invoice_submissions WHERE irn = $1 AND status = 'accepted'`,
            [original],
          )
        ).rowCount
      )
        throw fail(
          'ORIGINAL_NOT_ACCEPTED',
          409,
          'NRS has to accept the original invoice before this note can be sent',
        );
      if (f.next_attempt_at) return; // already in line
      await tx.query(
        `UPDATE fiscal_invoice_submissions SET next_attempt_at = $2, access_point = $3, send_tries = 0, last_error = NULL, updated_at = now() WHERE id = $1`,
        [id, this.clock.now().toISOString(), this.provider!.name],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'fiscal_invoice_send_requested',
        category: 'financial',
        entityType: 'fiscal_invoice_submission',
        entityId: id,
        summary: `E-invoice ${f.irn} set to be sent to NRS`,
      });
    });
    await this.attempt(a.tenantId, id);
    return this.db.forTenant(a.tenantId, async (tx) => {
      const f = await this.load(tx, id);
      return {
        id,
        irn: f.irn as string,
        status: f.status as 'pending' | 'accepted' | 'rejected',
        waiting: f.next_attempt_at !== null,
        reason: (f.rejection_reason ?? f.last_error ?? null) as string | null,
      };
    });
  }

  private async load(tx: Tx, id: string) {
    const f = (
      await tx.query(`SELECT * FROM fiscal_invoice_submissions WHERE id = $1 FOR UPDATE`, [id])
    ).rows[0];
    if (!f) throw fail('FISCAL_SUBMISSION_NOT_FOUND', 404, 'Fiscal invoice submission not found');
    return f;
  }

  /** One try at one e-invoice, if it is due. Only one server makes it, and NRS is never asked inside a transaction. */
  async attempt(tenantId: string, id: string): Promise<void> {
    if (!this.provider) return;
    const now = this.clock.now();
    const f = await this.db.forTenant(tenantId, async (tx) => {
      const cur = (
        await tx.query(
          `SELECT * FROM fiscal_invoice_submissions
            WHERE id = $1 AND status = 'pending' AND next_attempt_at <= $2 FOR UPDATE`,
          [id, now.toISOString()],
        )
      ).rows[0];
      if (!cur) return null;
      // until an answer is kept, this try may have reached NRS
      await tx.query(
        `UPDATE fiscal_invoice_submissions SET next_attempt_at = $2, send_tries = send_tries + 1, maybe_sent = true WHERE id = $1`,
        [id, new Date(now.getTime() + IN_FLIGHT).toISOString()],
      );
      return cur;
    });
    if (!f) return;
    let receipt: EInvoiceReceipt | null = null;
    let error: EInvoiceError | null = null;
    try {
      receipt = await this.provider.send(f.payload);
    } catch (e) {
      error =
        e instanceof EInvoiceError
          ? e
          : new EInvoiceError(e instanceof Error ? e.message : String(e), 'unknown');
    }
    await this.db.forTenant(tenantId, async (tx) => {
      // an answer recorded by hand in the meantime stands
      if ((await this.load(tx, id)).status !== 'pending') return;
      if (receipt) {
        await tx.query(
          `UPDATE fiscal_invoice_submissions SET status='accepted', authority_reference=$2, qr_code=$3, accepted_at=$4,
                  next_attempt_at=NULL, maybe_sent=false, last_error=NULL, rejection_reason=NULL, updated_at=now() WHERE id=$1`,
          [id, receipt.reference, receipt.qrCode, now.toISOString()],
        );
        return this.noteAnswer(tx, id, f.irn, 'accepted', receipt.reference);
      }
      const before = f.maybe_sent as boolean;
      if (error!.kind === 'refused' && !before) {
        await tx.query(
          `UPDATE fiscal_invoice_submissions SET status='rejected', rejection_reason=$2, next_attempt_at=NULL, maybe_sent=false, last_error=NULL, updated_at=now() WHERE id=$1`,
          [id, error!.message],
        );
        return this.noteAnswer(tx, id, f.irn, 'rejected', error!.message);
      }
      // a refusal after a try without an answer may only mean "you already sent this"
      const check = error!.kind === 'refused';
      const tries = Number(f.send_tries) + 1;
      const stop = check || tries >= MAX_TRIES;
      const wait = Math.min(5 * MINUTE * 2 ** (tries - 1), 6 * 60 * MINUTE);
      await tx.query(
        `UPDATE fiscal_invoice_submissions SET next_attempt_at=$2, maybe_sent=$3, last_error=$4, updated_at=now() WHERE id=$1`,
        [
          id,
          stop ? null : new Date(now.getTime() + wait).toISOString(),
          before || error!.kind === 'unknown',
          check ? `${MAYBE}. It said: ${error!.message}` : error!.message,
        ],
      );
      this.log.warn({ tenantId, id, tries, kind: error!.kind }, 'e-invoice not sent');
    });
  }

  private async noteAnswer(
    tx: Tx,
    id: string,
    irn: string,
    status: 'accepted' | 'rejected',
    detail: string,
  ) {
    await this.audit.record(tx, {
      module: 'accounting',
      action: `fiscal_invoice_${status}`,
      category: 'financial',
      entityType: 'fiscal_invoice_submission',
      entityId: id,
      summary: `NRS e-invoice ${irn} ${status}${status === 'accepted' ? ` (${detail})` : `: ${detail}`}`,
    });
  }

  /** What NRS answered, typed in by hand: for one sent another way, or checked on the NRS portal. */
  recordAnswer(a: Actor, id: string, input: z.infer<typeof recordFiscalResponseSchema>) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const cur = await this.load(tx, id);
      if (cur.status === 'accepted')
        throw fail('ALREADY_ACCEPTED', 409, 'This fiscal invoice has already been accepted');
      await tx.query(
        `UPDATE fiscal_invoice_submissions
            SET status = $2, authority_reference = $3, rejection_reason = $4,
                accepted_at = CASE WHEN $2 = 'accepted' THEN now() ELSE NULL END,
                next_attempt_at = NULL, maybe_sent = false, last_error = NULL, updated_at = now()
          WHERE id = $1`,
        [id, input.status, input.authorityReference ?? null, input.rejectionReason ?? null],
      );
      await this.noteAnswer(
        tx,
        id,
        cur.irn,
        input.status,
        (input.authorityReference ?? input.rejectionReason)!,
      );
      return {
        id,
        irn: cur.irn as string,
        status: input.status,
        attemptCount: Number(cur.attempt_count),
        authorityReference: input.authorityReference ?? null,
        rejectionReason: input.rejectionReason ?? null,
      };
    });
  }
}

/** Every minute, tries the e-invoices that are due to be sent. */
@Injectable()
export class EInvoiceJobs implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(WorkerDbService) private readonly worker: WorkerDbService,
    @Inject(EInvoicesService) private readonly svc: EInvoicesService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.JOBS_ENABLED !== 'true' || !this.worker.enabled || !this.svc.provider) return;
    this.timer = setInterval(
      () => void this.tick().catch((err) => this.log.error({ err }, 'e-invoice job failed')),
      MINUTE,
    );
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.running || !this.svc.provider || !this.worker.enabled) return 0;
    this.running = true;
    try {
      const due = (
        await this.worker.run((tx) =>
          tx.query<{ id: string; tenant_id: string }>(
            `SELECT id, tenant_id FROM fiscal_invoice_submissions
              WHERE status = 'pending' AND next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT 50`,
            [this.clock.now().toISOString()],
          ),
        )
      ).rows;
      for (const d of due)
        await this.svc
          .attempt(d.tenant_id, d.id)
          .catch((err) => this.log.error({ err, id: d.id }, 'e-invoice try failed'));
      return due.length;
    } finally {
      this.running = false;
    }
  }
}
