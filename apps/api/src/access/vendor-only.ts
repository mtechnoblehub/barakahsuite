/**
 * A standalone vendor (signed up through Join as a Vendor) has a company on the Free plan only to hold
 * its Vendor Network profile. It may use the vendor portal and what that portal needs, never the
 * business app: accounting, inventory, HR and the rest are refused even when typed in directly.
 */
const ALLOWED: RegExp[] = [
  /^\/me(\/|$)/, // own account, access, sessions, two-step, switching company
  /^\/org(\/|$)/, // company profile, logo, settings
  /^\/vendor(\/|$)/, // the vendor portal itself
  /^\/amanah\/(kyc|summary)(\/|$)/, // KYC & Verification
  /^\/attachments\/kyc(\/|$)/, // KYC documents
  /^\/support(\/|$)/, // help and support access
  /^\/notifications(\/|$)/,
  /^\/workflow\/inbox$/, // the sidebar's waiting-for-you count (empty for a vendor)
];

export const vendorMayUse = (path: string): boolean => {
  const p = path.split('?')[0]!.replace(/\/+$/, '') || '/';
  return ALLOWED.some((re) => re.test(p));
};
