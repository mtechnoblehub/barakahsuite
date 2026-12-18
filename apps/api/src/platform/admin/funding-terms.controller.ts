import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { DomainError } from '../../common/domain-error.js';
import { Public } from '../../common/public.decorator.js';
import { ZodValidationPipe } from '../../common/zod.pipe.js';
import { FundingTermsService, TERMS_SCOPES, type TermsScope } from './funding-terms.service.js';
import { PlatformGuard, type StaffRequest } from './platform.guard.js';
import { staffCan } from './staff-permissions.js';

const draftBody = z
  .object({
    title: z.string().trim().min(3).max(160),
    lead: z.string().trim().max(400).nullable().optional(),
    body: z.string().trim().min(20, 'Write the terms before saving.').max(60000),
  })
  .strict();

const publishBody = z
  .object({
    changeNote: z.string().trim().min(4, 'Say what changed in this version.').max(500),
  })
  .strict();

const versionParam = z.string().regex(/^[0-9A-Za-z._-]{3,60}$/);

@Public()
@UseGuards(PlatformGuard)
@Controller('admin/funding-terms')
export class FundingTermsController {
  constructor(@Inject(FundingTermsService) private readonly terms: FundingTermsService) {}

  @Get()
  overview(@Req() req: StaffRequest, @Query('scope') scope?: string) {
    if (
      !staffCan(req.staff!.role, 'funding:review', req.staff!.permissions) &&
      !staffCan(req.staff!.role, 'settings:manage', req.staff!.permissions)
    )
      throw forbidden();
    return this.terms.overview(readScope(scope));
  }

  @Get('versions/:version')
  version(@Req() req: StaffRequest, @Param('version') version: string) {
    if (
      !staffCan(req.staff!.role, 'funding:review', req.staff!.permissions) &&
      !staffCan(req.staff!.role, 'settings:manage', req.staff!.permissions)
    )
      throw forbidden();
    return this.terms.version(new ZodValidationPipe(versionParam).transform(version));
  }

  @Put('draft')
  saveDraft(
    @Req() req: StaffRequest,
    @Query('scope') scope: string | undefined,
    @Body(new ZodValidationPipe(draftBody)) body: z.infer<typeof draftBody>,
  ) {
    if (
      !staffCan(req.staff!.role, 'funding:approve', req.staff!.permissions) &&
      !staffCan(req.staff!.role, 'settings:manage', req.staff!.permissions)
    )
      throw forbidden();
    return this.terms.saveDraft(req.staff!, body, req.ip, readScope(scope));
  }

  @Delete('draft')
  discardDraft(@Req() req: StaffRequest, @Query('scope') scope?: string) {
    if (
      !staffCan(req.staff!.role, 'funding:approve', req.staff!.permissions) &&
      !staffCan(req.staff!.role, 'settings:manage', req.staff!.permissions)
    )
      throw forbidden();
    return this.terms.discardDraft(req.staff!, req.ip, readScope(scope));
  }

  @Post('publish')
  publish(
    @Req() req: StaffRequest,
    @Query('scope') scope: string | undefined,
    @Body(new ZodValidationPipe(publishBody)) body: z.infer<typeof publishBody>,
  ) {
    if (
      !staffCan(req.staff!.role, 'funding:approve', req.staff!.permissions) &&
      !staffCan(req.staff!.role, 'settings:manage', req.staff!.permissions)
    )
      throw forbidden();
    return this.terms.publish(req.staff!, body.changeNote, req.ip, readScope(scope));
  }
}

const forbidden = () => new DomainError('FORBIDDEN', 403, 'Your role cannot manage these terms.');

const readScope = (v?: string): TermsScope => {
  if (v === undefined || v === '') return 'funding';
  if ((TERMS_SCOPES as readonly string[]).includes(v)) return v as TermsScope;
  throw new DomainError(
    'VALIDATION_ERROR',
    422,
    'Unknown terms: use funding, takaful or investment.',
  );
};
