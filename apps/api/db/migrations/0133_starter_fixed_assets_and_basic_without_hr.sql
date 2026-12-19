-- Plan changes: Starter Basic and Growth Basic no longer include HR; every Starter plan now includes fixed assets.
-- Businesses already on these plans see the change at once (modules are read from the plan). HR records are kept, so
-- moving up to a plan with HR brings them straight back.
UPDATE plans
   SET modules = array_remove(modules, 'hr')
 WHERE key IN ('starter-basic', 'growth-basic') AND 'hr' = ANY(modules);

UPDATE plans
   SET modules = array_append(modules, 'assets')
 WHERE key IN ('starter-basic', 'starter-standard', 'starter-premium') AND NOT ('assets' = ANY(modules));

UPDATE plans SET description = 'Accounting, payroll, inventory and fixed assets'
 WHERE key = 'starter-basic' AND description = 'Accounting, HR, payroll and inventory';
UPDATE plans SET description = 'CRM, fixed assets, projects and documents, without HR'
 WHERE key = 'growth-basic' AND description = 'Starter modules plus assets, projects and documents';
