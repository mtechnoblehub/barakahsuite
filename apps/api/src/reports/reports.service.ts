import { Inject, Injectable, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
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
export type Format = 'json' | 'xlsx' | 'pdf';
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
    const buf =
      format === 'xlsx' ? await this.exp.xlsx(d) : await this.exp.pdf(d, this.clock.now());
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
}
