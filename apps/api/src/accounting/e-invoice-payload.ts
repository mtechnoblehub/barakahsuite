/** An e-invoice in the layout NRS publishes, as access point providers take it. Amounts are in naira. */

export interface EInvoiceParty {
  name: string;
  tin: string;
  email: string;
  phone: string;
  street: string;
  city: string;
}
export interface EInvoiceLine {
  description: string;
  quantityMilli: string | number;
  unitPrice: string | number;
  discountBp?: number;
  taxRateBp?: number;
  taxExempt?: boolean;
  net: string | number;
  vat: string | number;
  code: string;
  service: boolean;
}
export interface EInvoiceDocument {
  type: 'sales_invoice' | 'credit_note' | 'debit_note';
  irn: string;
  issueDate: string;
  issueTime: string;
  dueDate: string;
  payment: 'PENDING' | 'PARTIAL' | 'PAID';
  currency?: string;
  original?: { irn: string; issueDate: string };
  businessId: string;
  supplier: EInvoiceParty;
  /** left out when the customer has no tax number */
  customer: EInvoiceParty | null;
  lines: EInvoiceLine[];
}

const TYPE = { sales_invoice: '381', credit_note: '380', debit_note: '384' } as const;
const naira = (kobo: bigint) => Number(kobo) / 100;

/** The number NRS knows a document by: our number, the service ID it gave the business, and the date. */
export const invoiceReference = (number: string, serviceId: string, issueDate: string) =>
  `${number.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}-${serviceId}-${issueDate.replaceAll('-', '')}`;

/** The town in an address: what follows its last comma. */
export const townOf = (address: string) => address.split(',').at(-1)!.trim();

const party = (p: EInvoiceParty) => ({
  party_name: p.name.slice(0, 100),
  tin: p.tin,
  email: p.email,
  telephone: p.phone.startsWith('0') ? `+234${p.phone.slice(1)}` : p.phone,
  postal_address: {
    street_name: p.street.slice(0, 150),
    city_name: p.city.slice(0, 100),
    postal_zone: '',
    country: 'NG',
  },
});

export function eInvoicePayload(d: EInvoiceDocument) {
  const rates = new Map<string, { bp: number; exempt: boolean; net: bigint; vat: bigint }>();
  let net = 0n;
  let vat = 0n;
  for (const l of d.lines) {
    const bp = l.taxRateBp ?? 0;
    const exempt = Boolean(l.taxExempt) && bp === 0;
    const k = `${bp}:${exempt ? 'E' : 'Z'}`;
    const r = rates.get(k) ?? { bp, exempt, net: 0n, vat: 0n };
    r.net += BigInt(l.net);
    r.vat += BigInt(l.vat);
    rates.set(k, r);
    net += BigInt(l.net);
    vat += BigInt(l.vat);
  }
  return {
    business_id: d.businessId,
    irn: d.irn,
    invoice_kind: d.customer ? 'B2B' : 'B2C',
    issue_date: d.issueDate,
    due_date: d.dueDate,
    issue_time: d.issueTime,
    invoice_type_code: TYPE[d.type],
    payment_status: d.payment,
    tax_point_date: d.issueDate,
    document_currency_code: d.currency ?? 'NGN',
    tax_currency_code: 'NGN',
    ...(d.original
      ? { billing_reference: [{ irn: d.original.irn, issue_date: d.original.issueDate }] }
      : {}),
    accounting_supplier_party: party(d.supplier),
    ...(d.customer ? { accounting_customer_party: party(d.customer) } : {}),
    invoice_line: d.lines.map((l) => {
      const qty = Number(l.quantityMilli) / 1000;
      const gross = (BigInt(l.unitPrice) * BigInt(l.quantityMilli) + 500n) / 1000n;
      return {
        ...(l.service
          ? { isic_code: l.code, service_category: l.description }
          : { hsn_code: l.code, product_category: l.description }),
        discount_rate: (l.discountBp ?? 0) / 100,
        discount_amount: naira(l.discountBp ? gross - BigInt(l.net) : 0n),
        fee_rate: 0,
        fee_amount: 0,
        invoiced_quantity: qty,
        line_extension_amount: naira(BigInt(l.net)),
        item: {
          name: l.description,
          description: l.description,
          sellers_item_identification: l.code,
        },
        price: { price_amount: naira(BigInt(l.unitPrice)), base_quantity: 1, price_unit: 'EA' },
      };
    }),
    tax_total: [
      {
        tax_amount: naira(vat),
        tax_subtotal: [...rates.values()].map((r) => ({
          taxable_amount: naira(r.net),
          tax_amount: naira(r.vat),
          tax_category: {
            id: r.bp > 0 ? 'STANDARD_VAT' : r.exempt ? 'EXEMPT' : 'ZERO_VAT',
            percent: r.bp / 100,
          },
        })),
      },
    ],
    legal_monetary_total: {
      line_extension_amount: naira(net),
      tax_exclusive_amount: naira(net),
      tax_inclusive_amount: naira(net + vat),
      payable_amount: naira(net + vat),
    },
  };
}
