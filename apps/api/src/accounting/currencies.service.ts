import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { EntitlementsService } from '../access/entitlements.service.js';
import { AuditService } from '../audit/audit.service.js';
import { DomainError } from '../common/domain-error.js';
import { DbService } from '../db/db.service.js';
import { lagosDate } from '../accounting/shared.js';

export const SUPPORTED_CURRENCIES = [
  { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', isBase: true },
  { code: 'USD', name: 'US Dollar', symbol: '$', isBase: false },
  { code: 'GBP', name: 'British Pound', symbol: '£', isBase: false },
  { code: 'EUR', name: 'Euro', symbol: '€', isBase: false },
  { code: 'SAR', name: 'Saudi Riyal', symbol: 'SAR', isBase: false },
  { code: 'AED', name: 'UAE Dirham', symbol: 'AED', isBase: false },
  { code: 'GHS', name: 'Ghanaian Cedi', symbol: '₵', isBase: false },
  { code: 'XOF', name: 'West African CFA Franc', symbol: 'CFA', isBase: false },
  { code: 'KES', name: 'Kenyan Shilling', symbol: 'KSh', isBase: false },
  { code: 'ZAR', name: 'South African Rand', symbol: 'R', isBase: false },
  { code: 'CAD', name: 'Canadian Dollar', symbol: 'CA$', isBase: false },
] as const;

const FOREIGN_CODES = SUPPORTED_CURRENCIES.filter((c) => !c.isBase).map((c) => c.code);
const VALID_FOREIGN = new Set<string>(FOREIGN_CODES);

const LIVE_CACHE_TTL_MS = 15 * 60_000; // 15 minutes
let liveCache: {
  fetchedAt: number;
  updatedAt: string;
  source: string;
  ratesToNgn: Record<string, number>;
} | null = null;

async function fetchLiveRatesFromProvider(): Promise<{
  updatedAt: string;
  source: string;
  ratesToNgn: Record<string, number>;
} | null> {
  if (liveCache && Date.now() - liveCache.fetchedAt < LIVE_CACHE_TTL_MS) {
    return {
      updatedAt: liveCache.updatedAt,
      source: liveCache.source,
      ratesToNgn: liveCache.ratesToNgn,
    };
  }

  const endpoints = [
    { url: 'https://open.er-api.com/v6/latest/NGN', source: 'open.er-api.com' },
    { url: 'https://api.exchangerate-api.com/v4/latest/NGN', source: 'exchangerate-api.com' },
  ];

  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(ep.url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = (await res.json()) as {
        rates?: Record<string, number>;
        time_last_update_utc?: string;
      };
      if (!json.rates) continue;

      const ratesToNgn: Record<string, number> = {};
      for (const code of FOREIGN_CODES) {
        const ngnToForeign = json.rates[code];
        if (typeof ngnToForeign === 'number' && ngnToForeign > 0) {
          ratesToNgn[code] = Number((1 / ngnToForeign).toFixed(4));
        }
      }
      if (Object.keys(ratesToNgn).length > 0) {
        const updatedAt = json.time_last_update_utc
          ? new Date(json.time_last_update_utc).toISOString()
          : new Date().toISOString();
        liveCache = { fetchedAt: Date.now(), updatedAt, source: ep.source, ratesToNgn };
        return { updatedAt, source: ep.source, ratesToNgn };
      }
    } catch {
      // Try next fallback endpoint
    }
  }
  return liveCache
    ? {
        updatedAt: liveCache.updatedAt,
        source: liveCache.source,
        ratesToNgn: liveCache.ratesToNgn,
      }
    : null;
}

@Injectable()
export class CurrenciesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(EntitlementsService) private readonly entitlements: EntitlementsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(tenantId: string) {
    const data = await this.db.forTenant(tenantId, async (tx) => {
      const ent = await this.entitlements.snapshotInTx(tx);
      const { rows } = await tx.query<{
        id: string;
        currency_code: string;
        rate_to_ngn: string;
        effective_date: Date | string;
        notes: string | null;
        updated_at: Date;
      }>(
        `SELECT id, currency_code, rate_to_ngn::text, effective_date, notes, updated_at
           FROM currency_rates
          ORDER BY currency_code ASC, effective_date DESC
          LIMIT 200`,
      );

      const rates = rows.map((r) => ({
        id: r.id,
        currencyCode: r.currency_code.trim(),
        rateToNgn: Number(r.rate_to_ngn),
        effectiveDate:
          typeof r.effective_date === 'string'
            ? r.effective_date.slice(0, 10)
            : lagosDate(r.effective_date),
        notes: r.notes,
        updatedAt: r.updated_at.toISOString(),
      }));

      return { enabled: ent.features.multi_currency, rates };
    });

    const live = data.enabled ? await fetchLiveRatesFromProvider() : null;

    // Combine live market rates with any tenant manual overrides (manual overrides win)
    const latestByCode: Record<string, number> = { NGN: 1, ...(live?.ratesToNgn ?? {}) };
    const seenOverride = new Set<string>();
    for (const r of data.rates) {
      if (!seenOverride.has(r.currencyCode)) {
        seenOverride.add(r.currencyCode);
        latestByCode[r.currencyCode] = r.rateToNgn;
      }
    }

    return {
      enabled: data.enabled,
      baseCurrency: 'NGN',
      supported: SUPPORTED_CURRENCIES,
      rates: data.rates,
      latestByCode,
      liveRates: live?.ratesToNgn ?? null,
      liveUpdatedAt: live?.updatedAt ?? null,
      liveSource: live?.source ?? null,
    };
  }

  /** Fetches real-time market exchange rates and saves them for today's date. */
  async syncLiveRates(actor: { tenantId: string; userId: string }) {
    const live = await fetchLiveRatesFromProvider();
    if (!live || Object.keys(live.ratesToNgn).length === 0) {
      throw new DomainError(
        'LIVE_RATES_UNAVAILABLE',
        503,
        'Could not reach the live exchange-rate feed right now. Try again shortly or enter a rate manually.',
      );
    }

    const effDate = lagosDate(new Date());
    return this.db.forTenant(actor.tenantId, async (tx) => {
      const ent = await this.entitlements.snapshotInTx(tx);
      if (!ent.features.multi_currency) {
        throw new DomainError(
          'MULTI_CURRENCY_UPGRADE_REQUIRED',
          402,
          'Multi-currency support is available on Growth Standard, Growth Premium, and Enterprise plans.',
        );
      }

      let synced = 0;
      for (const [code, rate] of Object.entries(live.ratesToNgn)) {
        if (!VALID_FOREIGN.has(code) || !Number.isFinite(rate) || rate <= 0) continue;
        await tx.query(
          `INSERT INTO currency_rates (id, tenant_id, currency_code, rate_to_ngn, effective_date, notes, updated_by)
           VALUES ($1, $2, $3, $4, $5::date, $6, $7)
           ON CONFLICT (tenant_id, currency_code, effective_date) DO UPDATE
             SET rate_to_ngn = EXCLUDED.rate_to_ngn,
                 notes = EXCLUDED.notes,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = now()`,
          [
            randomUUID(),
            actor.tenantId,
            code,
            rate,
            effDate,
            `Live rate (${live.source})`,
            actor.userId,
          ],
        );
        synced++;
      }

      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        module: 'accounting',
        action: 'currency_rates_synced_live',
        entityType: 'currency_rate',
        entityId: actor.tenantId,
        summary: `Synced ${synced} real-time exchange rates from ${live.source} for ${effDate}`,
      });

      return { synced, effectiveDate: effDate, updatedAt: live.updatedAt, source: live.source };
    });
  }

  async upsertRate(
    actor: { tenantId: string; userId: string },
    input: { currencyCode: string; rateToNgn: number; effectiveDate?: string; notes?: string },
  ) {
    const code = input.currencyCode.trim().toUpperCase();
    if (!VALID_FOREIGN.has(code)) {
      throw new DomainError('INVALID_CURRENCY', 422, `Unsupported foreign currency "${code}".`);
    }
    if (!Number.isFinite(input.rateToNgn) || input.rateToNgn <= 0) {
      throw new DomainError('INVALID_RATE', 422, 'Exchange rate must be greater than zero.');
    }

    return this.db.forTenant(actor.tenantId, async (tx) => {
      const ent = await this.entitlements.snapshotInTx(tx);
      if (!ent.features.multi_currency) {
        throw new DomainError(
          'MULTI_CURRENCY_UPGRADE_REQUIRED',
          402,
          'Multi-currency support is available on Growth Standard, Growth Premium, and Enterprise plans. Upgrade in Plan & Billing to configure exchange rates.',
        );
      }

      const effDate = input.effectiveDate || lagosDate(new Date());
      const id = randomUUID();
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO currency_rates (id, tenant_id, currency_code, rate_to_ngn, effective_date, notes, updated_by)
         VALUES ($1, $2, $3, $4, $5::date, $6, $7)
         ON CONFLICT (tenant_id, currency_code, effective_date) DO UPDATE
           SET rate_to_ngn = EXCLUDED.rate_to_ngn,
               notes = EXCLUDED.notes,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()
         RETURNING id`,
        [
          id,
          actor.tenantId,
          code,
          input.rateToNgn,
          effDate,
          input.notes?.trim() || null,
          actor.userId,
        ],
      );

      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        module: 'accounting',
        action: 'currency_rate_saved',
        entityType: 'currency_rate',
        entityId: rows[0]!.id,
        summary: `Set ${code} exchange rate to ₦${input.rateToNgn.toLocaleString()} (effective ${effDate})`,
      });

      return {
        id: rows[0]!.id,
        currencyCode: code,
        rateToNgn: input.rateToNgn,
        effectiveDate: effDate,
      };
    });
  }

  async deleteRate(actor: { tenantId: string; userId: string }, id: string) {
    return this.db.forTenant(actor.tenantId, async (tx) => {
      const res = await tx.query<{ currency_code: string }>(
        `DELETE FROM currency_rates WHERE id = $1 RETURNING currency_code`,
        [id],
      );
      if (!res.rowCount) throw new DomainError('NOT_FOUND', 404, 'Exchange rate not found.');
      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        actorId: actor.userId,
        module: 'accounting',
        action: 'currency_rate_deleted',
        entityType: 'currency_rate',
        entityId: id,
        summary: `Removed ${res.rows[0]!.currency_code.trim()} exchange rate`,
      });
      return { ok: true };
    });
  }

  /** FX Exposure, Realised/Unrealised Gain-Loss & Rate Register Report (PRD v2 §8). */
  async fxReport(tenantId: string) {
    return this.db.forTenant(tenantId, async (tx) => {
      const [settingsRow, exposureRows, realisedRow, revalRows, ratesRows] = await Promise.all([
        tx.query<{ functional_currency: string | null }>(
          `SELECT functional_currency FROM tenant_settings LIMIT 1`,
        ),
        tx.query<{ currency: string; net_kobo: string; fx_net: string }>(
          `SELECT l.currency,
                  COALESCE(SUM(l.debit - l.credit), 0)::text AS net_kobo,
                  COALESCE(SUM(CASE WHEN l.debit > 0 THEN COALESCE(l.fx_amount, 0) ELSE -COALESCE(l.fx_amount, 0) END), 0)::text AS fx_net
             FROM journal_lines l
            WHERE l.currency IS NOT NULL AND l.currency <> 'NGN'
            GROUP BY l.currency
            ORDER BY l.currency`,
        ),
        tx.query<{ gain_kobo: string; loss_kobo: string }>(
          `SELECT COALESCE(SUM(CASE WHEN a.code = '7105' OR a.framework_code = '7105' THEN l.credit - l.debit ELSE 0 END), 0)::text AS gain_kobo,
                  COALESCE(SUM(CASE WHEN a.code = '7202' OR a.framework_code = '7202' THEN l.debit - l.credit ELSE 0 END), 0)::text AS loss_kobo
             FROM journal_lines l
             JOIN accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id`,
        ),
        tx.query(
          `SELECT id, as_of::text AS as_of, status, detail, created_at
             FROM fx_revaluations
            ORDER BY as_of DESC, created_at DESC
            LIMIT 50`,
        ),
        tx.query(
          `SELECT currency_code, rate_to_ngn::text AS rate_to_ngn, effective_date::text AS effective_date, notes
             FROM currency_rates
            ORDER BY effective_date DESC, currency_code ASC
            LIMIT 100`,
        ),
      ]);

      return {
        functionalCurrency: settingsRow.rows[0]?.functional_currency ?? 'NGN',
        exposureByCurrency: exposureRows.rows.map((r) => ({
          currency: r.currency,
          functionalNetKobo: r.net_kobo,
          foreignNetMinor: r.fx_net,
        })),
        realisedFx: {
          gainKobo: realisedRow.rows[0]?.gain_kobo ?? '0',
          lossKobo: realisedRow.rows[0]?.loss_kobo ?? '0',
        },
        revaluationLog: revalRows.rows,
        rateRegister: ratesRows.rows,
      };
    });
  }
}
