'use client';
import { Button, SelectField, TextField } from '@barakah/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useRef, useState } from 'react';
import { AuthLayout } from '@/components/auth-layout';
import { Honeypot } from '@/components/honeypot';
import { PasswordRules } from '@/components/password-rules';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { passwordProblems } from '@/lib/messages';
import { useHydrated } from '@/lib/use-hydrated';
import { useSubmit } from '@/lib/use-submit';

const VENDOR_CATEGORIES = [
  'Agriculture & Agro-Allied',
  'Building Materials & Construction',
  'Electronics & IT Equipment',
  'Fashion, Textiles & Leather',
  'Food, Beverages & FMCG',
  'Furniture & Office Supplies',
  'General Supplies',
  'Healthcare & Pharmaceuticals',
  'Industrial & Manufacturing',
  'Logistics & Haulage',
  'Packaging & Printing',
  'Professional & Technical Services',
  'Solar & Renewable Energy',
];

const BUSINESS_TYPES = [
  { value: 'wholesaler', label: 'Wholesaler' },
  { value: 'manufacturer', label: 'Manufacturer' },
  { value: 'distributor', label: 'Distributor' },
  { value: 'retailer', label: 'Retailer' },
  { value: 'service_provider', label: 'Service Provider' },
] as const;

function VendorSignupForm() {
  const router = useRouter();
  const ref = useSearchParams().get('ref') ?? undefined;
  const [f, setF] = useState({
    businessName: '',
    vendorBusinessType: 'wholesaler',
    vendorCategory: 'General Supplies',
    vendorState: '',
    ownerName: '',
    email: '',
    phone: '',
    password: '',
  });
  const key = useRef(newIdempotencyKey());
  const [website, setWebsite] = useState('');
  const s = useSubmit();
  const hydrated = useHydrated();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void s.run(async () => {
      await api('/auth/register', {
        method: 'POST',
        anonymous: true,
        idempotencyKey: key.current,
        body: {
          businessName: f.businessName.trim(),
          ownerName: f.ownerName.trim(),
          email: f.email.trim(),
          phone: f.phone.trim(),
          password: f.password,
          accountType: 'vendor',
          vendorBusinessType: f.vendorBusinessType,
          vendorCategory: f.vendorCategory,
          ...(f.vendorState.trim() ? { vendorState: f.vendorState.trim() } : {}),
          ...(ref ? { referralCode: ref } : {}),
          ...(website ? { website } : {}),
        },
      });
      router.push(`/verify-email?sent=1&email=${encodeURIComponent(f.email.trim())}`);
    });
  };

  const err = s.error instanceof ApiError ? s.error : null;
  const problems = passwordProblems(s.error);
  const field = (p: string) => err?.field(p);

  return (
    <AuthLayout
      title="Join Barakah Vendor Network"
      sub="List your products and receive buyer enquiries from verified Barakah Suite businesses — no ERP subscription required."
      foot={
        <>
          Already have a vendor account? <Link href="/login">Sign in</Link> · Need full accounting
          &amp; ERP? <Link href="/signup">Create a business account</Link>
        </>
      }
    >
      <form method="post" onSubmit={submit} noValidate>
        <TextField
          label="Business / Trading name"
          name="businessName"
          autoComplete="organization"
          placeholder="e.g. Al-Ameen Wholesale Foods Ltd"
          value={f.businessName}
          onChange={set('businessName')}
          required
          error={field('businessName')}
        />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
          <SelectField
            label="Business type"
            value={f.vendorBusinessType}
            onChange={set('vendorBusinessType')}
          >
            {BUSINESS_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="State / Location"
            name="vendorState"
            placeholder="e.g. Kano, Lagos, Abuja"
            value={f.vendorState}
            onChange={set('vendorState')}
          />
        </div>
        <SelectField
          label="Primary supply category"
          value={f.vendorCategory}
          onChange={set('vendorCategory')}
        >
          {VENDOR_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Contact person name"
          name="ownerName"
          autoComplete="name"
          value={f.ownerName}
          onChange={set('ownerName')}
          required
          error={field('ownerName')}
        />
        <TextField
          label="Business e-mail"
          name="email"
          type="email"
          autoComplete="email"
          value={f.email}
          onChange={set('email')}
          required
          error={field('email')}
        />
        <TextField
          label="Phone / WhatsApp number"
          name="phone"
          type="tel"
          autoComplete="tel"
          placeholder="+234 800 000 0000"
          value={f.phone}
          onChange={set('phone')}
          required
          error={field('phone')}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          value={f.password}
          onChange={set('password')}
          required
          error={problems.length ? problems.join(' ') : field('password')}
        />
        <PasswordRules value={f.password} />
        {err && !problems.length && (
          <p className="field-error" role="alert">
            {err.message}
          </p>
        )}
        <Honeypot value={website} onChange={setWebsite} />
        <Button type="submit" loading={s.pending} disabled={!hydrated} style={{ width: '100%' }}>
          Create Vendor Account
        </Button>
      </form>
    </AuthLayout>
  );
}

export default function VendorSignupPage() {
  return (
    <Suspense>
      <VendorSignupForm />
    </Suspense>
  );
}
