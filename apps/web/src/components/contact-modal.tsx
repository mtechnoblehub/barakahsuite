'use client';
import { ContactLocations } from './contact-locations';
import { Alert, Button, Modal, TextField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useRef, useState } from 'react';
import { api, ApiError, newIdempotencyKey } from '@/lib/api';
import { ComboField } from '@/components/combo-input';
import { useSendOrKeep } from '@/lib/offline';
import { useApi } from '@/lib/queries';
import type { Contact } from '@/lib/types';
import { useSubmit } from '@/lib/use-submit';

const blank = {
  name: '',
  contactPerson: '',
  email: '',
  phone: '',
  address: '',
  taxId: '',
  category: '',
  terms: '',
};

const PRESETS = {
  customer: [
    'Retail Customer',
    'Wholesale Customer',
    'Corporate Customer',
    'Government',
    'Individual',
  ],
  supplier: ['Local Supplier', 'Manufacturer', 'Distributor', 'Service Provider', 'Importer'],
};

export function ContactModal({
  kind,
  contact,
  open,
  onClose,
  onCreated,
}: {
  kind: 'customer' | 'supplier';
  contact?: Contact;
  open: boolean;
  onClose: () => void;
  onCreated?: (contact: Contact) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={contact ? `Edit ${contact.name}` : `New ${kind}`}
      wide
    >
      {open && (
        <ContactForm kind={kind} contact={contact} onClose={onClose} onCreated={onCreated} />
      )}
      {}
      {open && contact && kind === 'supplier' && (
        <ContactLocations contactId={contact.id} name={contact.name} bare />
      )}
    </Modal>
  );
}

function ContactForm({
  kind,
  contact,
  onClose,
  onCreated,
}: {
  kind: 'customer' | 'supplier';
  contact?: Contact;
  onClose: () => void;
  onCreated?: (contact: Contact) => void;
}) {
  const noun = kind;
  const Noun = kind === 'customer' ? 'Customer' : 'Supplier';
  const toast = useToast();
  const qc = useQueryClient();
  const sendOrKeep = useSendOrKeep();
  const key = useRef(newIdempotencyKey());
  const [f, setF] = useState(
    contact
      ? {
          name: contact.name,
          contactPerson: contact.contactPerson ?? '',
          email: contact.email ?? '',
          phone: contact.phone ?? '',
          address: contact.address ?? '',
          taxId: contact.taxId ?? '',
          category: contact.category ?? '',
          terms: String(contact.paymentTermsDays),
        }
      : blank,
  );
  const used = useApi<{ categories: string[] }>('/accounting/contact-categories', { kind });
  const suggestions = [...new Set([...(used.data?.categories ?? []), ...PRESETS[kind]])];
  const [matches, setMatches] = useState<string[]>([]);
  const s = useSubmit();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF((x) => ({ ...x, [k]: e.target.value }));
  const termsOk = f.terms === '' || (/^\d{1,3}$/.test(f.terms) && Number(f.terms) <= 365);

  const save = (force: boolean) => (e?: FormEvent) => {
    e?.preventDefault();
    if (!termsOk) return;
    void s.run(async () => {
      const body = {
        name: f.name.trim(),
        ...(f.contactPerson.trim() ? { contactPerson: f.contactPerson.trim() } : {}),
        ...(f.email.trim() ? { email: f.email.trim() } : {}),
        ...(f.phone.trim() ? { phone: f.phone.trim() } : {}),
        ...(f.address.trim() ? { address: f.address.trim() } : {}),
        ...(f.taxId.trim() ? { taxId: f.taxId.trim() } : {}),
        // an emptied category on an existing contact clears it
        ...(f.category.trim()
          ? { category: f.category.trim() }
          : contact?.category
            ? { category: null }
            : {}),
        ...(f.terms !== '' ? { paymentTermsDays: Number(f.terms) } : {}),
      };
      try {
        if (contact) await api(`/accounting/contacts/${contact.id}`, { method: 'PATCH', body });
        else {
          const out = await sendOrKeep<Contact>({
            kind: 'contact',
            path: '/accounting/contacts',
            key: key.current,
            label: `New ${noun}: ${String((body as { name?: string }).name ?? '')}`,
            body: {
              ...body,
              ...(kind === 'supplier' ? { isCustomer: false, isSupplier: true } : {}),
              ...(force ? { force: true } : {}),
            },
          });
          if (!out.sent) {
            key.current = newIdempotencyKey();
            onClose();
            toast(
              `Saved on this device. The ${noun} is added when you are back online, and can be used once it is.`,
            );
            return;
          }
          onCreated?.(out.result);
        }
      } catch (err) {
        // A similar contact already exists: show who, and let the person choose (design: duplicate warning, ACC-024).
        if (err instanceof ApiError && err.code === 'DUPLICATE_CONTACT')
          return setMatches(err.errors.map((x) => x.message.replace(/\s*\([0-9a-f-]{36}\)$/, '')));
        throw err;
      }
      await qc.invalidateQueries();
      onClose();
      toast(contact ? `${Noun} saved` : `${Noun} added`);
    });
  };

  return (
    <>
      {matches.length > 0 && (
        <Alert tone="warning">
          A similar {noun} already exists: <strong>{matches.join(', ')}</strong>. Check before
          adding another.
          <div style={{ marginBlockStart: 8 }}>
            <Button variant="secondary" small onClick={save(true)}>
              Add anyway
            </Button>
          </div>
        </Alert>
      )}
      <form onSubmit={save(false)} noValidate>
        <div className="form-grid">
          <TextField
            label="Name"
            value={f.name}
            onChange={set('name')}
            required
            autoComplete="off"
          />
          <TextField
            label="Contact person"
            value={f.contactPerson}
            onChange={set('contactPerson')}
          />
          <TextField label="Email" type="email" value={f.email} onChange={set('email')} />
          <TextField
            label="Phone"
            type="tel"
            value={f.phone}
            onChange={set('phone')}
            hint="Any format: +234 803… and 0803… are the same number."
          />
          <TextField label="Address" value={f.address} onChange={set('address')} />
          <TextField label="Tax ID" value={f.taxId} onChange={set('taxId')} />
          <ComboField
            label={`${Noun} category`}
            value={f.category}
            onChange={(v) => setF((x) => ({ ...x, category: v }))}
            options={suggestions.map((c) => ({ value: c }))}
            maxLength={60}
            hint="Pick one or type your own."
          />
          <TextField
            label="Payment terms (days)"
            inputMode="numeric"
            value={f.terms}
            onChange={set('terms')}
            hint="How long after an invoice date it falls due."
            error={termsOk ? undefined : 'A whole number from 0 to 365.'}
          />
        </div>
        {contact && (
          <p className="muted small">
            An e-mail, phone or address can be changed here but not cleared. Deactivate the {noun}{' '}
            instead if you no longer deal with them.
          </p>
        )}
        <div className="modal-actions">
          <Button allowReadOnly type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={s.pending} disabled={f.name.trim().length < 2}>
            {contact ? 'Save changes' : `Add ${noun}`}
          </Button>
        </div>
      </form>
    </>
  );
}
