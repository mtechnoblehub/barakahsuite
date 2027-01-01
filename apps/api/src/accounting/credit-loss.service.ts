import { Inject, Injectable } from '@nestjs/common';
import type { applyCreditLossSchema, creditLossRatesSchema } from '@barakah/contracts';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { DbService } from '../db/db.service.js';
import { AdjustmentsService } from './adjustments.service.js';
import { DEFAULT_BANDS } from './ageing.js';
import { BUCKETS } from './sales.logic.js';
import { SalesService } from './sales.service.js';
import { fail } from './shared.js';

interface Actor {
  tenantId: string;
  userId: string;
}

/** What to set aside for bad debts, from how late customers are and how much of each band is not expected back. */
@Injectable()
export class CreditLossService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(AdjustmentsService) private readonly adjustments: AdjustmentsService,
  ) {}

  async estimate(tenantId: string, asOf?: string) {
    const set = await this.db.forTenant(
      tenantId,
      async (tx) => (await tx.query(`SELECT bands, rates FROM credit_loss_rates`)).rows[0],
    );
    const bands = (set?.bands as number[] | undefined) ?? DEFAULT_BANDS;
    const rates = (set?.rates as number[] | undefined) ?? [0, 0, 0, 0, 0];
    const ageing = await this.sales.ageing(tenantId, asOf, { bands });
    const { allowance, adjustments } = await this.adjustments.list(tenantId, { group: 'bad_debt' });
    const totals = ageing.totals as Record<string, string>;
    const rows = BUCKETS.map((b, n) => {
      const owed = BigInt(totals[b]!);
      return {
        label: ageing.bandLabels[n]!,
        owed: owed.toString(),
        rateBp: rates[n]!,
        expectedLoss: ((owed * BigInt(rates[n]!) + 5_000n) / 10_000n).toString(),
      };
    });
    const needed = rows.reduce((s, r) => s + BigInt(r.expectedLoss), 0n);
    return {
      asOf: ageing.asOf,
      bands,
      rates,
      isSet: Boolean(set),
      rows,
      needed: needed.toString(),
      held: allowance,
      /** above zero: more has to be set aside; below zero: some can be released */
      change: (needed - BigInt(allowance)).toString(),
      waiting: adjustments.some(
        (x) =>
          x.status === 'requested' &&
          (x.kind === 'bad_debt_allowance' || x.kind === 'bad_debt_release'),
      ),
    };
  }

  async saveRates(a: Actor, i: z.infer<typeof creditLossRatesSchema>) {
    await this.db.forTenant(a.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO credit_loss_rates (tenant_id, bands, rates, updated_by) VALUES ($1,$2,$3,$4)
         ON CONFLICT (tenant_id) DO UPDATE SET bands=EXCLUDED.bands, rates=EXCLUDED.rates, updated_by=EXCLUDED.updated_by, updated_at=now()`,
        [a.tenantId, i.bands, i.rates, a.userId],
      );
      await this.audit.record(tx, {
        module: 'accounting',
        action: 'credit_loss_rates_changed',
        category: 'financial',
        entityType: 'credit_loss_rates',
        entityId: a.tenantId,
        summary: `Bad debt rates set to ${i.rates.map((r) => `${r / 100}%`).join(', ')}`,
      });
    });
    return this.estimate(a.tenantId);
  }

  /** Brings what is set aside to what the ageing calls for. It waits for a second person like any other allowance. */
  async apply(a: Actor, i: z.infer<typeof applyCreditLossSchema>) {
    const e = await this.estimate(a.tenantId, i.date);
    if (!e.isSet)
      throw fail('RATES_NOT_SET', 409, 'Say how much of each late band you do not expect first');
    if (e.waiting)
      throw fail(
        'ALREADY_WAITING',
        409,
        'A change to what is set aside waits for approval already',
      );
    const change = BigInt(e.change);
    if (change === 0n)
      throw fail(
        'NOTHING_TO_CHANGE',
        409,
        'What is set aside is already what the ageing calls for',
      );
    return this.adjustments.create(a, {
      kind: change > 0n ? 'bad_debt_allowance' : 'bad_debt_release',
      date: i.date,
      amount: (change > 0n ? change : -change).toString(),
      reason: i.reason,
    });
  }
}
