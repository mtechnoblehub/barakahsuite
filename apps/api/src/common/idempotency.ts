import { DomainError } from './domain-error.js';

/**
 * Two requests with the same Idempotency-Key racing each other: the second insert hits the unique
 * "…_idem…" index, so it runs again and finds the first one's record.
 */
export async function retryOnKeyRace<T>(
  key: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (
      key &&
      (e as { code?: string }).code === '23505' &&
      /idem/.test((e as { constraint?: string }).constraint ?? '')
    )
      return run();
    throw e;
  }
}

/** Checks an Idempotency-Key header: 8-100 letters, digits, - or _. */
export function idemKey(k?: string) {
  if (k !== undefined && !/^[A-Za-z0-9_-]{8,100}$/.test(k))
    throw new DomainError(
      'INVALID_IDEMPOTENCY_KEY',
      400,
      'Idempotency-Key must be 8-100 letters, digits, - or _',
    );
  return k;
}
