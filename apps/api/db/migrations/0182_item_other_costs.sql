-- Optional additional item costs (transportation, cost of loading, offloading, packaging, etc.)
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS other_costs JSONB NOT NULL DEFAULT '[]'::jsonb;
