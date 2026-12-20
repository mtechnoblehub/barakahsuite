import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { updateVirtualAccountBankSchema } from '@barakah/contracts';
import { z } from 'zod';
import { DomainError } from '../../common/domain-error.js';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { VirtualAccountsService } from '../../virtual-accounts/virtual-accounts.service.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { staffCan } from './staff-permissions.js';

const bankKey = z.string().regex(/^[a-z0-9_]{2,40}$/);
const listQuery = z.object({
  status: z.enum(['pending', 'active', 'failed', 'suspended', 'closed']).optional(),
  bank: bankKey.optional(),
  q: z.string().trim().max(100).optional(),
});

const need = (req: StaffRequest, ...perms: Parameters<typeof staffCan>[1][]) => {
  if (!perms.some((p) => staffCan(req.staff!.role, p, req.staff!.permissions)))
    throw new DomainError('FORBIDDEN', 403, 'Your role cannot do this.');
};

/** Partner banks for virtual accounts, and every business's virtual account, for staff. */
@Public()
@UseGuards(PlatformGuard)
@Controller('admin/virtual-accounts')
export class PlatformVirtualAccountsController {
  constructor(
    @Inject(PlatformDbService) private readonly db: PlatformDbService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(VirtualAccountsService) private readonly va: VirtualAccountsService,
  ) {}

  @Get('banks')
  async banks(@Req() req: StaffRequest) {
    need(req, 'settings:manage', 'finance:read');
    const provider = this.va.provider;
    const rows = await this.db.tx(
      async (tx) =>
        (
          await tx.query(
            `SELECT b.key, b.name, b.enabled, b.sort_order, b.updated_at,
                    (SELECT count(*)::int FROM virtual_accounts v WHERE v.bank_key = b.key) AS accounts
               FROM virtual_account_banks b ORDER BY b.sort_order, b.name`,
          )
        ).rows,
    );
    return {
      provider: provider?.name ?? null,
      banks: rows.map((b) => ({
        key: b.key,
        name: b.name,
        enabled: b.enabled,
        sortOrder: b.sort_order,
        accounts: b.accounts,
        /** the server holds credentials for this bank; without them it is never offered, even when switched on */
        connected: !!provider && provider.connectionFor(b.key) !== null,
        updatedAt: b.updated_at,
      })),
    };
  }

  @Patch('banks/:key')
  async updateBank(
    @Req() req: StaffRequest,
    @Param('key', new ZodValidationPipe(bankKey)) key: string,
    @Body(new ZodValidationPipe(updateVirtualAccountBankSchema))
    body: z.infer<typeof updateVirtualAccountBankSchema>,
  ) {
    need(req, 'settings:manage');
    await this.db.tx(async (tx) => {
      const cur = (
        await tx.query(
          `SELECT name, enabled FROM virtual_account_banks WHERE key = $1 FOR UPDATE`,
          [key],
        )
      ).rows[0];
      if (!cur) throw new DomainError('NOT_FOUND', 404, 'That bank was not found.');
      await tx.query(
        `UPDATE virtual_account_banks
            SET enabled = COALESCE($2, enabled), name = COALESCE($3, name), sort_order = COALESCE($4, sort_order),
                updated_by = $5, updated_at = now()
          WHERE key = $1`,
        [key, body.enabled ?? null, body.name ?? null, body.sortOrder ?? null, req.staff!.id],
      );
      const what =
        body.enabled === undefined || body.enabled === cur.enabled
          ? `Updated the partner bank ${body.name ?? cur.name}`
          : `${body.enabled ? 'Switched on' : 'Switched off'} ${cur.name} for new virtual accounts`;
      await this.audit.record(tx, req.staff!, {
        action: 'virtual_account_bank.updated',
        entityType: 'virtual_account_bank',
        entityId: key,
        summary: what,
        ip: req.ip,
      });
    });
    return this.banks(req);
  }

  @Get()
  async list(
    @Req() req: StaffRequest,
    @Query(new ZodValidationPipe(listQuery)) q: z.infer<typeof listQuery>,
  ) {
    need(req, 'finance:read', 'companies:read');
    return this.db.tx(async (tx) => {
      const rows = (
        await tx.query(
          `SELECT v.tenant_id, t.name AS business, v.bank_key, b.name AS bank_name, v.status, v.account_number,
                  v.attempts, v.last_error, v.provisioned_at, v.created_at,
                  COALESCE(p.received, 0)::text AS received, COALESCE(p.payments, 0)::int AS payments
             FROM virtual_accounts v
             JOIN tenants t ON t.id = v.tenant_id
             JOIN virtual_account_banks b ON b.key = v.bank_key
             LEFT JOIN LATERAL (
               SELECT sum(amount) FILTER (WHERE status = 'received') AS received,
                      count(*) FILTER (WHERE status <> 'reversed') AS payments
                 FROM virtual_account_payments x WHERE x.virtual_account_id = v.id
             ) p ON true
            WHERE ($1::text IS NULL OR v.status = $1)
              AND ($2::text IS NULL OR v.bank_key = $2)
              AND ($3::text IS NULL OR t.name ILIKE '%' || $3 || '%' OR v.account_number = $3)
            ORDER BY v.created_at DESC
            LIMIT 500`,
          [q.status ?? null, q.bank ?? null, q.q || null],
        )
      ).rows;
      const counts = (
        await tx.query(`SELECT status, count(*)::int AS n FROM virtual_accounts GROUP BY status`)
      ).rows;
      return {
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        accounts: rows.map((r) => ({
          tenantId: r.tenant_id,
          business: r.business,
          bankKey: r.bank_key,
          bankName: r.bank_name,
          status: r.status,
          accountNumber: r.account_number,
          attempts: r.attempts,
          lastError: r.last_error,
          openedAt: r.provisioned_at,
          requestedAt: r.created_at,
          received: r.received,
          payments: r.payments,
        })),
      };
    });
  }

  @Post(':tenantId/retry')
  @HttpCode(200)
  async retry(@Req() req: StaffRequest, @Param('tenantId', new ParseUUIDPipe()) tenantId: string) {
    need(req, 'support:act', 'settings:manage');
    const outcome = await this.va.retry(tenantId);
    await this.db.tx((tx) =>
      this.audit.record(tx, req.staff!, {
        action: 'virtual_account.retried',
        entityType: 'tenant',
        entityId: tenantId,
        summary: `Retried opening a virtual account (${outcome})`,
        ip: req.ip,
      }),
    );
    return { outcome };
  }
}
