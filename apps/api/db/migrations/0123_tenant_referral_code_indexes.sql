-- Partner Hub pages match tenants to a partner by referral code, case-insensitively. Without these
-- expression indexes every dashboard, referral and network request scanned the whole tenants table.
CREATE INDEX IF NOT EXISTS tenants_referral_code_upper_idx
  ON tenants (UPPER(COALESCE(referral_code, '')));
CREATE INDEX IF NOT EXISTS tenants_referral_code_upper_raw_idx
  ON tenants (UPPER(referral_code));
