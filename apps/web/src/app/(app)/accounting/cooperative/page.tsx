'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Skeleton } from '@barakah/ui';

/**
 * Cooperative administration is managed centrally by Barakah Suite Admins.
 * Individual companies participate as members via /settings/cooperative.
 */
export default function AccountingCooperativeRedirectPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/settings/cooperative');
  }, [router]);
  return <Skeleton lines={4} />;
}
