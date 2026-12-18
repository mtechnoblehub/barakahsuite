'use client';

import { Button, Modal, useToast } from '@barakah/ui';
import { useState, type FormEvent } from 'react';
import { post } from '@/lib/api';

const BUSINESS_TYPES = [
  ['wholesaler', 'Wholesaler'],
  ['manufacturer', 'Manufacturer'],
  ['distributor', 'Distributor'],
  ['retailer', 'Retailer'],
  ['service_provider', 'Service provider'],
] as const;

const VENDOR_CATEGORIES = [
  'Food & Beverages',
  'Agriculture & Agro-Allied',
  'Building Materials & Hardware',
  'Textiles & Fashion',
  'Office Supplies & Stationery',
  'Electronics & IT Equipment',
  'Logistics & Packaging',
  'Health & Medical Supplies',
  'Professional Services',
  'General Trading',
];

export function AddVendorModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => Promise<void> | void;
}) {
  const toast = useToast();
  const [saving, setSaving] = useState(false);

  const [tradingName, setTradingName] = useState('');
  const [businessType, setBusinessType] = useState('wholesaler');
  const [category, setCategory] = useState('General Trading');
  const [customCategory, setCustomCategory] = useState('');
  const [state, setState] = useState('');
  const [lga, setLga] = useState('');
  const [address, setAddress] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [whatsappPhone, setWhatsappPhone] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [website, setWebsite] = useState('');
  const [description, setDescription] = useState('');
  const [tier, setTier] = useState<'basic' | 'standard' | 'premium'>('standard');
  const [verificationStatus, setVerificationStatus] = useState<'approved' | 'pending'>('approved');
  const [featured, setFeatured] = useState(false);
  const [paymentReference, setPaymentReference] = useState('');
  const [onboardingNotes, setOnboardingNotes] = useState('');
  const [tenantId, setTenantId] = useState('');

  function resetForm() {
    setTradingName('');
    setBusinessType('wholesaler');
    setCategory('General Trading');
    setCustomCategory('');
    setState('');
    setLga('');
    setAddress('');
    setContactPhone('');
    setWhatsappPhone('');
    setContactEmail('');
    setWebsite('');
    setDescription('');
    setTier('standard');
    setVerificationStatus('approved');
    setFeatured(false);
    setPaymentReference('');
    setOnboardingNotes('');
    setTenantId('');
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const resolvedCategory = (category === '__custom__' ? customCategory : category).trim();
    if (tradingName.trim().length < 2) {
      toast('Enter the vendor trading name.', 'danger');
      return;
    }
    if (resolvedCategory.length < 2) {
      toast('Enter a business category.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const res = await post<{ vendorCode: string; tradingName: string }>('/admin/vendors', {
        tradingName: tradingName.trim(),
        businessType,
        category: resolvedCategory,
        description: description.trim() || undefined,
        contactPhone: contactPhone.trim() || undefined,
        whatsappPhone: whatsappPhone.trim() || undefined,
        contactEmail: contactEmail.trim() || undefined,
        website: website.trim() || undefined,
        state: state.trim() || undefined,
        lga: lga.trim() || undefined,
        address: address.trim() || undefined,
        tier,
        verificationStatus,
        featured,
        paymentReference: paymentReference.trim() || undefined,
        onboardingNotes: onboardingNotes.trim() || undefined,
        tenantId: tenantId.trim() || undefined,
      });
      toast(`Vendor "${res.tradingName}" onboarded (${res.vendorCode})`, 'success');
      resetForm();
      onClose();
      await onCreated();
    } catch (err) {
      toast((err as Error).message || 'Could not onboard vendor', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Onboard Vendor"
      sub="Register a standalone supplier on the Barakah Vendor Network (no ERP account required) or link an existing Barakah Suite business."
      wide
    >
      <form className="stack-md" onSubmit={(e) => void onSubmit(e)}>
        <div className="grid-2">
          <label className="field">
            <span>Vendor trading name *</span>
            <input
              className="input"
              required
              value={tradingName}
              onChange={(e) => setTradingName(e.target.value)}
              placeholder="e.g. Al-Noor Agro & Packaging Ltd"
            />
          </label>
          <label className="field">
            <span>Business type *</span>
            <select
              className="input"
              value={businessType}
              onChange={(e) => setBusinessType(e.target.value)}
            >
              {BUSINESS_TYPES.map(([val, label]) => (
                <option key={val} value={val}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid-2">
          <label className="field">
            <span>Category *</span>
            <select
              className="input"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {VENDOR_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
              <option value="__custom__">Other (specify)…</option>
            </select>
          </label>
          {category === '__custom__' ? (
            <label className="field">
              <span>Custom category *</span>
              <input
                className="input"
                required
                value={customCategory}
                onChange={(e) => setCustomCategory(e.target.value)}
                placeholder="e.g. Solar & Renewable Energy"
              />
            </label>
          ) : (
            <label className="field">
              <span>Tier</span>
              <select
                className="input"
                value={tier}
                onChange={(e) => setTier(e.target.value as 'basic' | 'standard' | 'premium')}
              >
                <option value="basic">Basic</option>
                <option value="standard">Standard</option>
                <option value="premium">Premium</option>
              </select>
            </label>
          )}
        </div>

        {category === '__custom__' && (
          <label className="field">
            <span>Tier</span>
            <select
              className="input"
              value={tier}
              onChange={(e) => setTier(e.target.value as 'basic' | 'standard' | 'premium')}
            >
              <option value="basic">Basic</option>
              <option value="standard">Standard</option>
              <option value="premium">Premium</option>
            </select>
          </label>
        )}

        <div className="grid-2">
          <label className="field">
            <span>Phone number</span>
            <input
              className="input"
              value={contactPhone}
              onChange={(e) => setContactPhone(e.target.value)}
              placeholder="+234 800 000 0000"
            />
          </label>
          <label className="field">
            <span>WhatsApp number</span>
            <input
              className="input"
              value={whatsappPhone}
              onChange={(e) => setWhatsappPhone(e.target.value)}
              placeholder="+234 800 000 0000"
            />
          </label>
        </div>

        <div className="grid-2">
          <label className="field">
            <span>Contact email</span>
            <input
              className="input"
              type="email"
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
              placeholder="sales@vendorbusiness.com"
            />
          </label>
          <label className="field">
            <span>Website (optional)</span>
            <input
              className="input"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="https://vendorbusiness.com"
            />
          </label>
        </div>

        <div className="grid-2">
          <label className="field">
            <span>State</span>
            <input
              className="input"
              value={state}
              onChange={(e) => setState(e.target.value)}
              placeholder="e.g. Kano, Lagos, Abuja"
            />
          </label>
          <label className="field">
            <span>LGA / City</span>
            <input
              className="input"
              value={lga}
              onChange={(e) => setLga(e.target.value)}
              placeholder="e.g. Nassarawa"
            />
          </label>
        </div>

        <label className="field">
          <span>Business address</span>
          <input
            className="input"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Street address or market location"
          />
        </label>

        <label className="field">
          <span>About the vendor / products offered</span>
          <textarea
            className="input"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Briefly describe what this vendor supplies so Barakah Suite businesses can find them."
          />
        </label>

        <div className="grid-2">
          <label className="field">
            <span>Listing status</span>
            <select
              className="input"
              value={verificationStatus}
              onChange={(e) => setVerificationStatus(e.target.value as 'approved' | 'pending')}
            >
              <option value="approved">Approved &amp; published immediately</option>
              <option value="pending">Pending review (hidden until approved)</option>
            </select>
          </label>
          <label className="field">
            <span>Bank payment / receipt reference (optional)</span>
            <input
              className="input"
              value={paymentReference}
              onChange={(e) => setPaymentReference(e.target.value)}
              placeholder="e.g. NIP/20261215/00123"
            />
          </label>
        </div>

        <div className="grid-2">
          <label className="field">
            <span>Link existing Company UUID (leave blank for standalone vendor)</span>
            <input
              className="input"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              placeholder="Optional — only if already a Barakah Suite business"
            />
          </label>
          <label className="field">
            <span>Internal onboarding notes</span>
            <input
              className="input"
              value={onboardingNotes}
              onChange={(e) => setOnboardingNotes(e.target.value)}
              placeholder="e.g. Paid annual vendor listing via company account"
            />
          </label>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input
            type="checkbox"
            checked={featured}
            onChange={(e) => setFeatured(e.target.checked)}
          />
          Feature this vendor in the Barakah Vendor Network directory
        </label>

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', paddingTop: 6 }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saving}>
            Onboard vendor
          </Button>
        </div>
      </form>
    </Modal>
  );
}
