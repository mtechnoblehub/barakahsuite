import { describe, expect, it } from 'vitest';
import { EntitlementsService } from '../../access/entitlements.service.js';
import { DEMO_PLAN_KEY, isNeverExpiringTier } from '../../billing/plans.js';
import { Clock } from '../../common/clock.js';

describe('demo plan entitlements', () => {
  it('treats free and demo tiers as never-expiring', () => {
    expect(isNeverExpiringTier('free')).toBe(true);
    expect(isNeverExpiringTier('demo')).toBe(true);
    expect(isNeverExpiringTier('starter')).toBe(false);
    expect(isNeverExpiringTier('growth')).toBe(false);
    expect(isNeverExpiringTier('enterprise')).toBe(false);
    expect(isNeverExpiringTier('foundation')).toBe(false);
  });

  it('keeps demo-all-access active, writable, unpaused, and multi-branch with no period end', () => {
    const svc = new EntitlementsService(null as never, new Clock());
    const ent = svc.fromRow({
      status: 'active',
      trial_ends_at: null,
      current_period_end: null,
      grace_days: 7,
      cancel_at_period_end: false,
      plan_key: DEMO_PLAN_KEY,
      plan_tier: 'demo',
      modules: [
        'dashboard',
        'reports',
        'org',
        'billing',
        'accounting',
        'hr',
        'payroll',
        'inventory',
        'islamic',
        'crm',
        'assets',
        'projects',
        'documents',
        'funding',
        'budgeting',
        'qhse',
      ],
      features: {
        multi_currency: true,
        api_access: true,
        priority_support: true,
        multi_branch: true,
        demo_only: true,
      },
      user_limit: null,
    });

    expect(ent.planKey).toBe(DEMO_PLAN_KEY);
    expect(ent.state?.status).toBe('active');
    expect(ent.readOnly).toBe(false);
    expect(ent.paused).toBe(false);
    expect(ent.userLimit).toBeNull();
    expect(ent.features).toEqual({
      multi_currency: true,
      api_access: true,
      multi_branch: true,
    });
    expect(ent.modules.has('accounting')).toBe(true);
    expect(ent.modules.has('qhse')).toBe(true);
    expect(ent.modules.has('budgeting')).toBe(true);
  });
});
