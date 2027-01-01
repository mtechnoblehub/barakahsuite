import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  type AdjustmentInput,
  adjustmentSchema,
  applyCreditLossSchema,
  cancelSchema,
  classifySurplusSchema,
  closeTillSchema,
  creditLossRatesSchema,
  debitNoteSchema,
  decisionSchema,
  landedCostSchema,
  openTillSchema,
  recurringDocumentSchema,
  securityDepositSchema,
  settleDepositSchema,
} from '@barakah/contracts';
import { z } from 'zod';
import { RequireModule, RequirePermission } from '../access/require.decorators.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { actor } from '../org/org.guards.js';
import { AdjustmentsService } from './adjustments.service.js';
import { CreditLossService } from './credit-loss.service.js';
import { LandedCostsService } from './landed-costs.service.js';
import { RecurringDocumentsService } from './recurring-documents.service.js';
import { SecurityDepositsService } from './security-deposits.service.js';
import { SalesService } from './sales.service.js';
import { fail } from './shared.js';
import { TillService } from './till.service.js';

const uuid = new ParseUUIDPipe();
const adjustmentQuery = z
  .object({
    invoiceId: z.string().uuid().optional(),
    billId: z.string().uuid().optional(),
    receiptId: z.string().uuid().optional(),
    group: z.enum(['bad_debt', 'retention', 'chargeback']).optional(),
  })
  .strict();
const estimateQuery = z
  .object({
    asOf: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();
const body = <T extends z.ZodType>(s: T) => Body(new ZodValidationPipe(s));
type Recurring = z.infer<typeof recurringDocumentSchema>;
type Decision = z.infer<typeof decisionSchema>;
type Reason = z.infer<typeof cancelSchema>;

/** Bad debts, retention, card disputes, debit notes, recurring invoices and bills, landed costs and the till. */
@Controller('accounting')
@RequireModule('accounting')
export class AdjustmentsController {
  constructor(
    @Inject(AdjustmentsService) private readonly adjustments: AdjustmentsService,
    @Inject(SalesService) private readonly sales: SalesService,
    @Inject(RecurringDocumentsService) private readonly recurring: RecurringDocumentsService,
    @Inject(LandedCostsService) private readonly landed: LandedCostsService,
    @Inject(TillService) private readonly till: TillService,
    @Inject(CreditLossService) private readonly creditLoss: CreditLossService,
    @Inject(SecurityDepositsService) private readonly deposits: SecurityDepositsService,
  ) {}

  @Get('adjustments')
  @RequirePermission('accounting:payment:read')
  list(@Query(new ZodValidationPipe(adjustmentQuery)) q: z.infer<typeof adjustmentQuery>) {
    return this.adjustments.list(actor().tenantId, q);
  }
  @Post('adjustments')
  @RequirePermission('accounting:payment:create')
  create(@body(adjustmentSchema) b: AdjustmentInput) {
    return this.adjustments.create(actor(), b);
  }
  @Post('adjustments/:id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  decide(@Param('id', uuid) id: string, @body(decisionSchema) b: Decision) {
    return this.adjustments.decide(actor(), id, b);
  }
  @Post('adjustments/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  reverse(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.adjustments.reverse(actor(), id, b.reason);
  }

  @Get('bad-debts/estimate')
  @RequirePermission('accounting:payment:read')
  estimate(@Query(new ZodValidationPipe(estimateQuery)) q: z.infer<typeof estimateQuery>) {
    return this.creditLoss.estimate(actor().tenantId, q.asOf);
  }
  @Put('bad-debts/rates')
  @RequirePermission('accounting:payment:approve')
  lossRates(@body(creditLossRatesSchema) b: z.infer<typeof creditLossRatesSchema>) {
    return this.creditLoss.saveRates(actor(), b);
  }
  @Post('bad-debts/apply-estimate')
  @RequirePermission('accounting:payment:create')
  applyEstimate(@body(applyCreditLossSchema) b: z.infer<typeof applyCreditLossSchema>) {
    return this.creditLoss.apply(actor(), b);
  }

  @Get('security-deposits')
  @RequirePermission('accounting:payment:read')
  listDeposits() {
    return this.deposits.list(actor().tenantId);
  }
  @Post('security-deposits')
  @RequirePermission('accounting:payment:approve')
  addDeposit(@body(securityDepositSchema) b: z.infer<typeof securityDepositSchema>) {
    return this.deposits.create(actor(), b);
  }
  @Post('security-deposits/:id/settle')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  settleDeposit(
    @Param('id', uuid) id: string,
    @body(settleDepositSchema) b: z.infer<typeof settleDepositSchema>,
  ) {
    return this.deposits.settle(actor(), id, b);
  }

  @Post('debit-notes')
  @RequirePermission('accounting:invoice:create')
  debitNote(@body(debitNoteSchema) b: z.infer<typeof debitNoteSchema>) {
    return this.sales.createDebitNote(actor(), b);
  }

  // ---- recurring invoices
  @Get('recurring-invoices')
  @RequirePermission('accounting:invoice:read')
  invoices() {
    return this.recurring.list(actor().tenantId, 'invoice');
  }
  @Post('recurring-invoices')
  @RequirePermission('accounting:invoice:create')
  addInvoice(@body(recurringDocumentSchema) b: Recurring) {
    return this.recurring.save(actor(), this.of('invoice', b));
  }
  @Post('recurring-invoices/run')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:create')
  runInvoices() {
    return this.recurring.runDue(actor().tenantId, 'invoice');
  }
  @Put('recurring-invoices/:id')
  @RequirePermission('accounting:invoice:edit')
  editInvoice(@Param('id', uuid) id: string, @body(recurringDocumentSchema) b: Recurring) {
    return this.recurring.save(actor(), this.of('invoice', b), id);
  }
  @Post('recurring-invoices/:id/resume')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:edit')
  resumeInvoice(@Param('id', uuid) id: string) {
    return this.recurring.setActive(actor(), 'invoice', id, true);
  }
  @Post('recurring-invoices/:id/stop')
  @HttpCode(200)
  @RequirePermission('accounting:invoice:edit')
  stopInvoice(@Param('id', uuid) id: string) {
    return this.recurring.setActive(actor(), 'invoice', id, false);
  }
  @Put('recurring-invoices/:id/issue-itself')
  @RequirePermission('accounting:invoice:approve')
  allowInvoice(@Param('id', uuid) id: string) {
    return this.recurring.allowIssuing(actor(), 'invoice', id, true);
  }
  @Delete('recurring-invoices/:id/issue-itself')
  @RequirePermission('accounting:invoice:approve')
  reviewInvoice(@Param('id', uuid) id: string) {
    return this.recurring.allowIssuing(actor(), 'invoice', id, false);
  }

  // ---- recurring bills
  @Get('recurring-bills')
  @RequirePermission('accounting:bill:read')
  bills() {
    return this.recurring.list(actor().tenantId, 'bill');
  }
  @Post('recurring-bills')
  @RequirePermission('accounting:bill:create')
  addBill(@body(recurringDocumentSchema) b: Recurring) {
    return this.recurring.save(actor(), this.of('bill', b));
  }
  @Post('recurring-bills/run')
  @HttpCode(200)
  @RequirePermission('accounting:bill:create')
  runBills() {
    return this.recurring.runDue(actor().tenantId, 'bill');
  }
  @Put('recurring-bills/:id')
  @RequirePermission('accounting:bill:edit')
  editBill(@Param('id', uuid) id: string, @body(recurringDocumentSchema) b: Recurring) {
    return this.recurring.save(actor(), this.of('bill', b), id);
  }
  @Post('recurring-bills/:id/resume')
  @HttpCode(200)
  @RequirePermission('accounting:bill:edit')
  resumeBill(@Param('id', uuid) id: string) {
    return this.recurring.setActive(actor(), 'bill', id, true);
  }
  @Post('recurring-bills/:id/stop')
  @HttpCode(200)
  @RequirePermission('accounting:bill:edit')
  stopBill(@Param('id', uuid) id: string) {
    return this.recurring.setActive(actor(), 'bill', id, false);
  }
  @Put('recurring-bills/:id/issue-itself')
  @RequirePermission('accounting:bill:approve')
  allowBill(@Param('id', uuid) id: string) {
    return this.recurring.allowIssuing(actor(), 'bill', id, true);
  }
  @Delete('recurring-bills/:id/issue-itself')
  @RequirePermission('accounting:bill:approve')
  reviewBill(@Param('id', uuid) id: string) {
    return this.recurring.allowIssuing(actor(), 'bill', id, false);
  }

  /** Each route carries the permission of its own kind, so the other kind is refused there. */
  private of(kind: Recurring['kind'], b: Recurring): Recurring {
    if (b.kind !== kind) throw fail('WRONG_KIND', 422, `This is for ${kind}s only`);
    return b;
  }

  // ---- landed costs
  @Get('landed-costs')
  @RequirePermission('accounting:bill:read')
  landedCosts() {
    return this.landed.list(actor().tenantId);
  }
  @Post('landed-costs')
  @RequirePermission('accounting:bill:approve')
  addLandedCost(@body(landedCostSchema) b: z.infer<typeof landedCostSchema>) {
    return this.landed.create(actor(), b);
  }
  @Post('landed-costs/:id/reverse')
  @HttpCode(200)
  @RequirePermission('accounting:bill:approve')
  reverseLandedCost(@Param('id', uuid) id: string, @body(cancelSchema) b: Reason) {
    return this.landed.reverse(actor(), id, b.reason);
  }

  // ---- the till
  @Get('till')
  @RequirePermission('accounting:quick_sale:create')
  myTill() {
    return this.till.current(actor());
  }
  @Post('till')
  @RequirePermission('accounting:quick_sale:create')
  openTill(@body(openTillSchema) b: z.infer<typeof openTillSchema>) {
    return this.till.open(actor(), b);
  }
  @Get('till/sessions')
  @RequirePermission('accounting:payment:read')
  tills() {
    return this.till.list(actor().tenantId);
  }
  @Post('till/:id/close')
  @HttpCode(200)
  @RequirePermission('accounting:quick_sale:create')
  closeTill(
    @Param('id', uuid) id: string,
    @body(closeTillSchema) b: z.infer<typeof closeTillSchema>,
  ) {
    return this.till.close(actor(), id, b);
  }
  @Post('till/:id/decide')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  decideTill(@Param('id', uuid) id: string, @body(decisionSchema) b: Decision) {
    return this.till.decide(actor(), id, b);
  }
  @Post('till/:id/classify')
  @HttpCode(200)
  @RequirePermission('accounting:payment:approve')
  classifySurplus(
    @Param('id', uuid) id: string,
    @body(classifySurplusSchema) b: z.infer<typeof classifySurplusSchema>,
  ) {
    return this.till.classify(actor(), id, b);
  }
}
