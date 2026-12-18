import {
  Body,
  Controller,
  Delete,
  Get,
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
import { PlatformBlogService } from './platform-blog.service.js';
import { need } from './staff-permissions.js';

const uuid = new ParseUUIDPipe();

const safeUrl = z
  .string()
  .trim()
  .max(500)
  .refine(
    (u) => /^https?:\/\//i.test(u) || u.startsWith('/public/blog/media/'),
    'URL must start with http://, https://, or be an uploaded blog media path',
  );

const httpsOnlyUrl = z
  .string()
  .trim()
  .url('Enter a valid URL')
  .max(500)
  .refine((u) => /^https?:\/\//i.test(u), 'URL must start with http:// or https://');

const faqItemSchema = z
  .object({
    question: z.string().trim().min(4).max(260),
    answer: z.string().trim().min(4).max(1200),
  })
  .strict();

const createPostSchema = z
  .object({
    title: z.string().trim().min(4).max(180),
    slug: z.string().trim().min(2).max(120).optional(),
    subtitle: z.string().trim().max(260).optional(),
    excerpt: z.string().trim().min(10).max(500),
    contentMd: z.string().trim().min(20).max(80_000),
    category: z.string().trim().min(2).max(80),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    coverImageUrl: safeUrl.optional(),
    coverImageAlt: z.string().trim().max(200).optional(),
    authorName: z.string().trim().min(2).max(120).optional(),
    authorRole: z.string().trim().max(120).optional(),
    authorBio: z.string().trim().max(400).optional(),
    authorAvatarUrl: safeUrl.optional(),
    authorLinkedinUrl: httpsOnlyUrl.optional(),
    keyTakeaways: z.array(z.string().trim().min(3).max(240)).max(6).optional(),
    faqs: z.array(faqItemSchema).max(10).optional(),
    locale: z.enum(['en', 'ha']).optional(),
    translationSlug: z.string().trim().max(120).optional(),
    status: z.enum(['draft', 'scheduled', 'published', 'archived']).optional(),
    scheduledAt: z.string().trim().max(40).optional(),
    featured: z.boolean().optional(),
    seoTitle: z.string().trim().max(120).optional(),
    seoDescription: z.string().trim().max(320).optional(),
    seoKeywords: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
    canonicalUrl: httpsOnlyUrl.optional(),
  })
  .strict();

const updatePostSchema = z
  .object({
    title: z.string().trim().min(4).max(180).optional(),
    slug: z.string().trim().min(2).max(120).optional(),
    subtitle: z.string().trim().max(260).nullable().optional(),
    excerpt: z.string().trim().min(10).max(500).optional(),
    contentMd: z.string().trim().min(20).max(80_000).optional(),
    category: z.string().trim().min(2).max(80).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    coverImageUrl: safeUrl.nullable().optional(),
    coverImageAlt: z.string().trim().max(200).nullable().optional(),
    authorName: z.string().trim().min(2).max(120).optional(),
    authorRole: z.string().trim().max(120).nullable().optional(),
    authorBio: z.string().trim().max(400).nullable().optional(),
    authorAvatarUrl: safeUrl.nullable().optional(),
    authorLinkedinUrl: httpsOnlyUrl.nullable().optional(),
    keyTakeaways: z.array(z.string().trim().min(3).max(240)).max(6).optional(),
    faqs: z.array(faqItemSchema).max(10).optional(),
    locale: z.enum(['en', 'ha']).optional(),
    translationSlug: z.string().trim().max(120).nullable().optional(),
    status: z.enum(['draft', 'scheduled', 'published', 'archived']).optional(),
    scheduledAt: z.string().trim().max(40).nullable().optional(),
    featured: z.boolean().optional(),
    seoTitle: z.string().trim().max(120).nullable().optional(),
    seoDescription: z.string().trim().max(320).nullable().optional(),
    seoKeywords: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
    canonicalUrl: httpsOnlyUrl.nullable().optional(),
  })
  .strict();

const uploadMediaSchema = z
  .object({
    filename: z.string().trim().min(1).max(120),
    contentBase64: z.string().min(16).max(4_500_000),
    altText: z.string().trim().max(200).optional(),
  })
  .strict();

const moderateCommentSchema = z.object({ status: z.enum(['approved', 'hidden']) }).strict();

@Public()
@UseGuards(PlatformGuard)
@Controller('admin/blog')
export class AdminBlogController {
  constructor(@Inject(PlatformBlogService) private readonly svc: PlatformBlogService) {}

  @Get('posts')
  listPosts(
    @Req() req: StaffRequest,
    @Query('status') status?: string,
    @Query('category') category?: string,
    @Query('locale') locale?: string,
    @Query('search') search?: string,
  ) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminListPosts({ status, category, locale, search });
  }

  @Get('posts/:id')
  getPost(@Req() req: StaffRequest, @Param('id', uuid) id: string) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminGetPost(id);
  }

  @Post('posts')
  createPost(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(createPostSchema)) body: z.infer<typeof createPostSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminCreatePost(req.staff!, body, req.ip);
  }

  @Patch('posts/:id')
  updatePost(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(updatePostSchema)) body: z.infer<typeof updatePostSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminUpdatePost(req.staff!, id, body, req.ip);
  }

  @Delete('posts/:id')
  deletePost(@Req() req: StaffRequest, @Param('id', uuid) id: string) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminDeletePost(req.staff!, id, req.ip);
  }

  @Get('media')
  listMedia(@Req() req: StaffRequest) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminListMedia();
  }

  @Post('media')
  uploadMedia(
    @Req() req: StaffRequest,
    @Body(new ZodValidationPipe(uploadMediaSchema)) body: z.infer<typeof uploadMediaSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminUploadMedia(req.staff!, body, req.ip);
  }

  @Get('subscribers')
  listSubscribers(@Req() req: StaffRequest) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminListSubscribers();
  }

  @Delete('subscribers/:id')
  deleteSubscriber(@Req() req: StaffRequest, @Param('id', uuid) id: string) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminDeleteSubscriber(req.staff!, id, req.ip);
  }

  @Get('comments')
  listComments(@Req() req: StaffRequest, @Query('status') status?: string) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminListComments(status);
  }

  @Patch('comments/:id')
  moderateComment(
    @Req() req: StaffRequest,
    @Param('id', uuid) id: string,
    @Body(new ZodValidationPipe(moderateCommentSchema))
    body: z.infer<typeof moderateCommentSchema>,
  ) {
    need(req.staff!, 'broadcasts:send');
    return this.svc.adminModerateComment(req.staff!, id, body.status, req.ip);
  }
}
