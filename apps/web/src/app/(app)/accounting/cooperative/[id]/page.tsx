'use client';
import { COOP_POTS, type CoopPot } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  Money,
  PageHead,
  Skeleton,
  Stat,
  TextField,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import {
  AMOUNT,
  COOP,
  type CoopMember,
  type CoopPayment,
  FormButtons,
  koboOf,
  PaymentList,
  PaymentModal,
  POT_ICON,
  useCoopSend,
} from '@/components/coop';
import { ReasonModal } from '@/components/credit-refund';
import { nairaCell, ExportRows } from '@/components/list-export';
import { lagosToday, showDate } from '@/lib/invoice-form';
import { useApi } from '@/lib/queries';
import { useSession } from '@/lib/session';

interface Goal {
  id: string;
  name: string;
  target: string;
  setAside: string;
  byDate: string | null;
  isOpen: boolean;
}
interface Member extends CoopMember {
  payments: CoopPayment[];
  surplus: Array<{ id: string; number: string; date: string; amount: string }>;
  goals: Goal[];
}

function GoalModal({
  memberId,
  goal,
  onClose,
}: {
  memberId: string;
  goal: Goal | null;
  onClose: () => void;
}) {
  const { send, pending } = useCoopSend(onClose);
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [aside, setAside] = useState(goal ? formatNaira(goal.setAside, { symbol: false }) : '0');
  const [byDate, setByDate] = useState('');
  const [tried, setTried] = useState(false);
  const need = koboOf(target);
  const set = /^0*(\.0+)?$/.test(aside.trim()) ? 0n : koboOf(aside);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (set === null || (!goal && (name.trim().length < 2 || !need))) return;
    if (goal) send(`goals/${goal.id}`, { setAside: set.toString() }, 'Goal saved', 'PUT');
    else
      send(
        `members/${memberId}/goals`,
        {
          name: name.trim(),
          target: need!.toString(),
          setAside: set.toString(),
          byDate: byDate || null,
        },
        'Goal added',
      );
  };
  return (
    <Modal open onClose={onClose} title={goal ? goal.name : 'Add a savings goal'}>
      <form className="stack" onSubmit={submit} noValidate>
        {!goal && (
          <>
            <TextField
              label="Saving for"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              error={tried && name.trim().length < 2 ? 'Say what it is for.' : undefined}
              required
            />
            <TextField
              label="Amount needed (₦)"
              inputMode="decimal"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              error={tried && !need ? AMOUNT : undefined}
              required
            />
            <TextField
              label="Needed by"
              type="date"
              value={byDate}
              onChange={(e) => setByDate(e.target.value)}
            />
          </>
        )}
        <TextField
          label="Set aside from their savings (₦)"
          inputMode="decimal"
          value={aside}
          onChange={(e) => setAside(e.target.value)}
          hint="No money moves. It cannot be withdrawn while it is set aside."
          error={tried && set === null ? AMOUNT : undefined}
        />
        <FormButtons label="Save goal" pending={pending} onClose={onClose} />
      </form>
    </Modal>
  );
}

export default function CoopMemberPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { can } = useSession();
  const allowed = can('accounting:payment:read');
  const mayCreate = can('accounting:payment:create');
  const mayApprove = can('accounting:payment:approve');
  const q = useApi<Member>(`${COOP}/members/${id}`, undefined, { enabled: allowed });
  const [paying, setPaying] = useState(false);
  const [goal, setGoal] = useState<Goal | 'new' | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leftOn, setLeftOn] = useState(lagosToday());
  const [undo, setUndo] = useState<CoopPayment | null>(null);
  const [reason, setReason] = useState('');
  const act = useCoopSend(() => {
    setUndo(null);
    setLeaving(false);
  });
  if (!allowed) return <Alert tone="warning">You do not have permission to see payments.</Alert>;
  if (q.isPending) return <Skeleton lines={5} />;
  if (q.isError) return <Alert tone="danger">{q.error.message}</Alert>;
  const m = q.data;
  return (
    <>
      <PageHead
        title={m.name}
        sub={`Member ${m.number}, joined ${showDate(m.joinedOn)}${m.leftOn ? `, left ${showDate(m.leftOn)}` : ''}`}
        actions={
          <>
            <ExportRows
              fileName={`member-${m.number}`}
              rows={m.payments}
              columns={[
                { title: 'Date', value: (p) => p.date },
                { title: 'Number', value: (p) => p.number },
                { title: 'What', value: (p) => p.label },
                { title: 'Paid in', value: (p) => (p.out ? '' : nairaCell(p.amount)) },
                { title: 'Paid out', value: (p) => (p.out ? nairaCell(p.amount) : '') },
                { title: 'Status', value: (p) => p.status },
              ]}
            />
            {mayCreate && !m.leftOn && (
              <>
                <Button variant="ghost" onClick={() => setLeaving(true)}>
                  Member is leaving
                </Button>
                <Button onClick={() => setPaying(true)}>Record a payment</Button>
              </>
            )}
          </>
        }
      />
      <p>
        <Link className="link" href={COOP}>
          All members
        </Link>{' '}
        ·{' '}
        <Link className="link" href={`/accounting/customers/${m.contactId}`}>
          Invoices and contact details
        </Link>
      </p>
      <div className="stats">
        {(['shares', 'contributions', 'savings', 'welfare', 'surplus'] as CoopPot[])
          .filter((p) => p !== 'surplus' || m.balances.surplus !== '0')
          .map((p) => (
            <Stat
              key={p}
              icon={POT_ICON[p]}
              label={p === 'welfare' ? 'Welfare, paid in less received' : COOP_POTS[p]}
              value={
                <span data-testid={`pot-${p}`}>
                  <Money kobo={m.balances[p]} />
                </span>
              }
            />
          ))}
      </div>
      <Card title="Savings goals">
        {m.goals.length === 0 && <p className="muted">No goals yet.</p>}
        <ul className="list">
          {m.goals.map((g) => (
            <li key={g.id}>
              <span>
                {g.name} {!g.isOpen && <Badge tone="neutral">Closed</Badge>}
                <span className="muted small" style={{ display: 'block' }}>
                  {formatNaira(g.setAside)} set aside of {formatNaira(g.target)}
                  {g.byDate ? `, by ${showDate(g.byDate)}` : ''}
                </span>
              </span>
              {mayCreate && g.isOpen && (
                <span className="actions">
                  <Button
                    small
                    variant="secondary"
                    aria-label={`Change ${g.name}`}
                    onClick={() => setGoal(g)}
                  >
                    Change
                  </Button>
                  <Button
                    small
                    variant="ghost"
                    aria-label={`Close ${g.name}`}
                    loading={act.pending}
                    onClick={() =>
                      act.send(`goals/${g.id}`, { isOpen: false }, 'Goal closed', 'PUT')
                    }
                  >
                    Close
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
        {mayCreate && !m.leftOn && (
          <Button small variant="secondary" onClick={() => setGoal('new')}>
            Add a goal
          </Button>
        )}
      </Card>
      {m.surplus.length > 0 && (
        <Card title="Share of surplus">
          <ul className="list">
            {m.surplus.map((x) => (
              <li key={x.id}>
                <span>
                  {x.number} · {showDate(x.date)}
                </span>
                <Money kobo={x.amount} />
              </li>
            ))}
          </ul>
        </Card>
      )}
      {m.payments.length === 0 ? (
        <EmptyState title="No payments yet">What they pay in and take out shows here.</EmptyState>
      ) : (
        <PaymentList
          rows={m.payments}
          showMember={false}
          onReverse={
            mayApprove
              ? (p) => {
                  setReason('');
                  setUndo(p);
                }
              : undefined
          }
        />
      )}
      {paying && (
        <PaymentModal members={[m]} start={{ memberId: m.id }} onClose={() => setPaying(false)} />
      )}
      {goal && (
        <GoalModal
          memberId={m.id}
          goal={goal === 'new' ? null : goal}
          onClose={() => setGoal(null)}
        />
      )}
      <Modal open={leaving} onClose={() => setLeaving(false)} title={`${m.name} is leaving`}>
        <div className="stack">
          <p className="muted small">
            First give back their shares, contributions, savings and any surplus owed to them.
          </p>
          <TextField
            label="Left on"
            type="date"
            max={lagosToday()}
            value={leftOn}
            onChange={(e) => setLeftOn(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setLeaving(false)}>
              Cancel
            </Button>
            <Button
              loading={act.pending}
              onClick={() => act.send(`members/${m.id}/leave`, { leftOn }, `${m.name} has left`)}
            >
              Confirm
            </Button>
          </div>
        </div>
      </Modal>
      <ReasonModal
        open={undo !== null}
        title={undo ? `Reverse ${undo.number}` : ''}
        text="It is taken out of your books and the member’s record."
        minLength={3}
        reason={reason}
        onReason={setReason}
        onClose={() => setUndo(null)}
        pending={act.pending}
        onConfirm={() =>
          act.send(`payments/${undo!.id}/reverse`, { reason: reason.trim() }, 'Payment reversed')
        }
      />
    </>
  );
}
