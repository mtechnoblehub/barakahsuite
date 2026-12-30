'use client';
import { Alert, Button, Modal, SelectField, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { savedMessage, type MaybeRequested } from '@/components/posting-requests';
import { SignedInput } from '@/components/signed-input';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

export interface GroupLink {
  companyId: string;
  investmentAccountId: string;
  uplift: string;
}
export const NO_LINK: GroupLink = { companyId: '', investmentAccountId: '', uplift: '' };

/** What the server needs to bring a purchase into the group statements; nothing when no company was chosen. */
export const linkBody = (l: GroupLink) =>
  l.companyId
    ? {
        companyId: l.companyId,
        investmentAccountId: l.investmentAccountId,
        fairValueUpliftKobo: String(Math.round((Number(l.uplift) || 0) * 100)),
      }
    : {};

/** The company in the group that was bought, and where its cost sits in this company's books. */
export function GroupLinkFields({
  value,
  onChange,
}: {
  value: GroupLink;
  onChange: (v: GroupLink) => void;
}) {
  const group = useApi<{ companies: Array<{ id: string; name: string; linkId: string | null }> }>(
    '/accounting/group',
  );
  const accounts = useApi<{
    companies: Array<{
      companyId: string;
      accounts: Array<{ id: string; code: string; name: string; type: string }>;
    }>;
  }>('/accounting/group/accounts');
  if (group.isError || accounts.isError)
    return <Alert tone="danger">Could not load the companies in your group.</Alert>;
  if (!group.data || !accounts.data) return null;
  const bought = group.data.companies.filter((c) => c.linkId);
  const self = group.data.companies.find((c) => !c.linkId);
  const assets = (
    accounts.data.companies.find((c) => c.companyId === self?.id)?.accounts ?? []
  ).filter((x) => x.type === 'asset');
  if (bought.length === 0)
    return (
      <Alert tone="info">
        To bring this into the group statements, first add the company to your group under Company
        groups.
      </Alert>
    );
  return (
    <>
      <SelectField
        label="Company in your group"
        value={value.companyId}
        onChange={(e) => onChange({ ...value, companyId: e.target.value })}
        hint="Goodwill reaches the group statements only when the company is chosen"
      >
        <option value="">Not in the group</option>
        {bought.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </SelectField>
      {value.companyId && (
        <>
          <SelectField
            label="Account the cost was recorded in"
            value={value.investmentAccountId}
            onChange={(e) => onChange({ ...value, investmentAccountId: e.target.value })}
            required
          >
            <option value="">Choose an account</option>
            {assets.map((x) => (
              <option key={x.id} value={x.id}>
                {x.code} {x.name}
              </option>
            ))}
          </SelectField>
          <label className="field">
            <span>Fair value above the company&apos;s own books (NGN)</span>
            <SignedInput
              ariaLabel="Fair value above the company's own books in NGN"
              value={value.uplift}
              onChange={(uplift) => onChange({ ...value, uplift })}
              placeholder="0.00"
            />
          </label>
        </>
      )}
    </>
  );
}

export const linkReady = (l: GroupLink) => !l.companyId || Boolean(l.investmentAccountId);

/** Brings a purchase recorded earlier into the group statements. */
export function LinkAcquisitionModal({
  acquisition,
  onClose,
}: {
  acquisition: { id: string; number: string; subsidiary_name: string };
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const s = useSubmit();
  const [link, setLink] = useState(NO_LINK);
  return (
    <Modal
      open
      onClose={onClose}
      title={`Add ${acquisition.subsidiary_name} to the group statements`}
    >
      <div className="stack">
        <Alert tone="warning">
          If you already took this purchase out by hand under Company groups, reverse that first.
          Otherwise it is counted twice.
        </Alert>
        <GroupLinkFields value={link} onChange={setLink} />
        <div className="actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={s.pending}
            disabled={!link.companyId || !linkReady(link)}
            onClick={() =>
              void s.run(async () => {
                const r = await api<MaybeRequested>(
                  `/accounting/v2-extras/acquisitions/${acquisition.id}/link`,
                  { method: 'POST', body: linkBody(link) },
                );
                await qc.invalidateQueries();
                toast(savedMessage(r, 'Added to the group statements'), 'success');
                onClose();
              })
            }
          >
            Add to the group statements
          </Button>
        </div>
      </div>
    </Modal>
  );
}
