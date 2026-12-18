-- The professional directory holds individual practitioners and firms, kept apart in the console.
ALTER TABLE professionals
  ADD COLUMN IF NOT EXISTS practice_type text NOT NULL DEFAULT 'individual'
    CHECK (practice_type IN ('individual', 'firm'));
