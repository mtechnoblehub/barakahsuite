-- 0134_demo_plan.sql
-- Adds a dedicated 'demo' plan tier and a hidden, non-expiring, zero-cost 'demo-all-access' plan
-- for live demonstration accounts. Because is_active = false, it never appears on the public pricing
-- page or signup flow and cannot be self-selected by regular customers.

ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_tier_check;
ALTER TABLE plans ADD CONSTRAINT plans_tier_check
  CHECK (tier IN ('free', 'starter', 'growth', 'enterprise', 'foundation', 'demo'));

DO $$
DECLARE
  v_plan_id UUID;
BEGIN
  SELECT id INTO v_plan_id FROM plans WHERE key = 'demo-all-access';

  IF v_plan_id IS NULL THEN
    v_plan_id := gen_random_uuid();
    INSERT INTO plans (
      id, key, name, tier, description, user_limit, modules, features, is_active, sort_order
    ) VALUES (
      v_plan_id,
      'demo-all-access',
      'Demo All-Access',
      'demo',
      'Internal demonstration plan with full platform access, zero cost, and no expiry. Not available for self-service signup.',
      NULL,
      ARRAY[
        'dashboard', 'reports', 'org', 'billing',
        'accounting', 'hr', 'payroll', 'inventory', 'islamic',
        'crm', 'assets', 'projects', 'documents', 'funding',
        'budgeting', 'qhse'
      ],
      '{"multi_currency": true, "api_access": true, "priority_support": true, "multi_branch": true, "demo_only": true}'::jsonb,
      false,
      999
    );

    INSERT INTO plan_versions (
      id, plan_id, version, monthly_price, yearly_price,
      partner_monthly_price, partner_yearly_price, is_current
    ) VALUES (
      gen_random_uuid(), v_plan_id, 1, 0, 0, 0, 0, true
    );
  END IF;
END $$;
