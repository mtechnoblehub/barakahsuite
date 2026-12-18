-- How an asset came to the business: bought, built (made or constructed in-house) or donated.
-- A donated asset keeps who gave it, so a foundation can show what it has received.
ALTER TABLE fixed_assets
  ADD COLUMN IF NOT EXISTS acquisition_type text NOT NULL DEFAULT 'purchased'
    CHECK (acquisition_type IN ('purchased', 'built', 'donated')),
  ADD COLUMN IF NOT EXISTS donor_name text CHECK (donor_name IS NULL OR char_length(donor_name) <= 200);
CREATE INDEX IF NOT EXISTS fixed_assets_acquisition_idx ON fixed_assets (tenant_id, acquisition_type);

-- The same for a charity's Waqf assets: endowed by a donor, bought with Waqf money, or built.
ALTER TABLE waqf_assets
  ADD COLUMN IF NOT EXISTS acquisition_type text NOT NULL DEFAULT 'donated'
    CHECK (acquisition_type IN ('purchased', 'built', 'donated')),
  ADD COLUMN IF NOT EXISTS donor_name text CHECK (donor_name IS NULL OR char_length(donor_name) <= 200);
