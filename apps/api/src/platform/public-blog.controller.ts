import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Public } from '../common/public.decorator.js';
import { ZodValidationPipe } from '../common/zod.pipe.js';
import { RateLimit } from '../security/rate-limit.decorator.js';
import { PlatformBlogService } from './admin/platform-blog.service.js';

const uuid = new ParseUUIDPipe();

const publicCommentSchema = z
  .object({
    authorName: z.string().trim().min(2).max(100),
    authorEmail: z.string().trim().email().max(160).optional(),
    body: z.string().trim().min(3).max(1500),
  })
  .strict();

const publicLeadSchema = z
  .object({
    businessName: z.string().trim().min(2).max(140),
    contactName: z.string().trim().min(2).max(120),
    contactEmail: z.string().trim().email().max(160).optional(),
    contactPhone: z.string().trim().min(7).max(32).optional(),
    businessCategory: z.string().trim().max(80).optional(),
    painPoint: z.string().trim().max(400).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.contactEmail || v.contactPhone), {
    message: 'Provide an email address or phone number so our team can reach you.',
  });

const subscribeSchema = z
  .object({
    email: z.string().trim().email().max(160),
    name: z.string().trim().max(120).optional(),
    locale: z.enum(['en', 'ha']).optional(),
    sourceSlug: z.string().trim().max(120).optional(),
  })
  .strict();

@Public()
@Controller('public/blog')
export class PublicBlogController {
  constructor(@Inject(PlatformBlogService) private readonly svc: PlatformBlogService) {}

  @Get('posts')
  @RateLimit({ name: 'blog-list', limit: 120, windowSeconds: 60, by: 'ip' })
  list(
    @Query('category') category?: string,
    @Query('categorySlug') categorySlug?: string,
    @Query('tag') tag?: string,
    @Query('tagSlug') tagSlug?: string,
    @Query('locale') locale?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listPublicPosts({
      category,
      categorySlug,
      tag,
      tagSlug,
      locale,
      search,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }

  @Get('sitemap')
  sitemap() {
    return this.svc.publicSitemap();
  }

  @Get('media/:id')
  async media(@Param('id', uuid) id: string, @Res() res: Response) {
    const file = await this.svc.getPublicMedia(id);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
    res.send(file.data);
  }

  @Post('subscribe')
  @HttpCode(200)
  @RateLimit({ name: 'blog-subscribe', limit: 15, windowSeconds: 3600, by: 'ip' })
  subscribe(@Body(new ZodValidationPipe(subscribeSchema)) body: z.infer<typeof subscribeSchema>) {
    return this.svc.subscribeNewsletter(body);
  }

  @Get('posts/:slug')
  @RateLimit({ name: 'blog-read', limit: 120, windowSeconds: 60, by: 'ip' })
  read(@Param('slug') slug: string) {
    return this.svc.getPublicPostBySlug(slug);
  }

  @Post('posts/:slug/like')
  @HttpCode(200)
  @RateLimit({ name: 'blog-like', limit: 30, windowSeconds: 3600, by: 'ip' })
  like(@Param('slug') slug: string) {
    return this.svc.likePublicPost(slug);
  }

  @Post('posts/:slug/cta-click')
  @HttpCode(200)
  @RateLimit({ name: 'blog-cta', limit: 60, windowSeconds: 3600, by: 'ip' })
  ctaClick(@Param('slug') slug: string) {
    return this.svc.trackCtaClick(slug);
  }

  @Post('posts/:slug/lead')
  @RateLimit({ name: 'blog-lead', limit: 10, windowSeconds: 3600, by: 'ip' })
  lead(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(publicLeadSchema)) body: z.infer<typeof publicLeadSchema>,
  ) {
    return this.svc.submitBlogLead(slug, body);
  }

  @Post('posts/:slug/comments')
  @RateLimit({ name: 'blog-comment', limit: 10, windowSeconds: 3600, by: 'ip' })
  comment(
    @Param('slug') slug: string,
    @Body(new ZodValidationPipe(publicCommentSchema)) body: z.infer<typeof publicCommentSchema>,
  ) {
    return this.svc.addPublicComment(slug, body);
  }
}
