import type { Tx } from '../db/db.service.js';
import { DomainError } from './domain-error.js';

/**
 * Takaful and Investments ask a business to accept the terms and privacy notice staff publish in the
 * Admin Console. The version the business saw must be the one in force; it is returned to be stored on
 * the policy, application or referral, so the exact wording accepted can be shown again.
 */
export async function acceptedTermsVersion(
  tx: Tx,
  scope: 'takaful' | 'investment',
  shown: string | undefined,
): Promise<string> {
  const current = (
    await tx.query<{ version: string }>(
      `SELECT version FROM funding_terms_versions WHERE status = 'published' AND scope = $1`,
      [scope],
    )
  ).rows[0]?.version;
  if (!current) {
    throw new DomainError('TERMS_UNAVAILABLE', 503, 'The terms are not available right now.');
  }
  if (!shown) {
    throw new DomainError(
      'TERMS_NOT_ACCEPTED',
      422,
      'Accept the terms and privacy notice to continue.',
    );
  }
  if (shown !== current) {
    throw new DomainError(
      'TERMS_CHANGED',
      409,
      'The terms were updated while you were reading them. Read and accept the new version.',
    );
  }
  return current;
}
