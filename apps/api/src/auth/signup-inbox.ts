/**
 * The Gmail inbox an address delivers to, or null for any other provider. Gmail ignores dots and anything after a
 * "+", so a.b+1@gmail.com and ab@googlemail.com are the same person. Other providers do not promise this.
 */
export function gmailInbox(email: string): string | null {
  const [local = '', domain = ''] = email.trim().toLowerCase().split('@');
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return null;
  return `${local.split('+')[0]!.replaceAll('.', '')}@gmail.com`;
}
