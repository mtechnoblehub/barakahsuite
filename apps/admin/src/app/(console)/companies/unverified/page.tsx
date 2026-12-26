'use client';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  PageHead,
  Skeleton,
  TextField,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ActionForm } from '@/components/company/action-form';
import { PAGE_SIZE, Pager } from '@/components/console';
import { act, ApiError, get, qs } from '@/lib/api';

interface Account {
  userId: string;
  companyId: string;
  company: string;
  name: string;
  email: string;
  phone: string | null;
  createdAt: string;
  keep: string | null;
}

/** Accounts whose e-mail was never confirmed. Some are real customers, so each one is chosen by hand. */
export default function UnverifiedAccountsPage() {
  const toast = useToast();
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [total, setTotal] = useState<number>();
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [ticked, setTicked] = useState<string[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [keeping, setKeeping] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (q: string, off: number) => {
    setError(null);
    setTicked([]);
    try {
      const r = await get<{ accounts: Account[]; total: number }>(
        `/admin/unverified-accounts${qs({ search: q, limit: PAGE_SIZE, offset: off })}`,
      );
      setAccounts(r.accounts);
      setTotal(r.total);
      setOffset(off);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load the accounts');
    }
  }, []);
  useEffect(() => {
    void load('', 0);
  }, [load]);

  const chosen = (accounts ?? []).filter((a) => ticked.includes(a.userId));

  const keep = async () => {
    setKeeping(true);
    try {
      await act('POST', '/admin/companies-bulk/tags', {
        ids: chosen.map((a) => a.companyId),
        tag: 'customer',
        mode: 'add',
      });
      toast('Tagged as customers. They can no longer be removed here.');
      await load(applied, offset);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'That did not work. Please try again.', 'danger');
    } finally {
      setKeeping(false);
    }
  };

  return (
    <>
      <PageHead
        title="Unverified accounts"
        sub="People who signed up but never confirmed their e-mail, oldest first."
        actions={
          <Link className="btn btn-secondary" href="/companies">
            Companies list
          </Link>
        }
      />
      <Alert tone="warning">
        Some of these are existing customers who have not confirmed yet. Check each one before
        removing it, and tag the ones you know as customers so they are kept.
      </Alert>
      <form
        className="toolbar filter-panel"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setApplied(search.trim());
          void load(search.trim(), 0);
        }}
      >
        <TextField
          label="Search business, name or e-mail"
          grow
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button type="submit">Search</Button>
      </form>
      {error && <Alert tone="danger">{error}</Alert>}
      {!accounts && !error && <Skeleton lines={8} />}
      {accounts?.length === 0 && <EmptyState icon="users" title="No unverified accounts" />}
      {accounts && accounts.length > 0 && (
        <Card>
          <div className="actions">
            <Button
              variant="secondary"
              disabled={!chosen.length}
              loading={keeping}
              onClick={() => void keep()}
            >
              Keep as customers
            </Button>
            <Button
              variant="danger"
              disabled={!chosen.length}
              onClick={() => {
                setCode('');
                setPreviewing(true);
              }}
            >
              Preview removal ({chosen.length})
            </Button>
          </div>
          <div
            className="table-wrap stack"
            tabIndex={0}
            role="region"
            aria-label="Unverified accounts"
          >
            <table className="table">
              <thead>
                <tr>
                  <th>
                    <span className="visually-hidden">Choose</span>
                  </th>
                  <th>Business</th>
                  <th>Owner</th>
                  <th>Signed up</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.userId}>
                    <td>
                      {!a.keep && (
                        <input
                          type="checkbox"
                          aria-label={`Choose ${a.company}`}
                          checked={ticked.includes(a.userId)}
                          onChange={(e) =>
                            setTicked((t) =>
                              e.target.checked ? [...t, a.userId] : t.filter((x) => x !== a.userId),
                            )
                          }
                        />
                      )}
                    </td>
                    <td>
                      <Link className="link" href={`/companies/${a.companyId}`}>
                        <strong>{a.company}</strong>
                      </Link>
                    </td>
                    <td>
                      <div>{a.name}</div>
                      <div className="small muted">{a.email}</div>
                      {a.phone && <div className="small muted">{a.phone}</div>}
                    </td>
                    <td>{new Date(a.createdAt).toLocaleDateString('en-NG')}</td>
                    <td>
                      <Badge tone={a.keep ? 'neutral' : 'warning'}>
                        {a.keep ? 'Kept' : 'Can be removed'}
                      </Badge>
                      {a.keep && <div className="small muted">{a.keep}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            total={total}
            offset={offset}
            onChange={(o) => void load(applied, o)}
            noun="accounts"
          />
        </Card>
      )}
      {previewing && (
        <ActionForm
          title={`Remove ${chosen.length} account${chosen.length === 1 ? '' : 's'}?`}
          sub="These accounts and their businesses will be removed."
          submit="Remove"
          danger
          consequence="Each business can be restored from its page for 30 days. After that it is closed for good and the person's details are erased. They are not e-mailed."
          done="Removed"
          doneFrom={(r) => {
            const { removed, kept } = r as { removed: number; kept: number };
            return `${removed} removed${kept ? `, ${kept} kept because something changed` : ''}`;
          }}
          run={(reason) =>
            act('POST', '/admin/unverified-accounts/remove', {
              userIds: chosen.map((a) => a.userId),
              code: code.trim(),
              reason,
            })
          }
          onClose={() => setPreviewing(false)}
          onDone={() => void load(applied, 0)}
        >
          <ul>
            {chosen.map((a) => (
              <li key={a.userId}>
                <strong>{a.company}</strong> <span className="muted">{a.email}</span>
              </li>
            ))}
          </ul>
          <TextField
            label="Code from your authenticator app"
            hint="Each code works once. If you have just signed in, wait for the next one."
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            required
            onChange={(e) => setCode(e.target.value)}
          />
        </ActionForm>
      )}
    </>
  );
}
