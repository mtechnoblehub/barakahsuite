import { z } from 'zod';
import { LOCALES } from './locale.js';
import { isLgaOf, isNigeriaState, placeFields, refinePlace } from './locations.js';

const email = z.string().trim().toLowerCase().email().max(254);
const phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9][0-9 \-]{6,18}[0-9]$/, 'Enter a valid phone number');
const name = z.string().trim().min(2).max(120);

export const registerSchema = z
  .object({
    businessName: name,
    ownerName: name,
    email,
    phone,
    password: z.string().min(1).max(200),
    planKey: z.string().trim().max(60).optional(),
    referralCode: z.string().trim().max(40).optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    /** 'vendor' creates a standalone Barakah Vendor Network account without full ERP onboarding */
    accountType: z.enum(['business', 'vendor']).optional(),
    vendorCategory: z.string().trim().min(2).max(100).optional(),
    vendorBusinessType: z
      .enum(['manufacturer', 'wholesaler', 'distributor', 'retailer', 'service_provider'])
      .optional(),
    vendorState: z.string().trim().max(80).optional(),
    /** hidden on the form, so only a bot fills it in: such a sign-up is answered as usual but creates nothing */
    website: z.string().max(2000).optional(),
    /** the partner bank the business's virtual account is opened with (required when any bank is offered) */
    virtualAccountBank: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{2,40}$/, 'Choose a bank')
      .optional(),
    /** where the business is: required for a business, optional for a vendor-only account */
    ...placeFields,
  })
  .superRefine((v, ctx) => refinePlace(v, ctx, v.accountType !== 'vendor'));
export type RegisterInput = z.infer<typeof registerSchema>;

export const googleCompleteSchema = z
  .object({
    ticket: z.string().min(20).max(4000),
    businessName: name,
    ownerName: name,
    phone,
    planKey: z.string().trim().max(60).optional(),
    referralCode: z.string().trim().max(40).optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    virtualAccountBank: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{2,40}$/, 'Choose a bank')
      .optional(),
    ...placeFields,
  })
  .superRefine((v, ctx) => refinePlace(v, ctx, true));
export type GoogleCompleteInput = z.infer<typeof googleCompleteSchema>;

export const loginSchema = z.object({ email, password: z.string().min(1).max(200) });
export const tokenSchema = z.object({ token: z.string().min(20).max(200) });
export const emailOnlySchema = z.object({ email });
export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(1).max(200),
});
export const mfaVerifySchema = z
  .object({
    mfaToken: z.string().min(20).max(2000),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/)
      .optional(),
    recoveryCode: z.string().trim().min(8).max(40).optional(),
  })
  .refine((v) => Boolean(v.code) !== Boolean(v.recoveryCode), 'Send either code or recoveryCode');
export const mfaConfirmSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});
export const mfaDisableSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),

  password: z.string().max(200).optional(),
});
export const switchTenantSchema = z.object({ tenantId: z.string().uuid() });
export const profileSchema = z.object({
  name: name.optional(),
  phone: phone.optional(),
  locale: z.enum(LOCALES).optional(),
});

/** Changing a password while signed in: the current one is always asked for. */
export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password').max(200),
    newPassword: z.string().min(1).max(200),
  })
  .strict();

/** A partner updating their own details. The name can change only until identity checks are approved. */
export const partnerProfileSchema = z
  .object({
    name: name.optional(),
    phone: phone.optional(),
    organizationName: z.string().trim().max(160).nullable().optional(),
    /** State and LGA change together, as a pair from the list: the LGA decides the partner's community */
    locationState: z.string().trim().max(80).optional(),
    locationLga: z.string().trim().max(80).optional(),
    locationCity: z.string().trim().max(80).nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.locationState === undefined && v.locationLga === undefined) return;
    if (!v.locationState || !isNigeriaState(v.locationState))
      ctx.addIssue({ code: 'custom', path: ['locationState'], message: 'Choose a state' });
    else if (!v.locationLga || !isLgaOf(v.locationState, v.locationLga))
      ctx.addIssue({
        code: 'custom',
        path: ['locationLga'],
        message: 'Choose a local government area in that state',
      });
  });

export interface SessionTenant {
  id: string;
  name: string;
  role: string;
}
