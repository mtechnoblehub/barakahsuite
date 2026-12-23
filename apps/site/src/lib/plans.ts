import { API_URL } from './config';

export interface PublicPlan {
  key: string;
  name: string;
  tier: string;
  description: string | null;
  userLimit: number | null;
  modules: string[];
  features: {
    multi_currency?: boolean;
    api_access?: boolean;
    priority_support?: boolean;
    custom_pricing?: boolean;
  };
  monthlyPrice: string;
  yearlyPrice: string;
  yearlySavings: string;
}

const CORE = new Set(['dashboard', 'reports', 'org', 'billing']);

/**
 * the 'pricing' translator (useTranslations('pricing')), loosened: module keys come from the API at run time,
 * so they cannot be checked at compile time; t.has guards them instead
 */
export interface PricingT {
  (key: string, values?: Record<string, string | number>): string;
  has(key: string): boolean;
}

/** How many modules a plan card names before "and N more", which opens the rest. */
export const MODULES_SHOWN = 5;

/** What a plan card lists: its seats, every module it includes by name, then its extras. */
export function planPoints(
  p: Pick<PublicPlan, 'userLimit' | 'modules' | 'features'>,
  t: PricingT,
): { users: string; modules: string[]; extras: string[] } {
  const modules = p.modules
    .filter((m) => !CORE.has(m))
    .map((m) => (t.has(`modules.${m}`) ? t(`modules.${m}`) : m));
  const extras: string[] = [];
  if (p.features.multi_currency) extras.push(t('points.multiCurrency'));
  if (p.features.api_access) extras.push(t('points.api'));
  if (p.features.priority_support) extras.push(t('points.prioritySupport'));
  if (p.features.custom_pricing) extras.push(t('points.customPricing'));
  return {
    users:
      p.userLimit === null
        ? t('points.unlimitedUsers')
        : t('points.upToUsers', { count: p.userLimit }),
    modules,
    extras,
  };
}

export async function loadPlans(): Promise<PublicPlan[] | null> {
  try {
    const res = await fetch(`${process.env.API_URL ?? API_URL}/billing/plans`, {
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { plans: PublicPlan[] };
    return Array.isArray(body.plans) ? body.plans : null;
  } catch {
    return null;
  }
}
