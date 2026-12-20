import { redirect } from 'next/navigation';

/** The virtual account now lives in Banking, where its number and payments are. */
export default function VirtualBankAccountSettingsPage() {
  redirect('/banking/virtual-account');
}
