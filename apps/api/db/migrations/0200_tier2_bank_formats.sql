-- Tier 2: Allow OFX/QFX and MT940 (SWIFT) bank statement import sources
ALTER TABLE bank_statement_imports
  DROP CONSTRAINT IF EXISTS bank_statement_imports_source_check;

ALTER TABLE bank_statement_imports
  ADD CONSTRAINT bank_statement_imports_source_check
  CHECK (source IN ('csv', 'rows', 'ofx', 'mt940'));
