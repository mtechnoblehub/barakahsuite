-- 0146_nhf_off_by_default.sql
-- Turn NHF statutory deduction off by default so businesses opt in explicitly when they want NHF deducted.

ALTER TABLE statutory_tables
  ALTER COLUMN nhf_enabled SET DEFAULT FALSE;

UPDATE statutory_tables
   SET nhf_enabled = FALSE
 WHERE nhf_enabled = TRUE
   AND (name LIKE 'Nigeria Statutory%' OR name LIKE 'Nigeria Tax Act%');
