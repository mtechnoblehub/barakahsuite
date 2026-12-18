'use client';
import { useTranslations } from 'next-intl';
import { words } from './format';

/**
 * Names for the codes the partner hub stores (onboarding stage, category, tier, statuses), in the page's language.
 * A code the messages do not name yet is written out in plain English words, never shown raw.
 */
export function useLabel(group: 'stage' | 'category' | 'tier' | 'status' | 'ticket' | 'lifecycle') {
  const t = useTranslations('labels');
  return (code: string | null | undefined): string => {
    if (!code) return '—';
    const key = `${group}.${code}`;
    return t.has(key as never) ? t(key as 'stage.applied') : words(code);
  };
}
export const useStageLabel = () => useLabel('stage');
