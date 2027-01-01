import { randomUUID } from 'node:crypto';
import { Inject, Injectable, StreamableFile } from '@nestjs/common';
import type { createRelatedPartySchema, updateRelatedPartySchema } from '@barakah/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { DbService, type Tx } from '../db/db.service.js';
import { lagosDate } from '../accounting/shared.js';
import { ExportService } from './export.service.js';
import { fiscalYearStart, runningLedger, vatPosition } from './statements.logic.js';
import { safeFileName, type TableDoc } from './table-doc.js';
import {
  DIMENSION_COLUMNS,
  DIMENSION_JOINS,
  type Dimensions,
  dimensionView,
} from '../accounting/entry-details.js';
import { filterNames, type Filters, NARROW, narrowed } from './narrow.js';

const fail = (code: string, status: number, msg: string) => new DomainError(code, status, msg);
export type Format = 'json' | 'xlsx' | 'pdf' | 'csv';
const s = (v: bigint) => v.toString();
const money = (v: bigint) => v;

const milli = (m: string) => {
  const v = BigInt(m);
  const f = (v % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${v / 1000n}${f ? `.${f}` : ''}`;
};

const MIME: Record<Exclude<Format, 'json'>, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  csv: 'text/csv; charset=utf-8',
};

/** The project, fund, department and branch of a line, in one column. */
const belongsTo = (d: Dimensions) =>
  [d.project, d.fund, d.department, d.branch].filter(Boolean).join(', ');

@Injectable()
export class ReportOutput {
  constructor(
    @Inject(ExportService) private readonly exp: ExportService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Clock) private readonly clock: Clock,
  ) {}

  async respond(
    res: Response,
    a: { tenantId: string; userId: string; permissions: ReadonlySet<string> },
    format: Format | undefined,
    json: unknown,
    doc: () => Promise<TableDoc>,
    exportPermission = 'reports:report:export',
  ) {
    if (!format || format === 'json') return json;
    if (!a.permissions.has(exportPermission))
      throw fail('FORBIDDEN', 403, 'You do not have permission to export this');
    const d = await doc();
    const now = this.clock.now();
    const buf =
      format === 'xlsx'
        ? await this.exp.xlsx(d, now)
        : format === 'csv'
          ? this.exp.csv(d, now)
          : await this.exp.pdf(d, now);
    await this.audit.recordStandalone({
      module: 'reports',
      action: 'report_exported',
      category: 'data',
      entityType: 'report',
      summary: `${d.title} exported as ${format.toUpperCase()}`,
      tenantId: a.tenantId,
      actorId: a.userId,
    });
    res.setHeader('Content-Type', MIME[format]);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeFileName(d.slug)}.${format}"`,
    );
    return new StreamableFile(buf);
  }
}

@Injectable()
export class ReportsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(ExportService) private readonly exp: ExportService,
  ) {}
  private today = () => lagosDate(this.clock.now());

  private async company(tx: Tx): Promise<{ name: string; fyStart: number }> {
    const t = (await tx.query(`SELECT name, fiscal_year_start_month FROM tenants LIMIT 1`)).rows[0];
    return { name: t.name, fyStart: t.fiscal_year_start_month };
  }

  private checkRange(from: string, to: string) {
    if (from > to) throw fail('INVALID_RANGE', 422, 'The start date is after the end date');
  }

  // -------------------------------------------------------------- VAT summary

  async vatSummary(tenantId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const to = q.to ?? this.today();
      const from = q.from ?? fiscalYearStart(to, co.fyStart);
      this.checkRange(from, to);
      // Paying VAT over is not a change to the VAT charged, so payments are left out of the VAT figures.
      const mv = async (key: string, payments = true) => {
        const r = (
          await tx.query(
            `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN account_mappings am ON am.account_id = jl.account_id AND am.key=$3 WHERE je.entry_date BETWEEN $1::date AND $2::date AND ($4 OR je.source_type NOT IN ('tax_payment','tax_refund'))`,
            [from, to, key, payments],
          )
        ).rows[0];
        return { debit: BigInt(r.d), credit: BigInt(r.c) };
      };
      const out = await mv('VAT_OUTPUT', false);
      const inn = await mv('VAT_INPUT', false);
      const v = vatPosition(out.credit - out.debit, inn.debit - inn.credit);
      // For reference: what the documents in the period say.
      const sales = (
        await tx.query(
          `SELECT COALESCE(SUM(net_total),0) AS net, COALESCE(SUM(vat_total),0) AS vat, COUNT(*)::int AS n FROM sales_invoices WHERE status='issued' AND issue_date BETWEEN $1::date AND $2::date`,
          [from, to],
        )
      ).rows[0];
      const credits = (
        await tx.query(
          `SELECT COALESCE(SUM(net_total),0) AS net, COALESCE(SUM(vat_total),0) AS vat FROM credit_notes WHERE status='issued' AND issue_date BETWEEN $1::date AND $2::date`,
          [from, to],
        )
      ).rows[0];
      const buys = (
        await tx.query(
          `SELECT COALESCE(SUM(net_total),0) AS net, COALESCE(SUM(vat_total),0) AS vat, COUNT(*)::int AS n FROM bills WHERE status='posted' AND bill_date BETWEEN $1::date AND $2::date`,
          [from, to],
        )
      ).rows[0];
      const supCredits = (
        await tx.query(
          `SELECT COALESCE(SUM(net_total),0) AS net, COALESCE(SUM(vat_total),0) AS vat FROM supplier_credit_notes WHERE status='issued' AND issue_date BETWEEN $1::date AND $2::date`,
          [from, to],
        )
      ).rows[0];
      const salesNet = BigInt(sales.net) - BigInt(credits.net);
      const purchasesNet = BigInt(buys.net) - BigInt(supCredits.net);
      // The other taxes the books carry: what payroll deducted for the tax office and funds, and withholding tax.
      // Each is a liability: credits are what was deducted or charged, debits what was paid over; the rest is still owed.
      const other: Array<{
        key: string;
        label: string;
        deducted: bigint;
        paid: bigint;
        owed: bigint;
      }> = [];
      for (const [key, label] of [
        ['PAYE_PAYABLE', 'PAYE (staff income tax)'],
        ['PENSION_PAYABLE', 'Pension'],
        ['NHF_PAYABLE', 'National Housing Fund (NHF)'],
        ['INCOME_TAX_PAYABLE', 'Company income tax'],
      ] as const) {
        const m = await mv(key);
        if (m.debit || m.credit)
          other.push({ key, label, deducted: m.credit, paid: m.debit, owed: m.credit - m.debit });
      }
      // Withholding tax has no fixed account: every ledger account named for it counts, whether it holds WHT
      // deducted from suppliers (owed to the tax office) or WHT customers deducted from you (a credit to claim).
      const wht = (
        await tx.query(
          `SELECT a.id, a.code, a.name, a.type,
                  COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
             FROM accounts a
             LEFT JOIN journal_lines jl ON jl.account_id = a.id
             LEFT JOIN journal_entries je ON je.id = jl.entry_id
            WHERE (a.name ILIKE '%withholding%' OR a.name ~* '\\mWHT\\M')
              AND (je.id IS NULL OR je.entry_date BETWEEN $1::date AND $2::date)
            GROUP BY a.id, a.code, a.name, a.type
            ORDER BY a.code`,
          [from, to],
        )
      ).rows;
      for (const r of wht) {
        const d = BigInt(r.d);
        const c = BigInt(r.c);
        if (!d && !c) continue;
        const asset = r.type === 'asset';
        other.push({
          key: `WHT:${r.id}`,
          label: `Withholding tax: ${r.code} ${r.name}${asset ? ' (credit to claim)' : ''}`,
          deducted: asset ? d : c,
          paid: asset ? c : d,
          owed: asset ? d - c : c - d,
        });
      }
      // Automated WHT summary from issued sales invoices in the period (grouped by WHT rate)
      const whtByRateRows = (
        await tx.query<{
          rate_bp: number;
          invoices: number;
          base: string;
          amount: string;
        }>(
          `SELECT x.rate_bp,
                  COUNT(DISTINCT x.invoice_id)::int AS invoices,
                  COALESCE(SUM(x.net), 0)::text AS base,
                  COALESCE(SUM(x.wht), 0)::text AS amount
             FROM (SELECT l.wht_rate_bp AS rate_bp, i.id AS invoice_id, l.net, l.wht_amount AS wht
                     FROM sales_invoice_lines l
                     JOIN sales_invoices i ON i.id = l.invoice_id AND i.tenant_id = l.tenant_id
                    WHERE i.status = 'issued' AND i.issue_date BETWEEN $1::date AND $2::date AND l.wht_amount > 0
                   UNION ALL
                   -- what credit notes in the period gave back comes off
                   SELECT (l->>'whtRateBp')::int, NULL, -(l->>'net')::bigint, -(l->>'wht')::bigint
                     FROM credit_notes c, jsonb_array_elements(c.lines) l
                    WHERE c.status = 'issued' AND c.issue_date BETWEEN $1::date AND $2::date
                      AND c.wht_total > 0 AND (l->>'wht')::bigint > 0) x
            GROUP BY x.rate_bp
            ORDER BY x.rate_bp DESC`,
          [from, to],
        )
      ).rows;
      const whtRateNames = new Map<number, string>();
      const configuredWht = (
        await tx.query<{ rate_bps: number; name: string }>(
          `SELECT rate_bps, name FROM tax_rates WHERE tax_type = 'wht' AND is_active ORDER BY is_default DESC, name ASC`,
        )
      ).rows;
      for (const r of configuredWht) {
        if (!whtRateNames.has(r.rate_bps)) whtRateNames.set(r.rate_bps, r.name);
      }
      const whtSalesTotal = whtByRateRows.reduce((acc, r) => acc + BigInt(r.amount), 0n);
      const whtSalesBase = whtByRateRows.reduce((acc, r) => acc + BigInt(r.base), 0n);
      const whtInvoiceCount = Number(
        (
          await tx.query<{ n: number }>(
            `SELECT COUNT(*)::int AS n FROM sales_invoices
              WHERE status = 'issued' AND issue_date BETWEEN $1::date AND $2::date AND wht_total > 0`,
            [from, to],
          )
        ).rows[0]?.n ?? 0,
      );
      const whtByRate = whtByRateRows.map((r) => {
        const pct =
          r.rate_bp % 100 === 0 ? `${r.rate_bp / 100}%` : `${(r.rate_bp / 100).toFixed(2)}%`;
        return {
          rateBp: r.rate_bp,
          label: whtRateNames.get(r.rate_bp) ?? `Withholding tax (${pct})`,
          invoices: r.invoices,
          base: r.base,
          amount: r.amount,
        };
      });

      const vatWithheldTotal = BigInt(
        (
          await tx.query<{ total: string }>(
            `SELECT (COALESCE((SELECT SUM(vat_withheld_total) FROM sales_invoices
                                WHERE status = 'issued' AND issue_date BETWEEN $1::date AND $2::date), 0)
                   - COALESCE((SELECT SUM(vat_withheld_total) FROM credit_notes
                                WHERE status = 'issued' AND issue_date BETWEEN $1::date AND $2::date), 0))::text AS total`,
            [from, to],
          )
        ).rows[0]?.total ?? '0',
      );
      const netVatPayable = v.netPayable - vatWithheldTotal;

      const json = {
        from,
        to,
        outputVat: s(v.outputVat),
        inputVat: s(v.inputVat),
        vatWithheld: s(vatWithheldTotal),
        netPayable: s(netVatPayable),
        position: netVatPayable >= 0n ? 'payable' : 'refundable',
        whtSummary: {
          salesWhtTotal: s(whtSalesTotal),
          salesTaxableBase: s(whtSalesBase),
          salesInvoiceCount: whtInvoiceCount,
          byRate: whtByRate,
        },
        otherTaxes: other.map((o) => ({
          key: o.key,
          label: o.label,
          deducted: s(o.deducted),
          paid: s(o.paid),
          owed: s(o.owed),
        })),
        whtAccounts: wht.length,
        documents: {
          invoices: sales.n,
          salesNet: s(salesNet),
          bills: buys.n,
          purchasesNet: s(purchasesNet),
        },
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Tax summary',
        subtitle: `${from} to ${to}. Amounts in naira`,
        slug: `tax-summary-${from}-to-${to}`,
        columns: [
          { key: 'item', label: 'Item', weight: 6 },
          { key: 'amount', label: 'Amount', kind: 'money', weight: 3 },
        ],
        rows: [
          {
            cells: {
              item: 'Output VAT (charged on sales, less credit notes)',
              amount: money(v.outputVat),
            },
          },
          {
            cells: {
              item: 'Input VAT (paid on purchases, less supplier credits)',
              amount: money(v.inputVat),
            },
          },
          ...(vatWithheldTotal > 0n
            ? [
                {
                  cells: {
                    item: 'Less: Withholding VAT (withheld at source by customers)',
                    amount: money(vatWithheldTotal),
                  },
                },
              ]
            : []),
          {
            style: 'total',
            cells: {
              item: netVatPayable >= 0n ? 'VAT payable' : 'VAT refundable',
              amount: money(netVatPayable < 0n ? -netVatPayable : netVatPayable),
            },
          },
          {
            style: 'heading',
            cells: { item: 'Withholding tax (WHT) on sales invoices' },
          },
          ...whtByRate.map((r) => ({
            cells: {
              item: `${r.label} (${r.invoices} ${r.invoices === 1 ? 'invoice' : 'invoices'}, base ${money(BigInt(r.base))})`,
              amount: money(BigInt(r.amount)),
            },
          })),
          {
            style: 'total',
            cells: {
              item: `Total WHT withheld by customers (${whtInvoiceCount} ${whtInvoiceCount === 1 ? 'invoice' : 'invoices'})`,
              amount: money(whtSalesTotal),
            },
          },
          ...(other.length
            ? [
                {
                  style: 'heading' as const,
                  cells: { item: 'Other taxes (deducted, paid over, still owed)' },
                },
                ...other.map((o) => ({
                  cells: {
                    item: `${o.label}: deducted ${money(o.deducted)}, paid ${money(o.paid)}`,
                    amount: money(o.owed),
                  },
                })),
              ]
            : []),
          { style: 'heading', cells: { item: 'For reference, from the documents in the period' } },
          {
            style: 'muted',
            cells: {
              item: `Sales (${sales.n} invoices, net of credit notes), excluding VAT`,
              amount: money(salesNet),
            },
          },
          {
            style: 'muted',
            cells: {
              item: `Purchases (${buys.n} bills, net of supplier credits), excluding VAT`,
              amount: money(purchasesNet),
            },
          },
        ],
        notes: [
          'Output and input VAT come from the VAT accounts in the ledger. Rates are 7.5% unless a line was marked exempt.',
          'PAYE, pension and NHF come from payroll postings. Withholding tax comes from ledger accounts named for it.',
        ],
      };
      return { json, doc };
    });
  }

  // ---------------------------------------------------------- sales analytics

  async salesAnalytics(tenantId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const to = q.to ?? this.today();
      const from = q.from ?? fiscalYearStart(to, co.fyStart);
      this.checkRange(from, to);
      const r = await tx.query(
        `SELECT lower(btrim(l.description)) AS k, min(l.description) AS item, SUM(l.quantity_milli) AS qty, SUM(l.net) AS sales,
                COALESCE(SUM(l.net) FILTER (WHERE l.unit_cost IS NOT NULL), 0) AS costed_sales,
                COALESCE(SUM(ROUND(l.unit_cost::numeric * l.quantity_milli / 1000)) FILTER (WHERE l.unit_cost IS NOT NULL), 0) AS cost
           FROM sales_invoice_lines l JOIN sales_invoices i ON i.id = l.invoice_id AND i.tenant_id = l.tenant_id
          WHERE i.status = 'issued' AND i.issue_date BETWEEN $1::date AND $2::date
          GROUP BY lower(btrim(l.description)) ORDER BY SUM(l.quantity_milli) DESC, 1 LIMIT 500`,
        [from, to],
      );
      // Credit notes in the period take their (VAT-free) amount off the item they name; ones that name no item are totalled apart.
      const cr = await tx.query(
        `SELECT lower(btrim(l->>'description')) AS k, SUM((l->>'net')::bigint) AS net,
                COALESCE(SUM(ROUND(s.unit_cost * (l->>'quantityMilli')::numeric / 1000)) FILTER (WHERE (l->>'returned')::boolean), 0) AS cost
           FROM credit_notes c
          CROSS JOIN LATERAL jsonb_array_elements(c.lines) l
           LEFT JOIN LATERAL (SELECT MAX(il.unit_cost)::numeric AS unit_cost FROM sales_invoice_lines il
                               WHERE il.invoice_id = c.invoice_id AND il.item_id = (l->>'itemId')::uuid) s ON true
          WHERE c.status = 'issued' AND c.issue_date BETWEEN $1::date AND $2::date GROUP BY 1`,
        [from, to],
      );
      const credited = new Map<string, bigint>(cr.rows.map((x) => [x.k as string, BigInt(x.net)]));
      // goods that came back are no longer a cost of selling
      const returned = new Map<string, bigint>(cr.rows.map((x) => [x.k as string, BigInt(x.cost)]));
      const totalCredits = [...credited.values()].reduce((t, v) => t + v, 0n);
      let matchedCredits = 0n;
      const items = r.rows.map((x) => {
        const credit = credited.get(x.k as string) ?? 0n;
        matchedCredits += credit;
        const sales = BigInt(x.sales) - credit;
        const costedSales = BigInt(x.costed_sales) - credit;
        const cost = BigInt(x.cost) - (returned.get(x.k as string) ?? 0n);
        return {
          item: x.item as string,
          quantityMilli: String(x.qty),
          sales,
          cost,
          profit: costedSales - cost,
          costKnown: costedSales > 0n || sales === 0n,
        };
      });
      const inv = (
        await tx.query(
          `SELECT COUNT(*)::int AS n, COALESCE(SUM(net_total),0) AS net FROM sales_invoices WHERE status='issued' AND issue_date BETWEEN $1::date AND $2::date`,
          [from, to],
        )
      ).rows[0];
      const otherCredits = totalCredits - matchedCredits;
      const totalCost = items.reduce((t, x) => t + x.cost, 0n);
      const totalProfit = items.reduce((t, x) => t + x.profit, 0n) - otherCredits;
      const uncosted = items.filter((x) => !x.costKnown).reduce((t, x) => t + x.sales, 0n);
      const json = {
        from,
        to,
        totals: {
          invoices: inv.n as number,
          sales: s(BigInt(inv.net) - totalCredits),
          creditNotes: s(totalCredits),
          cost: s(totalCost),
          grossProfit: s(totalProfit),
          salesWithoutCost: s(uncosted),
        },
        best: items
          .slice(0, 10)
          .map((x) => ({ ...x, sales: s(x.sales), cost: s(x.cost), profit: s(x.profit) })),
        worst: [...items]
          .reverse()
          .slice(0, Math.min(10, Math.max(items.length - 10, items.length > 1 ? 1 : 0)))
          .map((x) => ({ ...x, sales: s(x.sales), cost: s(x.cost), profit: s(x.profit) })),
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Sales analytics',
        subtitle: `${from} to ${to}. Amounts in naira, VAT excluded`,
        slug: `sales-analytics-${from}-to-${to}`,
        columns: [
          { key: 'item', label: 'Item', weight: 5 },
          { key: 'qty', label: 'Quantity sold', weight: 2 },
          { key: 'sales', label: 'Sales', kind: 'money', weight: 3 },
          { key: 'cost', label: 'Cost', kind: 'money', weight: 3 },
          { key: 'profit', label: 'Profit', kind: 'money', weight: 3 },
        ],
        rows: [
          ...items.map((x) => ({
            cells: {
              item: x.item,
              qty: milli(x.quantityMilli),
              sales: x.sales,
              cost: x.costKnown ? x.cost : null,
              profit: x.costKnown ? x.profit : null,
            },
          })),
          {
            style: 'total' as const,
            cells: {
              item: `Total (${inv.n} invoices, less credit notes)`,
              sales: BigInt(inv.net) - totalCredits,
              cost: totalCost,
              profit: totalProfit,
            },
          },
        ],
        notes: [
          'Items are ordered from best selling (by quantity) to worst. Profit is sales minus the item cost price saved when the sale was written. Items without a cost price show no cost or profit. Credit notes are taken off sales and profit.',
        ],
      };
      return { json, doc };
    });
  }

  // ------------------------------------------------------- sales by sales person

  async salesByPerson(tenantId: string, q: { from?: string; to?: string }) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const to = q.to ?? this.today();
      const from = q.from ?? fiscalYearStart(to, co.fyStart);
      this.checkRange(from, to);
      const inv = await tx.query(
        `SELECT i.id, i.number, i.issue_date::text AS date, i.net_total, i.total, i.contact_id, c.name AS contact_name,
                i.sales_person_id, u.name AS person,
                i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id), 0) AS outstanding
           FROM sales_invoices i
           JOIN contacts c ON c.id = i.contact_id
           LEFT JOIN users u ON u.id = i.sales_person_id
          WHERE i.status = 'issued' AND i.issue_date BETWEEN $1::date AND $2::date
          ORDER BY i.issue_date DESC, i.number DESC`,
        [from, to],
      );
      const rec = await tx.query(
        `SELECT r.sales_person_id, u.name AS person, COUNT(*)::int AS n, SUM(r.amount) AS amount
           FROM receipts r LEFT JOIN users u ON u.id = r.sales_person_id
          WHERE r.received_date BETWEEN $1::date AND $2::date
          GROUP BY r.sales_person_id, u.name`,
        [from, to],
      );
      type Row = {
        id: string | null;
        name: string;
        invoices: number;
        sales: bigint;
        outstanding: bigint;
        collected: bigint;
        receipts: number;
        recent: Array<Record<string, string>>;
      };
      const rows = new Map<string, Row>();
      const row = (id: string | null, name: string | null): Row => {
        const k = id ?? '';
        let r = rows.get(k);
        if (!r)
          rows.set(
            k,
            (r = {
              id,
              name: id ? (name ?? 'Former team member') : 'Not assigned',
              invoices: 0,
              sales: 0n,
              outstanding: 0n,
              collected: 0n,
              receipts: 0,
              recent: [],
            }),
          );
        return r;
      };
      for (const x of inv.rows) {
        const r = row(x.sales_person_id, x.person);
        r.invoices += 1;
        r.sales += BigInt(x.net_total);
        const o = BigInt(x.outstanding);
        if (o > 0n) r.outstanding += o;
        if (r.recent.length < 50)
          r.recent.push({
            id: x.id,
            number: x.number,
            date: x.date,
            contactId: x.contact_id,
            contactName: x.contact_name,
            net: String(x.net_total),
            outstanding: (o > 0n ? o : 0n).toString(),
          });
      }
      for (const x of rec.rows) {
        const r = row(x.sales_person_id, x.person);
        r.collected += BigInt(x.amount);
        r.receipts += x.n as number;
      }
      // the named people first, biggest sellers on top; the unassigned last
      const list = [...rows.values()].sort((p, q2) =>
        !p.id !== !q2.id
          ? p.id
            ? -1
            : 1
          : q2.sales > p.sales
            ? 1
            : q2.sales < p.sales
              ? -1
              : p.name.localeCompare(q2.name),
      );
      const sum = (f: (r: Row) => bigint) => list.reduce((t, r) => t + f(r), 0n);
      const json = {
        from,
        to,
        people: list.map((r) => ({
          salesPersonId: r.id,
          name: r.name,
          invoices: r.invoices,
          sales: s(r.sales),
          outstanding: s(r.outstanding),
          receipts: r.receipts,
          collected: s(r.collected),
          recentInvoices: r.recent,
        })),
        totals: {
          invoices: list.reduce((t, r) => t + r.invoices, 0),
          sales: s(sum((r) => r.sales)),
          outstanding: s(sum((r) => r.outstanding)),
          collected: s(sum((r) => r.collected)),
        },
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'Sales by sales person',
        subtitle: `${from} to ${to}. Sales exclude VAT; collected is money received`,
        slug: `sales-by-sales-person-${from}-to-${to}`,
        columns: [
          { key: 'name', label: 'Sales person', weight: 4 },
          { key: 'invoices', label: 'Invoices', weight: 1.5 },
          { key: 'sales', label: 'Sales', kind: 'money', weight: 3 },
          { key: 'collected', label: 'Collected', kind: 'money', weight: 3 },
          { key: 'outstanding', label: 'Still owed', kind: 'money', weight: 3 },
        ],
        rows: [
          ...list.map((r, i) => ({
            cells: {
              // ranked by sales; the unassigned row has no rank
              name: r.id ? `${i + 1}. ${r.name}` : r.name,
              invoices: String(r.invoices),
              sales: r.sales,
              collected: r.collected,
              outstanding: r.outstanding,
            },
          })),
          {
            style: 'total' as const,
            cells: {
              name: 'Total',
              invoices: String(json.totals.invoices),
              sales: sum((r) => r.sales),
              collected: sum((r) => r.collected),
              outstanding: sum((r) => r.outstanding),
            },
          },
        ],
        notes: [
          'Sales are invoices issued in the period, credited to the sales person named on the invoice. Collected is receipts in the period that name the sales person. Still owed is what remains unpaid on their invoices from the period.',
        ],
      };
      return { json, doc };
    });
  }

  // ----------------------------------------------------------- general ledger
  async generalLedger(
    tenantId: string,
    accountId: string,
    q: Filters & { from?: string; to?: string },
  ) {
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const a = (
        await tx.query(`SELECT id, code, name, type FROM accounts WHERE id=$1`, [accountId])
      ).rows[0];
      if (!a) throw fail('ACCOUNT_NOT_FOUND', 404, 'Account not found');
      const to = q.to ?? this.today();
      const from = q.from ?? fiscalYearStart(to, co.fyStart);
      this.checkRange(from, to);
      const filters = await filterNames(tx, q);
      const open = (
        await tx.query(
          `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id WHERE ${NARROW} AND jl.account_id=$7 AND je.entry_date < $8::date`,
          [...narrowed(q), accountId, from],
        )
      ).rows[0];
      const sign = a.type === 'asset' || a.type === 'expense' ? 1n : -1n;
      const opening = sign * (BigInt(open.d) - BigInt(open.c));
      const r = await tx.query(
        `SELECT je.id AS entry_id, je.source_id, je.entry_date::text AS date, je.entry_no, je.source_type, COALESCE(jl.memo, je.memo) AS memo, jl.debit, jl.credit, ${DIMENSION_COLUMNS}
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id ${DIMENSION_JOINS}
          WHERE ${NARROW} AND jl.account_id=$7 AND je.entry_date BETWEEN $8::date AND $9::date ORDER BY je.entry_date, je.entry_no, jl.line_no`,
        [...narrowed(q), accountId, from, to],
      );
      const moves = r.rows.map((x) => ({ debit: BigInt(x.debit), credit: BigInt(x.credit) }));
      const run = runningLedger(a.type, opening, moves);
      const json = {
        account: { id: a.id, code: a.code, name: a.name, type: a.type },
        from,
        to,
        openingBalance: s(opening),
        closingBalance: s(run.closing),
        totalDebit: s(moves.reduce((t, m) => t + m.debit, 0n)),
        totalCredit: s(moves.reduce((t, m) => t + m.credit, 0n)),
        filters,
        rows: r.rows.map((x, i) => ({
          entryId: x.entry_id as string,
          sourceId: (x.source_id as string | null) ?? null,
          date: x.date,
          entryNo: Number(x.entry_no),
          type: x.source_type,
          memo: x.memo,
          debit: s(moves[i]!.debit),
          credit: s(moves[i]!.credit),
          balance: s(run.balances[i]!),
          ...dimensionView(x),
        })),
      };
      const doc: TableDoc = {
        company: co.name,
        title: `General ledger: ${a.code} ${a.name}`,
        subtitle: [`${from} to ${to}`, ...filters, 'Amounts in naira'].join('. '),
        slug: `ledger-${a.code}-${from}-to-${to}`,
        columns: [
          { key: 'date', label: 'Date', weight: 2 },
          { key: 'no', label: 'Entry', weight: 1 },
          { key: 'type', label: 'Type', weight: 2 },
          { key: 'memo', label: 'Memo', weight: 4 },
          { key: 'contact', label: 'Customer or supplier', weight: 2 },
          { key: 'about', label: 'Belongs to', weight: 3 },
          { key: 'debit', label: 'Debit', kind: 'money', weight: 2 },
          { key: 'credit', label: 'Credit', kind: 'money', weight: 2 },
          { key: 'balance', label: 'Balance', kind: 'money', weight: 2 },
        ],
        rows: [
          { style: 'muted', cells: { memo: 'Opening balance', balance: money(opening) } },
          ...json.rows.map((x) => ({
            cells: {
              date: x.date,
              no: x.entryNo,
              type: x.type,
              memo: x.memo,
              contact: x.contact ?? '',
              about: belongsTo(x),
              debit: BigInt(x.debit),
              credit: BigInt(x.credit),
              balance: BigInt(x.balance),
            },
          })),
          {
            style: 'total' as const,
            cells: {
              memo: 'Closing balance',
              debit: money(BigInt(json.totalDebit)),
              credit: money(BigInt(json.totalCredit)),
              balance: money(run.closing),
            },
          },
        ],
      };
      return { json, doc };
    });
  }

  // --------------------------------------------------------------- cash flow
  // ------------------------------------------------ general ledger, every account

  async generalLedgerAll(tenantId: string, q: Filters & { from?: string; to?: string }) {
    const CAP = 5000;
    return this.db.forTenant(tenantId, async (tx) => {
      const co = await this.company(tx);
      const to = q.to ?? this.today();
      const from = q.from ?? fiscalYearStart(to, co.fyStart);
      this.checkRange(from, to);
      const filters = await filterNames(tx, q);
      const accts = (await tx.query(`SELECT id, code, name, type FROM accounts ORDER BY code`))
        .rows;
      const open = new Map<string, bigint>(
        (
          await tx.query(
            `SELECT jl.account_id, SUM(jl.debit - jl.credit) AS n FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id WHERE ${NARROW} AND je.entry_date < $7::date GROUP BY jl.account_id`,
            [...narrowed(q), from],
          )
        ).rows.map((x) => [x.account_id as string, BigInt(x.n)]),
      );
      const lines = await tx.query(
        `SELECT jl.account_id, je.id AS entry_id, je.source_id, je.entry_date::text AS date, je.entry_no, je.source_type, COALESCE(jl.memo, je.memo) AS memo, jl.debit, jl.credit, ${DIMENSION_COLUMNS}
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id JOIN accounts a ON a.id = jl.account_id ${DIMENSION_JOINS}
          WHERE ${NARROW} AND je.entry_date BETWEEN $7::date AND $8::date ORDER BY a.code, je.entry_date, je.entry_no, jl.line_no LIMIT $9`,
        [...narrowed(q), from, to, CAP + 1],
      );
      const truncated = lines.rows.length > CAP;
      const by = new Map<string, typeof lines.rows>();
      for (const x of lines.rows.slice(0, CAP))
        by.set(x.account_id, [...(by.get(x.account_id) ?? []), x]);
      const sections = accts
        .map((a) => {
          const sign = a.type === 'asset' || a.type === 'expense' ? 1n : -1n;
          const opening = sign * (open.get(a.id) ?? 0n);
          const moves = by.get(a.id) ?? [];
          const mv = moves.map((x) => ({ debit: BigInt(x.debit), credit: BigInt(x.credit) }));
          const run = runningLedger(a.type, opening, mv);
          return {
            account: {
              id: a.id as string,
              code: a.code as string,
              name: a.name as string,
              type: a.type as string,
            },
            opening,
            closing: run.closing,
            totalDebit: mv.reduce((t, m) => t + m.debit, 0n),
            totalCredit: mv.reduce((t, m) => t + m.credit, 0n),
            rows: moves.map((x, i) => ({
              entryId: x.entry_id as string,
              sourceId: (x.source_id as string | null) ?? null,
              date: x.date as string,
              entryNo: Number(x.entry_no),
              type: x.source_type as string,
              memo: (x.memo as string | null) ?? '',
              debit: mv[i]!.debit,
              credit: mv[i]!.credit,
              balance: run.balances[i]!,
              ...dimensionView(x),
            })),
          };
        })
        .filter((x) => x.rows.length > 0 || x.opening !== 0n);
      const json = {
        from,
        to,
        truncated,
        filters,
        accounts: sections.map((x) => ({
          ...x.account,
          openingBalance: s(x.opening),
          closingBalance: s(x.closing),
          totalDebit: s(x.totalDebit),
          totalCredit: s(x.totalCredit),
          rows: x.rows.map((r) => ({
            ...r,
            debit: s(r.debit),
            credit: s(r.credit),
            balance: s(r.balance),
          })),
        })),
      };
      const doc: TableDoc = {
        company: co.name,
        title: 'General ledger',
        subtitle: [
          `${from} to ${to}`,
          ...filters,
          'Every account with a balance or a movement',
          'Amounts in naira',
        ].join('. '),
        slug: `general-ledger-${from}-to-${to}`,
        columns: [
          { key: 'date', label: 'Date', weight: 2 },
          { key: 'no', label: 'Entry', weight: 1 },
          { key: 'type', label: 'Type', weight: 2 },
          { key: 'memo', label: 'Memo', weight: 4 },
          { key: 'contact', label: 'Customer or supplier', weight: 2 },
          { key: 'about', label: 'Belongs to', weight: 3 },
          { key: 'debit', label: 'Debit', kind: 'money', weight: 2 },
          { key: 'credit', label: 'Credit', kind: 'money', weight: 2 },
          { key: 'balance', label: 'Balance', kind: 'money', weight: 2 },
        ],
        rows: sections.flatMap((x) => [
          { style: 'heading' as const, cells: { date: `${x.account.code} ${x.account.name}` } },
          {
            style: 'muted' as const,
            cells: { memo: 'Balance brought forward', balance: money(x.opening) },
          },
          ...x.rows.map((r) => ({
            cells: {
              date: r.date,
              no: r.entryNo,
              type: r.type,
              memo: r.memo,
              contact: r.contact ?? '',
              about: belongsTo(r),
              debit: r.debit,
              credit: r.credit,
              balance: r.balance,
            },
          })),
          {
            style: 'subtotal' as const,
            cells: {
              memo: 'Closing balance',
              debit: money(x.totalDebit),
              credit: money(x.totalCredit),
              balance: money(x.closing),
            },
          },
        ]),
        notes: truncated
          ? [`Only the first ${CAP} entries are shown. Choose a shorter period, or one account.`]
          : [],
      };
      return { json, doc };
    });
  }

  async ledgerAccounts(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => ({
      accounts: (
        await tx.query(
          `SELECT id, code, name, type FROM accounts WHERE subtype IS DISTINCT FROM 'header' ORDER BY code`,
        )
      ).rows.map((x) => ({
        id: x.id as string,
        code: x.code as string,
        name: x.name as string,
        type: x.type as string,
      })),
    }));
  }

  companyName(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => (await this.company(tx)).name);
  }

  /** GL Health review: abnormal balances, aged suspense/clearing accounts, and inactive accounts with non-zero balances. */
  async glHealth(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query<{
          id: string;
          code: string;
          framework_code: string | null;
          name: string;
          type: string;
          is_contra: boolean;
          is_active: boolean;
          debit: string;
          credit: string;
          last_date: string | null;
        }>(
          `SELECT a.id, a.code, a.framework_code, a.name, a.type,
                  COALESCE(a.is_contra, false) AS is_contra,
                  a.is_active,
                  COALESCE(SUM(l.debit), 0)::text AS debit,
                  COALESCE(SUM(l.credit), 0)::text AS credit,
                  MAX(e.entry_date)::text AS last_date
             FROM accounts a
             LEFT JOIN journal_lines l ON l.account_id = a.id AND l.tenant_id = a.tenant_id
             LEFT JOIN journal_entries e ON e.id = l.entry_id AND e.tenant_id = l.tenant_id
            WHERE a.subtype IS DISTINCT FROM 'header'
              AND NOT COALESCE((a.flags->>'header')::boolean, false)
            GROUP BY a.id
            ORDER BY a.code`,
        )
      ).rows;

      const abnormalBalances: Array<{
        accountId: string;
        code: string;
        name: string;
        type: string;
        expectedSide: 'debit' | 'credit';
        actualSide: 'debit' | 'credit';
        balanceKobo: string;
        lastDate: string | null;
      }> = [];
      const suspenseAccounts: Array<{
        accountId: string;
        code: string;
        name: string;
        balanceKobo: string;
        lastDate: string | null;
      }> = [];
      const inactiveWithBalance: Array<{
        accountId: string;
        code: string;
        name: string;
        type: string;
        balanceKobo: string;
        lastDate: string | null;
      }> = [];

      const SUSPENSE_CODES = new Set(['2604', '2605', '2116', '1107', '1113', '1114']);

      for (const r of rows) {
        const dr = BigInt(r.debit);
        const cr = BigInt(r.credit);
        const netDr = dr - cr;
        if (netDr === 0n) continue;

        const baseDebitNormal = r.type === 'asset' || r.type === 'expense';
        const expectedDebit = r.is_contra ? !baseDebitNormal : baseDebitNormal;
        const actualDebit = netDr > 0n;
        const absBal = (netDr < 0n ? -netDr : netDr).toString();

        if (!r.is_active) {
          inactiveWithBalance.push({
            accountId: r.id,
            code: r.code,
            name: r.name,
            type: r.type,
            balanceKobo: absBal,
            lastDate: r.last_date,
          });
        } else if (expectedDebit !== actualDebit) {
          abnormalBalances.push({
            accountId: r.id,
            code: r.code,
            name: r.name,
            type: r.type,
            expectedSide: expectedDebit ? 'debit' : 'credit',
            actualSide: actualDebit ? 'debit' : 'credit',
            balanceKobo: absBal,
            lastDate: r.last_date,
          });
        }

        const effectiveCode = r.framework_code ?? r.code;
        if (SUSPENSE_CODES.has(r.code) || SUSPENSE_CODES.has(effectiveCode)) {
          suspenseAccounts.push({
            accountId: r.id,
            code: r.code,
            name: r.name,
            balanceKobo: absBal,
            lastDate: r.last_date,
          });
        }
      }

      return { abnormalBalances, suspenseAccounts, inactiveWithBalance };
    });
  }

  /** GRNI & 3-Way Match schedule: open received-not-invoiced goods tied to GL 2110 GOODS_RECEIVED. */
  async grniSchedule(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [rows, glRow] = await Promise.all([
        tx.query<{
          id: string;
          grn_no: string;
          po_no: string | null;
          supplier_name: string;
          item_name: string;
          received_date: string;
          quantity_milli: string;
          billed_milli: string;
          value: string;
          billed_value: string;
          status: string;
        }>(
          `SELECT g.id, r.grn_no, po.po_no, c.name AS supplier_name, it.name AS item_name,
                  g.received_date::text, g.quantity_milli::text, g.billed_milli::text,
                  g.value::text, g.billed_value::text, r.status
             FROM goods_receipt_stock g
             JOIN procurement_goods_receipts r ON r.id = g.receipt_id AND r.tenant_id = g.tenant_id
             LEFT JOIN procurement_purchase_orders po ON po.id = r.po_id AND po.tenant_id = r.tenant_id
             JOIN contacts c ON c.id = g.contact_id AND c.tenant_id = g.tenant_id
             JOIN items it ON it.id = g.item_id AND it.tenant_id = g.tenant_id
            WHERE r.status = 'posted'
            ORDER BY (g.value - g.billed_value > 0) DESC, g.received_date DESC
            LIMIT 250`,
        ),
        tx.query<{ net: string }>(
          `SELECT COALESCE(SUM(l.credit - l.debit), 0)::text AS net
             FROM journal_lines l
             JOIN account_mappings m ON m.account_id = l.account_id AND m.tenant_id = l.tenant_id
            WHERE m.key = 'GOODS_RECEIVED'`,
        ),
      ]);

      const now = Date.now();
      let openTotal = 0n;
      const items = rows.rows.map((r) => {
        const val = BigInt(r.value);
        const billed = BigInt(r.billed_value);
        const unbilled = val - billed;
        if (unbilled > 0n) openTotal += unbilled;
        const ageDays = Math.max(
          0,
          Math.floor((now - new Date(`${r.received_date}T00:00:00Z`).getTime()) / 86_400_000),
        );
        return {
          id: r.id,
          grnNo: r.grn_no,
          poNo: r.po_no,
          supplierName: r.supplier_name,
          itemName: r.item_name,
          receivedDate: r.received_date,
          receivedQty: Number(r.quantity_milli) / 1000,
          billedQty: Number(r.billed_milli) / 1000,
          unbilledQty: (Number(r.quantity_milli) - Number(r.billed_milli)) / 1000,
          receivedValueKobo: r.value,
          billedValueKobo: r.billed_value,
          unbilledValueKobo: unbilled.toString(),
          ageDays,
          matched: unbilled === 0n,
        };
      });

      const glBalance = BigInt(glRow.rows[0]?.net ?? '0');
      return {
        items,
        openCount: items.filter((x) => !x.matched).length,
        openTotalKobo: openTotal.toString(),
        glGrniBalanceKobo: glBalance.toString(),
        differenceKobo: (glBalance - openTotal).toString(),
        agrees: glBalance === openTotal,
      };
    });
  }

  /** Accounting Dashboard summary (PRD v2 §1): entity/period KPIs, restricted funds, exceptions & reconciliations. */
  async accountingDashboard(tenantId: string, from?: string, to?: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const today = lagosDate(new Date());
      const start = from ?? `${today.slice(0, 4)}-01-01`;
      const end = to ?? today;

      const [
        tenantRow,
        plRow,
        cashRow,
        arRow,
        apRow,
        fundsRow,
        pendingReqRow,
        exceptionsRow,
        unidentifiedRow,
        bankReconRow,
      ] = await Promise.all([
        tx.query(
          `SELECT t.name, ts.entity_profile, ts.accounting_framework, ts.tax_retention_years, ts.legal_hold
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.id = $1`,
          [tenantId],
        ),
        tx.query<{ revenue: string; expenses: string }>(
          `SELECT COALESCE(SUM(CASE WHEN a.type = 'income' THEN l.credit - l.debit ELSE 0 END), 0)::text AS revenue,
                  COALESCE(SUM(CASE WHEN a.type = 'expense' THEN l.debit - l.credit ELSE 0 END), 0)::text AS expenses
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id AND e.tenant_id = l.tenant_id
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            WHERE e.entry_date BETWEEN $1::date AND $2::date`,
          [start, end],
        ),
        tx.query<{ cash: string }>(
          `SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS cash
             FROM journal_lines l
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            WHERE a.subtype IN ('cash', 'bank')`,
        ),
        tx.query<{ total: string; overdue: string; overdue_count: number }>(
          `SELECT COALESCE(SUM(i.total - COALESCE(al.s, 0)), 0)::text AS total,
                  COALESCE(SUM(CASE WHEN i.due_date < $1::date THEN i.total - COALESCE(al.s, 0) ELSE 0 END), 0)::text AS overdue,
                  COUNT(*) FILTER (WHERE i.due_date < $1::date AND i.total - COALESCE(al.s, 0) > 0)::int AS overdue_count
             FROM sales_invoices i
             LEFT JOIN (SELECT invoice_id, SUM(amount) AS s FROM allocations GROUP BY invoice_id) al ON al.invoice_id = i.id
            WHERE i.status NOT IN ('draft', 'cancelled')`,
          [today],
        ),
        tx.query<{ total: string; overdue: string; overdue_count: number }>(
          `SELECT COALESCE(SUM(b.total - COALESCE(al.s, 0)), 0)::text AS total,
                  COALESCE(SUM(CASE WHEN b.due_date < $1::date THEN b.total - COALESCE(al.s, 0) ELSE 0 END), 0)::text AS overdue,
                  COUNT(*) FILTER (WHERE b.due_date < $1::date AND b.total - COALESCE(al.s, 0) > 0)::int AS overdue_count
             FROM bills b
             LEFT JOIN (SELECT bill_id, SUM(amount) AS s FROM payables_allocations GROUP BY bill_id) al ON al.bill_id = b.id
            WHERE b.status NOT IN ('draft', 'cancelled')`,
          [today],
        ),
        tx.query<{ restricted: string; unrestricted: string }>(
          `SELECT COALESCE(SUM(current_balance_kobo) FILTER (WHERE restricted = true), 0)::text AS restricted,
                  COALESCE(SUM(current_balance_kobo) FILTER (WHERE restricted = false), 0)::text AS unrestricted
             FROM islamic_funds`,
        ),
        tx.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM posting_requests WHERE status = 'requested'`,
        ),
        tx.query<{ n: number; high: number }>(
          `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE severity = 'high')::int AS high
             FROM posting_exceptions WHERE status = 'open'`,
        ),
        tx.query<{ n: number; total: string }>(
          `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_kobo), 0)::text AS total
             FROM unidentified_receipts WHERE status = 'open'`,
        ),
        tx.query<{ total_banks: number; overdue_recon: number }>(
          `SELECT COUNT(*)::int AS total_banks,
                  COUNT(*) FILTER (
                    WHERE NOT EXISTS (
                      SELECT 1 FROM bank_reconciliations br
                       WHERE br.bank_account_id = ba.id AND br.status = 'finished'
                         AND br.as_of >= ($1::date - INTERVAL '35 days')
                    )
                  )::int AS overdue_recon
             FROM bank_accounts ba WHERE ba.is_active`,
          [today],
        ),
      ]);

      const rev = BigInt(plRow.rows[0]?.revenue ?? '0');
      const exp = BigInt(plRow.rows[0]?.expenses ?? '0');
      return {
        entity: {
          name: (tenantRow.rows[0]?.name as string) ?? '',
          profile: (tenantRow.rows[0]?.entity_profile as string) ?? 'limited_company',
          framework: (tenantRow.rows[0]?.accounting_framework as string) ?? 'ifrs_sme_2027',
          legalHold: Boolean(tenantRow.rows[0]?.legal_hold),
          taxRetentionYears: Number(tenantRow.rows[0]?.tax_retention_years ?? 6),
        },
        period: { from: start, to: end },
        revenueKobo: rev.toString(),
        expensesKobo: exp.toString(),
        netProfitKobo: (rev - exp).toString(),
        cashAndBankKobo: cashRow.rows[0]?.cash ?? '0',
        receivables: {
          totalKobo: arRow.rows[0]?.total ?? '0',
          overdueKobo: arRow.rows[0]?.overdue ?? '0',
          overdueCount: arRow.rows[0]?.overdue_count ?? 0,
        },
        payables: {
          totalKobo: apRow.rows[0]?.total ?? '0',
          overdueKobo: apRow.rows[0]?.overdue ?? '0',
          overdueCount: apRow.rows[0]?.overdue_count ?? 0,
        },
        funds: {
          restrictedKobo: fundsRow.rows[0]?.restricted ?? '0',
          unrestrictedKobo: fundsRow.rows[0]?.unrestricted ?? '0',
        },
        controls: {
          pendingApprovals: pendingReqRow.rows[0]?.n ?? 0,
          openExceptions: exceptionsRow.rows[0]?.n ?? 0,
          highSeverityExceptions: exceptionsRow.rows[0]?.high ?? 0,
          unidentifiedReceiptsCount: unidentifiedRow.rows[0]?.n ?? 0,
          unidentifiedReceiptsKobo: unidentifiedRow.rows[0]?.total ?? '0',
          totalBankAccounts: bankReconRow.rows[0]?.total_banks ?? 0,
          overdueReconciliations: bankReconRow.rows[0]?.overdue_recon ?? 0,
        },
      };
    });
  }

  // ------------------------------------------------------------------ Related Parties Register (IAS 24)

  listRelatedParties(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT r.*, r.effective_date::text AS ed, u.name AS approved_by_name
             FROM related_parties r
             LEFT JOIN users u ON u.id = r.approved_by
            ORDER BY (r.status = 'active') DESC, r.effective_date DESC, r.created_at DESC
            LIMIT 200`,
        )
      ).rows;
      return {
        relatedParties: rows.map((r) => ({
          id: r.id as string,
          partyName: r.party_name as string,
          relationshipType: r.relationship_type as string,
          effectiveDate: r.ed as string,
          transactionType: r.transaction_type as string,
          description: r.description as string,
          amountKobo: String(r.amount_kobo),
          outstandingBalanceKobo: String(r.outstanding_balance_kobo),
          approvedBy: (r.approved_by_name as string | null) ?? null,
          disclosureNotes: (r.disclosure_notes as string | null) ?? null,
          status: r.status as 'active' | 'closed',
        })),
      };
    });
  }

  createRelatedParty(
    a: { tenantId: string; userId: string },
    input: z.infer<typeof createRelatedPartySchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO related_parties
           (id, tenant_id, party_name, relationship_type, effective_date, transaction_type, description,
            amount_kobo, outstanding_balance_kobo, disclosure_notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          a.tenantId,
          input.partyName,
          input.relationshipType,
          input.effectiveDate,
          input.transactionType,
          input.description,
          input.amountKobo,
          input.outstandingBalanceKobo,
          input.disclosureNotes ?? null,
          a.userId,
        ],
      );
      return { id, partyName: input.partyName };
    });
  }

  updateRelatedParty(
    a: { tenantId: string; userId: string },
    id: string,
    input: z.infer<typeof updateRelatedPartySchema>,
  ) {
    return this.db.forTenant(a.tenantId, async (tx) => {
      const r = (await tx.query(`SELECT id FROM related_parties WHERE id = $1 FOR UPDATE`, [id]))
        .rows[0];
      if (!r) throw fail('NOT_FOUND', 404, 'Related party record not found');
      await tx.query(
        `UPDATE related_parties
            SET outstanding_balance_kobo = COALESCE($2, outstanding_balance_kobo),
                disclosure_notes = COALESCE($3, disclosure_notes),
                status = COALESCE($4, status)
          WHERE id = $1`,
        [
          id,
          input.outstandingBalanceKobo ?? null,
          input.disclosureNotes ?? null,
          input.status ?? null,
        ],
      );
      return { id };
    });
  }

  // ------------------------------------------------------------------ Financial Readiness Indicators (§23)

  async financialReadiness(tenantId: string, from?: string, to?: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const today = lagosDate(this.clock.now());
      const start = from ?? `${today.slice(0, 4)}-01-01`;
      const end = to ?? today;

      const [entityRow, plRow, bsRow, restrictedCashRow, arConcentrationRow, qualityRow] =
        await Promise.all([
          tx.query(
            `SELECT t.name, ts.entity_profile, ts.accounting_framework
             FROM tenants t LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.id = $1`,
            [tenantId],
          ),
          tx.query<{ revenue: string; cogs: string; opex: string; financing_exp: string }>(
            `SELECT COALESCE(SUM(CASE WHEN a.type = 'income' THEN l.credit - l.debit ELSE 0 END), 0)::text AS revenue,
                  COALESCE(SUM(CASE WHEN a.type = 'expense' AND a.subtype = 'cogs' THEN l.debit - l.credit ELSE 0 END), 0)::text AS cogs,
                  COALESCE(SUM(CASE WHEN a.type = 'expense' AND a.subtype NOT IN ('cogs', 'financing_cost') THEN l.debit - l.credit ELSE 0 END), 0)::text AS opex,
                  COALESCE(SUM(CASE WHEN a.type = 'expense' AND a.subtype = 'financing_cost' THEN l.debit - l.credit ELSE 0 END), 0)::text AS financing_exp
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id AND e.tenant_id = l.tenant_id
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            WHERE e.entry_date BETWEEN $1::date AND $2::date`,
            [start, end],
          ),
          tx.query<{
            total_cash: string;
            ar: string;
            inventory: string;
            current_assets: string;
            ap: string;
            current_liabilities: string;
            financing_liabilities: string;
            equity: string;
          }>(
            `SELECT COALESCE(SUM(CASE WHEN a.subtype IN ('cash', 'bank') THEN l.debit - l.credit ELSE 0 END), 0)::text AS total_cash,
                  COALESCE(SUM(CASE WHEN a.code = '1201' OR a.framework_code = '1201' THEN l.debit - l.credit ELSE 0 END), 0)::text AS ar,
                  COALESCE(SUM(CASE WHEN a.subtype = 'inventory' THEN l.debit - l.credit ELSE 0 END), 0)::text AS inventory,
                  COALESCE(SUM(CASE WHEN a.type = 'asset' AND COALESCE(a.term, 'current') = 'current' AND a.subtype NOT IN ('fixed_asset','intangible_asset','accum_depreciation','waqf_asset') THEN l.debit - l.credit ELSE 0 END), 0)::text AS current_assets,
                  COALESCE(SUM(CASE WHEN a.code = '2101' OR a.framework_code = '2101' THEN l.credit - l.debit ELSE 0 END), 0)::text AS ap,
                  COALESCE(SUM(CASE WHEN a.type = 'liability' AND COALESCE(a.term, 'current') = 'current' AND a.subtype NOT IN ('long_term') THEN l.credit - l.debit ELSE 0 END), 0)::text AS current_liabilities,
                  COALESCE(SUM(CASE WHEN a.code LIKE '23%' OR a.framework_code LIKE '23%' THEN l.credit - l.debit ELSE 0 END), 0)::text AS financing_liabilities,
                  COALESCE(SUM(CASE WHEN a.type = 'equity' THEN l.credit - l.debit ELSE 0 END), 0)::text AS equity
             FROM journal_lines l
             JOIN journal_entries e ON e.id = l.entry_id AND e.tenant_id = l.tenant_id
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
            WHERE e.entry_date <= $1::date`,
            [end],
          ),
          tx.query<{ restricted: string }>(
            `SELECT COALESCE(SUM(current_balance_kobo), 0)::text AS restricted
             FROM islamic_funds WHERE restricted = true`,
          ),
          tx.query<{ top_customer: string; total_ar: string }>(
            `WITH per_c AS (
             SELECT i.contact_id,
                    SUM(i.total - COALESCE((SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = i.id), 0)) AS bal
               FROM sales_invoices i
              WHERE i.status NOT IN ('draft', 'cancelled')
              GROUP BY i.contact_id
           )
           SELECT COALESCE(MAX(bal), 0)::text AS top_customer,
                  COALESCE(SUM(GREATEST(bal, 0)), 0)::text AS total_ar
             FROM per_c`,
          ),
          tx.query<{ open_exceptions: number; pending_approvals: number; overdue_recon: number }>(
            `SELECT (SELECT COUNT(*)::int FROM posting_exceptions WHERE status = 'open') AS open_exceptions,
                  (SELECT COUNT(*)::int FROM posting_requests WHERE status = 'requested') AS pending_approvals,
                  (SELECT COUNT(*)::int FROM bank_accounts ba WHERE ba.is_active AND NOT EXISTS (
                    SELECT 1 FROM bank_reconciliations br WHERE br.bank_account_id = ba.id AND br.status = 'finished'
                      AND br.as_of >= ($1::date - INTERVAL '35 days')
                  )) AS overdue_recon`,
            [end],
          ),
        ]);

      const rev = BigInt(plRow.rows[0]?.revenue ?? '0');
      const cogs = BigInt(plRow.rows[0]?.cogs ?? '0');
      const opex = BigInt(plRow.rows[0]?.opex ?? '0');
      const finExp = BigInt(plRow.rows[0]?.financing_exp ?? '0');
      const grossProfit = rev - cogs;
      const operatingProfit = grossProfit - opex;
      const netProfit = operatingProfit - finExp;

      const totalCash = BigInt(bsRow.rows[0]?.total_cash ?? '0');
      const restrictedCash = BigInt(restrictedCashRow.rows[0]?.restricted ?? '0');
      const availableCash = totalCash > restrictedCash ? totalCash - restrictedCash : 0n;
      const currentAssets = BigInt(bsRow.rows[0]?.current_assets ?? '0');
      const inventory = BigInt(bsRow.rows[0]?.inventory ?? '0');
      const currentLiabilities = BigInt(bsRow.rows[0]?.current_liabilities ?? '0');
      const ar = BigInt(bsRow.rows[0]?.ar ?? '0');
      const ap = BigInt(bsRow.rows[0]?.ap ?? '0');
      const financingExposure = BigInt(bsRow.rows[0]?.financing_liabilities ?? '0');
      const workingCapital = currentAssets - restrictedCash - currentLiabilities;

      const pct = (num: bigint, den: bigint) =>
        den > 0n ? Number((num * 1000n) / den) / 10 : null;
      const ratio = (num: bigint, den: bigint) =>
        den > 0n ? Number((num * 100n) / den) / 100 : null;

      return {
        generatedAt: this.clock.now().toISOString(),
        entity: {
          name: (entityRow.rows[0]?.name as string) ?? '',
          profile: (entityRow.rows[0]?.entity_profile as string) ?? 'limited_company',
          framework: (entityRow.rows[0]?.accounting_framework as string) ?? 'ifrs_sme_2027',
        },
        period: { from: start, to: end },
        profitability: {
          netRevenueKobo: rev.toString(),
          grossProfitKobo: grossProfit.toString(),
          grossMarginPct: pct(grossProfit, rev),
          operatingProfitKobo: operatingProfit.toString(),
          operatingMarginPct: pct(operatingProfit, rev),
          netProfitKobo: netProfit.toString(),
          netMarginPct: pct(netProfit, rev),
        },
        liquidity: {
          totalCashKobo: totalCash.toString(),
          restrictedCashExcludedKobo: restrictedCash.toString(),
          availableUnrestrictedCashKobo: availableCash.toString(),
          workingCapitalKobo: workingCapital.toString(),
          currentRatio: ratio(currentAssets - restrictedCash, currentLiabilities),
          quickRatio: ratio(currentAssets - restrictedCash - inventory, currentLiabilities),
        },
        workingCapitalActivity: {
          receivablesKobo: ar.toString(),
          payablesKobo: ap.toString(),
          inventoryKobo: inventory.toString(),
          arTurnover: ratio(rev, ar),
          inventoryTurnover: ratio(cogs, inventory),
          topCustomerConcentrationPct: pct(
            BigInt(arConcentrationRow.rows[0]?.top_customer ?? '0'),
            BigInt(arConcentrationRow.rows[0]?.total_ar ?? '0'),
          ),
        },
        financingExposure: {
          outstandingPrincipalKobo: financingExposure.toString(),
          financingCostKobo: finExp.toString(),
          note: 'Financing principal is tracked separately from commercial turnover.',
        },
        accountingQuality: {
          openPostingExceptions: qualityRow.rows[0]?.open_exceptions ?? 0,
          pendingApprovals: qualityRow.rows[0]?.pending_approvals ?? 0,
          overdueBankReconciliations: qualityRow.rows[0]?.overdue_recon ?? 0,
        },
      };
    });
  }

  /** Time-stamped Financial Readiness Evidence Package PDF (PRD v2 §23). */
  async evidencePackagePdf(
    tenantId: string,
    from?: string,
    to?: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const r = await this.financialReadiness(tenantId, from, to);
    const now = this.clock.now();
    const doc: TableDoc = {
      slug: `evidence-package-${r.period.from}-to-${r.period.to}`,
      company: r.entity.name,
      title: 'Financial Readiness Evidence Package',
      subtitle: `Period ${r.period.from} to ${r.period.to} · Framework: ${r.entity.framework} · Profile: ${r.entity.profile}`,
      columns: [
        { key: 'section', label: 'Section', weight: 2 },
        { key: 'indicator', label: 'Indicator', weight: 4 },
        { key: 'value', label: 'Verified posted value', weight: 3 },
      ],
      rows: [
        { style: 'heading', cells: { section: 'Profitability', indicator: '', value: '' } },
        {
          cells: {
            section: 'Profitability',
            indicator: 'Net Revenue',
            value: `NGN ${(Number(r.profitability.netRevenueKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          cells: {
            section: 'Profitability',
            indicator: 'Gross Profit / Margin',
            value: `NGN ${(Number(r.profitability.grossProfitKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} (${r.profitability.grossMarginPct ?? 'N/A'}%)`,
          },
        },
        {
          cells: {
            section: 'Profitability',
            indicator: 'Operating Profit',
            value: `NGN ${(Number(r.profitability.operatingProfitKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} (${r.profitability.operatingMarginPct ?? 'N/A'}%)`,
          },
        },
        {
          cells: {
            section: 'Profitability',
            indicator: 'Net Profit / Margin',
            value: `NGN ${(Number(r.profitability.netProfitKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} (${r.profitability.netMarginPct ?? 'N/A'}%)`,
          },
        },
        {
          style: 'heading',
          cells: { section: 'Liquidity (Excl. Restricted Cash)', indicator: '', value: '' },
        },
        {
          cells: {
            section: 'Liquidity',
            indicator: 'Available Unrestricted Cash',
            value: `NGN ${(Number(r.liquidity.availableUnrestrictedCashKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          cells: {
            section: 'Liquidity',
            indicator: 'Restricted / 3rd-Party Cash Excluded',
            value: `NGN ${(Number(r.liquidity.restrictedCashExcludedKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          cells: {
            section: 'Liquidity',
            indicator: 'Working Capital',
            value: `NGN ${(Number(r.liquidity.workingCapitalKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          cells: {
            section: 'Liquidity',
            indicator: 'Current Ratio / Quick Ratio',
            value: `${r.liquidity.currentRatio ?? 'N/A'}x / ${r.liquidity.quickRatio ?? 'N/A'}x`,
          },
        },
        {
          style: 'heading',
          cells: { section: 'Working Capital & Financing', indicator: '', value: '' },
        },
        {
          cells: {
            section: 'AR / AP',
            indicator: 'Receivables / Payables',
            value: `NGN ${(Number(r.workingCapitalActivity.receivablesKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })} / NGN ${(Number(r.workingCapitalActivity.payablesKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          cells: {
            section: 'AR Concentration',
            indicator: 'Top Customer Concentration',
            value: `${r.workingCapitalActivity.topCustomerConcentrationPct ?? 'N/A'}%`,
          },
        },
        {
          cells: {
            section: 'Financing Exposure',
            indicator: 'Outstanding Principal (excl. turnover)',
            value: `NGN ${(Number(r.financingExposure.outstandingPrincipalKobo) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
          },
        },
        {
          style: 'heading',
          cells: { section: 'Accounting Quality Controls', indicator: '', value: '' },
        },
        {
          cells: {
            section: 'Quality',
            indicator: 'Open Posting Exceptions',
            value: String(r.accountingQuality.openPostingExceptions),
          },
        },
        {
          cells: {
            section: 'Quality',
            indicator: 'Pending Maker-Checker Approvals',
            value: String(r.accountingQuality.pendingApprovals),
          },
        },
        {
          cells: {
            section: 'Quality',
            indicator: 'Overdue Bank Reconciliations',
            value: String(r.accountingQuality.overdueBankReconciliations),
          },
        },
      ],
      notes: [
        'All figures are derived directly from posted general ledger journals as of the stated cut-off date.',
        'Owner capital, Qard/financing principal, deposits, and restricted charity funds are excluded from commercial revenue and unrestricted liquidity.',
        'Strong readiness indicators do not guarantee grant or financing approval; decisions remain with the relevant provider.',
      ],
    };
    const buffer = await this.exp.pdf(doc, now);
    return { filename: `${doc.slug}.pdf`, buffer };
  }

  // ------------------------------------------------------------------ Tier 3C: IAS 34, IFRS 7, IFRS 19

  private async condensedTotals(tx: Tx, from: string, to: string) {
    const [plQ, bsQ] = await Promise.all([
      tx.query<{ type: string; net: string }>(
        `SELECT a.type, COALESCE(SUM(jl.credit - jl.debit), 0)::text AS net
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.tenant_id = jl.tenant_id
           JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
          WHERE je.entry_date BETWEEN $1::date AND $2::date
            AND a.type IN ('income', 'expense')
          GROUP BY a.type`,
        [from, to],
      ),
      tx.query<{ type: string; net: string }>(
        `SELECT a.type, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.tenant_id = jl.tenant_id
           JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
          WHERE je.entry_date <= $1::date
            AND a.type IN ('asset', 'liability', 'equity')
          GROUP BY a.type`,
        [to],
      ),
    ]);
    const plMap = Object.fromEntries(plQ.rows.map((r) => [r.type, BigInt(r.net)]));
    const bsMap = Object.fromEntries(bsQ.rows.map((r) => [r.type, BigInt(r.net)]));
    const income = plMap.income ?? 0n;
    const expense = -(plMap.expense ?? 0n);
    return {
      incomeTotal: income.toString(),
      netProfit: (income - expense).toString(),
      assetsTotal: (bsMap.asset ?? 0n).toString(),
      liabilitiesTotal: (-(bsMap.liability ?? 0n)).toString(),
      equityTotal: (-(bsMap.equity ?? 0n)).toString(),
    };
  }

  async ias34Interim(
    tenantId: string,
    from: string,
    to: string,
    comparativeFrom?: string,
    comparativeTo?: string,
  ) {
    const prevYear = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
    const cFrom = comparativeFrom ?? prevYear(from);
    const cTo = comparativeTo ?? prevYear(to);

    const { cur, comp } = await this.db.forTenant(tenantId, async (tx) => {
      const [cur, comp] = await Promise.all([
        this.condensedTotals(tx, from, to),
        this.condensedTotals(tx, cFrom, cTo),
      ]);
      return { cur, comp };
    });

    const curRev = BigInt(cur.incomeTotal);
    const compRev = BigInt(comp.incomeTotal);
    const curNet = BigInt(cur.netProfit);
    const compNet = BigInt(comp.netProfit);

    return {
      standard: 'IAS 34 (Interim Financial Reporting)',
      interimPeriod: { from, to },
      comparativePeriod: { from: cFrom, to: cTo },
      condensedProfitOrLoss: {
        currentRevenueKobo: curRev.toString(),
        comparativeRevenueKobo: compRev.toString(),
        revenueVarianceKobo: (curRev - compRev).toString(),
        currentNetProfitKobo: curNet.toString(),
        comparativeNetProfitKobo: compNet.toString(),
        netProfitVarianceKobo: (curNet - compNet).toString(),
      },
      condensedBalanceSheet: {
        currentAssetsKobo: cur.assetsTotal,
        comparativeAssetsKobo: comp.assetsTotal,
        currentLiabilitiesKobo: cur.liabilitiesTotal,
        comparativeLiabilitiesKobo: comp.liabilitiesTotal,
        currentEquityKobo: cur.equityTotal,
        comparativeEquityKobo: comp.equityTotal,
      },
      requiredExplanatoryNotesChecklist: [
        'Statement of compliance with IAS 34 and consistent accounting policies',
        'Seasonality or cyclicality of interim operations',
        'Unusual items affecting assets, liabilities, equity, net income, or cash flows',
        'Changes in estimates reported in prior periods',
        'Material events subsequent to the end of the interim period',
      ],
    };
  }

  ifrs7RiskDisclosures(tenantId: string, asOf?: string) {
    const cut = asOf ?? new Date().toISOString().slice(0, 10);
    return this.db.forTenant(tenantId, async (tx) => {
      const [arQ, apQ, cashQ, fxQ] = await Promise.all([
        tx.query<{ bucket: string; total: string }>(
          `SELECT CASE
                    WHEN due_date >= $1::date THEN 'current'
                    WHEN ($1::date - due_date) <= 30 THEN 'days_1_30'
                    WHEN ($1::date - due_date) <= 60 THEN 'days_31_60'
                    WHEN ($1::date - due_date) <= 90 THEN 'days_61_90'
                    ELSE 'days_90_plus'
                  END AS bucket,
                  COALESCE(SUM(GREATEST(total - COALESCE((
                    SELECT SUM(a.amount) FROM allocations a WHERE a.invoice_id = sales_invoices.id
                  ), 0), 0)), 0)::text AS total
             FROM sales_invoices
            WHERE status = 'issued'
              AND issue_date <= $1::date
            GROUP BY 1`,
          [cut],
        ),
        tx.query<{ bucket: string; total: string }>(
          `SELECT CASE
                    WHEN (due_date - $1::date) <= 30 THEN 'within_30_days'
                    WHEN (due_date - $1::date) <= 90 THEN 'days_31_90'
                    WHEN (due_date - $1::date) <= 365 THEN 'days_91_365'
                    ELSE 'over_1_year'
                  END AS bucket,
                  COALESCE(SUM(GREATEST(total - COALESCE((
                    SELECT SUM(pa.amount) FROM payables_allocations pa WHERE pa.bill_id = bills.id
                  ), 0), 0)), 0)::text AS total
             FROM bills
            WHERE status = 'posted'
              AND bill_date <= $1::date
            GROUP BY 1`,
          [cut],
        ),
        tx.query<{ cash: string }>(
          `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS cash
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.tenant_id = jl.tenant_id
             JOIN accounts a ON a.id = jl.account_id AND a.tenant_id = jl.tenant_id
            WHERE je.entry_date <= $1::date AND a.code LIKE '11%'`,
          [cut],
        ),
        tx.query<{ currency: string; net_ngn: string }>(
          `SELECT je.currency AS currency,
                  COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net_ngn
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id AND je.tenant_id = jl.tenant_id
            WHERE je.entry_date <= $1::date
              AND je.currency IS NOT NULL
              AND je.currency <> 'NGN'
            GROUP BY je.currency`,
          [cut],
        ),
      ]);

      const arMap = Object.fromEntries(arQ.rows.map((r) => [r.bucket, r.total]));
      const apMap = Object.fromEntries(apQ.rows.map((r) => [r.bucket, r.total]));
      const totalAr = arQ.rows.reduce((acc, r) => acc + BigInt(r.total), 0n);
      const totalAp = apQ.rows.reduce((acc, r) => acc + BigInt(r.total), 0n);

      const fxExposures = fxQ.rows.map((r) => {
        const net = BigInt(r.net_ngn);
        const sens10 = net / 10n;
        return {
          currency: r.currency,
          netExposureNgnKobo: net.toString(),
          plus10PctSensitivityKobo: sens10.toString(),
          minus10PctSensitivityKobo: (-sens10).toString(),
        };
      });

      return {
        standard: 'IFRS 7 (Financial Instruments: Disclosures)',
        asOf: cut,
        creditRisk: {
          totalReceivablesExposureKobo: totalAr.toString(),
          ageingBucketsKobo: {
            current: arMap.current ?? '0',
            days1To30: arMap.days_1_30 ?? '0',
            days31To60: arMap.days_31_60 ?? '0',
            days61To90: arMap.days_61_90 ?? '0',
            days90Plus: arMap.days_90_plus ?? '0',
          },
        },
        liquidityRisk: {
          cashAndBankKobo: cashQ.rows[0]?.cash ?? '0',
          totalPayablesObligationKobo: totalAp.toString(),
          maturityLadderKobo: {
            within30Days: apMap.within_30_days ?? '0',
            days31To90: apMap.days_31_90 ?? '0',
            days91To365: apMap.days_91_365 ?? '0',
            over1Year: apMap.over_1_year ?? '0',
          },
        },
        marketCurrencyRisk: {
          exposures: fxExposures,
        },
      };
    });
  }

  async ifrs19ReducedDisclosures(tenantId: string, from: string, to: string) {
    const { totals, meta } = await this.db.forTenant(tenantId, async (tx) => {
      const [totals, tenantQ, rpQ, memoQ, ias19Q] = await Promise.all([
        this.condensedTotals(tx, from, to),
        tx.query(
          `SELECT t.name, ts.accounting_framework
             FROM tenants t
             LEFT JOIN tenant_settings ts ON ts.tenant_id = t.id
            WHERE t.id = $1`,
          [tenantId],
        ),
        tx.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM related_parties`),
        tx.query<{ cnt: string; total: string }>(
          `SELECT count(*)::text AS cnt, COALESCE(SUM(amount_minor), 0)::text AS total
             FROM memorandum_records WHERE status = 'open' AND register_code IN ('M01', 'M02')`,
        ),
        tx.query<{ cnt: string; closing: string }>(
          `SELECT count(*)::text AS cnt, COALESCE(SUM(closing_obligation_kobo), 0)::text AS closing
             FROM ias19_actuarial_schedules`,
        ),
      ]);
      return {
        totals,
        meta: {
          tenant: tenantQ.rows[0],
          relatedPartiesCount: Number(rpQ.rows[0]?.cnt ?? '0'),
          openCommitmentsCount: Number(memoQ.rows[0]?.cnt ?? '0'),
          openCommitmentsKobo: memoQ.rows[0]?.total ?? '0',
          definedBenefitPlansCount: Number(ias19Q.rows[0]?.cnt ?? '0'),
          definedBenefitClosingKobo: ias19Q.rows[0]?.closing ?? '0',
        },
      };
    });

    return {
      standard: 'IFRS 19 (Subsidiaries without Public Accountability: Disclosures)',
      period: { from, to },
      entityName: (meta.tenant?.name as string) ?? '',
      accountingFramework: (meta.tenant?.accounting_framework as string) ?? 'ifrs_full',
      eligibleForReducedDisclosures: true,
      requiredReducedDisclosures: {
        revenueTotalKobo: totals.incomeTotal,
        netProfitKobo: totals.netProfit,
        totalAssetsKobo: totals.assetsTotal,
        totalLiabilitiesKobo: totals.liabilitiesTotal,
        totalEquityKobo: totals.equityTotal,
        relatedPartiesCount: meta.relatedPartiesCount,
        openFinancingCommitmentsCount: meta.openCommitmentsCount,
        openFinancingCommitmentsKobo: meta.openCommitmentsKobo,
        definedBenefitPlansCount: meta.definedBenefitPlansCount,
        definedBenefitObligationKobo: meta.definedBenefitClosingKobo,
      },
      omittedFullIfrsDisclosuresPermitted: [
        'IFRS 8 Operating Segments',
        'IAS 33 Earnings per Share',
        'IFRS 7 Full Maturity Sensitivity Matrices (condensed liquidity & credit retained)',
        'IAS 19 Detailed Actuarial Sensitivity Ranges',
        'IFRS 15 Contract Asset/Liability Roll-forward Granularity',
      ],
    };
  }
}
