-- 0146_amanah_score_override.sql
-- A super admin can set a business's Amanah Index until a chosen date. The set score stands in for the calculated
-- one and unlocks applying for funding (the score, streak and history rules are treated as met); the hard stops
-- still lock it: overdue repayments, a confirmed default, a fraud or compliance flag, or missing mandatory KYC.
ALTER TABLE afcr_compliance_state
  ADD COLUMN score_override         NUMERIC(5, 2) CHECK (score_override IS NULL OR (score_override >= 0 AND score_override <= 100)),
  ADD COLUMN score_override_until   DATE,
  ADD COLUMN score_override_reason  TEXT CHECK (score_override_reason IS NULL OR char_length(score_override_reason) <= 500),
  ADD COLUMN score_override_by      UUID REFERENCES platform_users(id),
  ADD COLUMN score_override_set_at  TIMESTAMPTZ,
  ADD CONSTRAINT afcr_score_override_complete
    CHECK (score_override IS NULL OR (score_override_until IS NOT NULL AND score_override_reason IS NOT NULL));
