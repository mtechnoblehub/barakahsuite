'use client';
import { Alert, Badge, Button, Card, Money, PageHead, Skeleton, useToast } from '@barakah/ui';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { act, get } from '@/lib/api';
import { when } from '@/lib/companies';

interface CoopMember {
  id: string;
  tenantId: string;
  companyName: string;
  memberNo: string | null;
  status: 'pending' | 'active' | 'suspended';
  notes: string | null;
  joinedAt: string;
  savingsKobo: string;
  ajoKobo: string;
}

export default function AdminCooperativePage() {
  const toast = useToast();
  const [members, setMembers] = useState<CoopMember[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void get<{ members: CoopMember[] }>('/admin/cooperative/members')
      .then((r) => {
        setMembers(r.members);
        setError(null);
      })
      .catch((e) =>
        setError(e instanceof Error ? e.message : 'Could not load cooperative members'),
      );
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const setStatus = async (tenantId: string, status: 'active' | 'suspended') => {
    setBusyId(tenantId);
    setError(null);
    try {
      await act('PATCH', `/admin/cooperative/members/${tenantId}`, { status });
      toast(`Membership marked ${status}`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update membership');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <PageHead
        title="Barakah Suite Cooperative"
        sub="Manage organizations joining the Barakah Suite Cooperative, approve memberships, and monitor Savings and Ajo collections."
      />
      {error && <Alert tone="danger">{error}</Alert>}
      {members === null ? (
        <Skeleton lines={5} />
      ) : members.length === 0 ? (
        <Card>
          <p className="muted" style={{ margin: 0 }}>
            No organizations have joined the Barakah Suite Cooperative yet. Enable Cooperative on a
            company&apos;s page under Feature toggles so they can join.
          </p>
        </Card>
      ) : (
        <Card>
          <div className="table-wrap stack">
            <table className="table">
              <thead>
                <tr>
                  <th>Organization</th>
                  <th>Member #</th>
                  <th>Joined</th>
                  <th>Status</th>
                  <th className="num-col">Savings</th>
                  <th className="num-col">Ajo collection</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <Link className="link" href={`/companies/${m.tenantId}`}>
                        {m.companyName}
                      </Link>
                      {m.notes && <div className="muted small">{m.notes}</div>}
                    </td>
                    <td>{m.memberNo ?? '—'}</td>
                    <td>{when(m.joinedAt)}</td>
                    <td>
                      <Badge
                        tone={
                          m.status === 'active'
                            ? 'success'
                            : m.status === 'pending'
                              ? 'warning'
                              : 'danger'
                        }
                      >
                        {m.status}
                      </Badge>
                    </td>
                    <td className="num-col">
                      <Money kobo={m.savingsKobo} />
                    </td>
                    <td className="num-col">
                      <Money kobo={m.ajoKobo} />
                    </td>
                    <td>
                      {m.status !== 'active' ? (
                        <Button
                          small
                          variant="primary"
                          loading={busyId === m.tenantId}
                          onClick={() => void setStatus(m.tenantId, 'active')}
                        >
                          Approve
                        </Button>
                      ) : (
                        <Button
                          small
                          variant="secondary"
                          loading={busyId === m.tenantId}
                          onClick={() => void setStatus(m.tenantId, 'suspended')}
                        >
                          Suspend
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
