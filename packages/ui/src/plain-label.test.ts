import { describe, expect, it } from 'vitest';
import { plainLabel } from './plain-label';

describe('plainLabel', () => {
  it('turns stored codes into words', () => {
    expect(plainLabel('in_progress')).toBe('In progress');
    expect(plainLabel('sent_to_payroll')).toBe('Sent to payroll');
    expect(plainLabel('kyc_pending')).toBe('KYC pending');
  });
  it('keeps typed text and copes with nothing', () => {
    expect(plainLabel('Annual leave')).toBe('Annual leave');
    expect(plainLabel(null)).toBe('');
  });
});
