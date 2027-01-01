-- A business on its old chart gets the accounts it lacks when something first needs them. The number may already be in
-- use there, so which account of the accounting framework it stands for is kept beside it. Cleared once the chart moves.
ALTER TABLE accounts ADD COLUMN framework_code TEXT;
CREATE UNIQUE INDEX accounts_framework_code_idx ON accounts (tenant_id, framework_code) WHERE framework_code IS NOT NULL;
