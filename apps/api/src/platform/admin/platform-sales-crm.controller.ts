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
import { z } from 'zod';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { PlatformSalesCrmService, type SalesLeadStage } from './platform-sales-crm.service.js';
import { need } from './staff-permissions.js';

const uuid = new ParseUUIDPipe();

const stageEnum = z.enum([
  'new_lead',
  'contacted',
  'demo_scheduled',
  'negotiation',
  'converted',
  'lost',
]);

const sourceEnum = z.enum([
  'inbound',
  'outbound',
  'referral',
  'demo_request',
  'event',
  'blog',
  'other',
]);

const activityTypeEnum = z.enum([
  'call',
  'email',
  'whatsapp',
  'meeting',
  'demo',
  'follow_up',
  'note',
]);

const createLeadSchema = z
  .object({
    businessName: z.string().trim().min(2).max(160),
    contactName: z.string().trim().min(2).max(140),
    contactEmail: z.string().trim().email().max(160).optional(),
    contactPhone: z.string().trim().max(40).optional(),
    contactConsent: z.boolean().optional(),
    businessCategory: z.string().trim().min(2).max(80),
    location: z.string().trim().max(120).optional(),
    painPoint: z.string().trim().max(400).optional(),
    currentTool: z.string().trim().max(160).optional(),
    relevantWorkflow: z.string().trim().max(160).optional(),
    budgetFit: z.string().trim().max(160).optional(),
    timing: z.string().trim().max(120).optional(),
    nextAction: z.string().trim().max(240).optional(),
    source: sourceEnum.optional(),
    stage: stageEnum.optional(),
    estimatedValueKobo: z.string().regex(/^\d+$/).optional(),
    assignedStaffId: z.string().uuid().optional(),
    nextFollowUpAt: z.string().datetime({ offset: true }).optional(),
    reminderNote: z.string().trim().max(300).optional(),
    notes: z.string().trim().max(1500).optional(),
  })
  .strict();

const updateLeadSchema = z
  .object({
    businessName: z.string().trim().min(2).max(160).optional(),
    contactName: z.string().trim().min(2).max(140).optional(),
    contactEmail: z.string().trim().email().max(160).nullable().optional(),
    contactPhone: z.string().trim().max(40).nullable().optional(),
    contactConsent: z.boolean().optional(),
    businessCategory: z.string().trim().min(2).max(80).optional(),
    location: z.string().trim().max(120).nullable().optional(),
    painPoint: z.string().trim().max(400).nullable().optional(),
    currentTool: z.string().trim().max(160).nullable().optional(),
    relevantWorkflow: z.string().trim().max(160).nullable().optional(),
    budgetFit: z.string().trim().max(160).nullable().optional(),
    timing: z.string().trim().max(120).nullable().optional(),
    nextAction: z.string().trim().max(240).nullable().optional(),
    source: sourceEnum.optional(),
    stage: stageEnum.optional(),
    estimatedValueKobo: z.string().regex(/^\d+$/).optional(),
    nextFollowUpAt: z.string().datetime({ offset: true }).nullable().optional(),
    reminderNote: z.string().trim().max(300).nullable().optional(),
    lostReason: z.string().trim().max(300).nullable().optional(),
    convertedTenantId: z.string().uuid().nullable().optional(),
    notes: z.string().trim().max(1500).nullable().optional(),
  })
  .strict();

const addActivitySchema = z
  .object({
    activityType: activityTypeEnum,
    summary: z.string().trim().min(2).max(1500),
    nextFollowUpAt: z.string().datetime({ offset: true }).nullable().optional(),
    reminderNote: z.string().trim().max(300).nullable().optional(),
  })
  .strict();

const reassignSchema = z
  .object({
    assignedStaffId: z.string().uuid(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

@Public()
@UseGuards(PlatformGuard)
@Controller('admin/sales-crm')
export class PlatformSalesCrmController {
  constructor(
    @Inject(PlatformSalesCrmService)
    private readonly svc: PlatformSalesCrmService,
  ) {}

  @Get('leads')
  listLeads(
    @Req() req: StaffRequest,
    @Query('staffId') staffId?: string,
    @Query('stage') stage?: SalesLeadStage,
    @Query('category') category?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('pendingFollowUp') pendingFollowUp?: string,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.listLeads(req.staff!, {
      staffId,
      stage,
      category,
      from,
      to,
      search,
      pendingFollowUp: pendingFollowUp === 'true',
    });
  }

  @Get('leads/:id')
  getLead(@Req() req: StaffRequest, @Param('id', uuid) id: string) {
    need(req.staff!, 'companies:read');
    return this.svc.getLead(req.staff!, id);
  }

  @Post('leads')
  createLead(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(createLeadSchema)) body: z.infer<typeof createLeadSchema>,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.createLead(req.staff!, body, req.ip);
  }

  @Patch('leads/:id')
  updateLead(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updateLeadSchema)) body: z.infer<typeof updateLeadSchema>,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.updateLead(req.staff!, id, body, req.ip);
  }

  @Post('leads/:id/activities')
  addActivity(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(addActivitySchema)) body: z.infer<typeof addActivitySchema>,
  ) {
    need(req.staff!, 'companies:read');
    return this.svc.addActivity(req.staff!, id, body, req.ip);
  }

  @Post('leads/:id/reassign')
  @HttpCode(200)
  reassignLead(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(reassignSchema)) body: z.infer<typeof reassignSchema>,
  ) {
    need(req.staff!, 'settings:manage');
    return this.svc.reassignLead(req.staff!, id, body.assignedStaffId, body.note, req.ip);
  }
}
