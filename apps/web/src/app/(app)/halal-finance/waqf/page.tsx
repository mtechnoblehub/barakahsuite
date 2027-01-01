'use client';
import { WaqfRegister } from '@/components/islamic/waqf-register';
import { WaqfStatementPanel } from '@/components/islamic/tier3a-panels';

export default function WaqfPage() {
  return (
    <div className="stack">
      <WaqfRegister />
      <WaqfStatementPanel />
    </div>
  );
}
