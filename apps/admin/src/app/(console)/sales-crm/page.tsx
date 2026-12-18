'use client';

import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  formatNaira,
  Modal,
  MoneyField,
  PageHead,
  parseNairaToKobo,
  RowActions,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
  type Tone,
  useToast,
} from '@barakah/ui';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { CompanySelect } from '@/components/company-select';
import { act, ApiError, get, qs } from '@/lib/api';

type LeadStage = 'new_lead' | 'contacted' | 'demo_scheduled' | 'negotiation' | 'converted' | 'lost';

type LeadSource = 'inbound' | 'outbound' | 'referral' | 'demo_request' | 'event' | 'blog' | 'other';
type ActivityType =
  | 'call'
  | 'email'
  | 'whatsapp'
  | 'meeting'
  | 'demo'
  | 'follow_up'
  | 'note'
  | 'stage_change'
  | 'reassigned';

const STAGE_META: Record<LeadStage, { label: string; tone: Tone }> = {
  new_lead: { label: 'New Lead', tone: 'neutral' },
  contacted: { label: 'Contacted', tone: 'info' },
  demo_scheduled: { label: 'Demo Scheduled', tone: 'info' },
  negotiation: { label: 'Negotiation', tone: 'warning' },
  converted: { label: 'Converted', tone: 'success' },
  lost: { label: 'Lost', tone: 'danger' },
};

const BUSINESS_CATEGORIES = [
  'Retail & Trade',
  'Food & Hospitality',
  'Healthcare',
  'Education',
  'Manufacturing',
  'Agriculture',
  'Professional Services',
  'Logistics & Transport',
  'Construction & Real Estate',
  'Foundation / NGO',
  'Other',
] as const;

const ACTIVITY_LABELS: Record<ActivityType, string> = {
  call: 'Phone call',
  email: 'Email',
  whatsapp: 'WhatsApp',
  meeting: 'Meeting',
  demo: 'Demo',
  follow_up: 'Follow-up',
  note: 'Note',
  stage_change: 'Stage change',
  reassigned: 'Reassigned',
};

const RELEVANT_WORKFLOWS = [
  'Accounting & Invoicing',
  'Inventory & Stock',
  'HR & Payroll',
  'CRM & Customer Records',
  'Projects & Tasks',
  'Halal Finance & Readiness',
  'Zakah & Waqf Foundation',
  'Full ERP Suite',
] as const;

const BUDGET_FITS = [
  'Free Bookkeeping',
  'Starter Plan',
  'Growth Plan',
  'Enterprise Plan',
  'Zakah & Waqf Plan',
  'Custom / Needs review',
] as const;

const TIMING_OPTIONS = [
  'Immediate (this week)',
  'This month',
  'Next quarter (1–3 months)',
  'Exploring / Later',
] as const;

interface LeadRow {
  id: string;
  businessName: string;
  contactName: string;
  contactEmail: string | null;
  contactPhone: string | null;
  contactConsent: boolean;
  businessCategory: string;
  location: string | null;
  painPoint: string | null;
  currentTool: string | null;
  relevantWorkflow: string | null;
  budgetFit: string | null;
  timing: string | null;
  nextAction: string | null;
  source: LeadSource;
  stage: LeadStage;
  estimatedValueKobo: string;
  assignedStaffId: string;
  assignedStaffName: string;
  nextFollowUpAt: string | null;
  isFollowUpOverdue: boolean;
  reminderNote: string | null;
  lostReason: string | null;
  convertedTenantId: string | null;
  convertedCompanyName: string | null;
  convertedAt: string | null;
  notes: string | null;
  lastContactedAt: string | null;
  activityCount: number;
  createdAt: string;
  updatedAt: string;
}

interface ActivityRow {
  id: string;
  staffId: string;
  staffName: string;
  staffRole: string;
  activityType: ActivityType;
  summary: string;
  nextFollowUpAt: string | null;
  createdAt: string;
}

interface StaffOption {
  id: string;
  name: string;
  email: string;
  department: string;
}

interface LeadsResponse {
  isSuperAdmin: boolean;
  staffList: StaffOption[];
  summary: {
    total: number;
    newLead: number;
    contacted: number;
    demoScheduled: number;
    negotiation: number;
    converted: number;
    lost: number;
    pendingFollowUps: number;
    overdueFollowUps: number;
    pipelineValueKobo: string;
  };
  leads: LeadRow[];
}

const fmtDateTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('en-NG', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Lagos',
      })
    : '—';

const toLocalDatetimeInput = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export default function SalesCrmPage() {
  const toast = useToast();
  const [data, setData] = useState<LeadsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Filters
  const [fStaff, setFStaff] = useState('');
  const [fStage, setFStage] = useState('');
  const [fCategory, setFCategory] = useState('');
  const [fFrom, setFFrom] = useState('');
  const [fTo, setFTo] = useState('');
  const [fSearch, setFSearch] = useState('');
  const [fPendingOnly, setFPendingOnly] = useState(false);

  // Create / Edit Lead Modal
  const [formOpen, setFormOpen] = useState(false);
  const [editLead, setEditLead] = useState<LeadRow | null>(null);
  const [lBusiness, setLBusiness] = useState('');
  const [lContact, setLContact] = useState('');
  const [lEmail, setLEmail] = useState('');
  const [lPhone, setLPhone] = useState('');
  const [lConsent, setLConsent] = useState(false);
  const [lCategory, setLCategory] = useState<string>(BUSINESS_CATEGORIES[0]);
  const [lLocation, setLLocation] = useState('');
  const [lPainPoint, setLPainPoint] = useState('');
  const [lCurrentTool, setLCurrentTool] = useState('');
  const [lWorkflow, setLWorkflow] = useState('');
  const [lBudgetFit, setLBudgetFit] = useState('');
  const [lTiming, setLTiming] = useState('');
  const [lNextAction, setLNextAction] = useState('');
  const [lSource, setLSource] = useState<LeadSource>('outbound');
  const [lStage, setLStage] = useState<LeadStage>('new_lead');
  const [lEstNaira, setLEstNaira] = useState('');
  const [lAssignee, setLAssignee] = useState('');
  const [lFollowUp, setLFollowUp] = useState('');
  const [lReminder, setLReminder] = useState('');
  const [lLostReason, setLLostReason] = useState('');
  const [lTenantId, setLTenantId] = useState('');
  const [lNotes, setLNotes] = useState('');

  // Detail & Interaction History Modal
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ lead: LeadRow; activities: ActivityRow[] } | null>(null);
  const [actType, setActType] = useState<
    'call' | 'email' | 'whatsapp' | 'meeting' | 'demo' | 'follow_up' | 'note'
  >('call');
  const [actSummary, setActSummary] = useState('');
  const [actNextFollowUp, setActNextFollowUp] = useState('');
  const [actReminder, setActReminder] = useState('');

  // Reassign Modal (Super Admin)
  const [reassignTarget, setReassignTarget] = useState<LeadRow | null>(null);
  const [reassignStaffId, setReassignStaffId] = useState('');
  const [reassignNote, setReassignNote] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await get<LeadsResponse>(
        `/admin/sales-crm/leads${qs({
          staffId: fStaff || undefined,
          stage: fStage || undefined,
          category: fCategory || undefined,
          from: fFrom || undefined,
          to: fTo || undefined,
          search: fSearch.trim() || undefined,
          pendingFollowUp: fPendingOnly ? 'true' : undefined,
        })}`,
      );
      setData(res);
      setError(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
  }, [fStaff, fStage, fCategory, fFrom, fTo, fSearch, fPendingOnly]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        const res = await get<{ lead: LeadRow; activities: ActivityRow[] }>(
          `/admin/sales-crm/leads/${id}`,
        );
        setDetail(res);
        setActNextFollowUp(toLocalDatetimeInput(res.lead.nextFollowUpAt));
        setActReminder(res.lead.reminderNote ?? '');
      } catch (e) {
        toast((e as ApiError).message, 'danger');
      }
    },
    [toast],
  );

  function openNewLead() {
    setEditLead(null);
    setLBusiness('');
    setLContact('');
    setLEmail('');
    setLPhone('');
    setLConsent(false);
    setLCategory(BUSINESS_CATEGORIES[0]);
    setLLocation('');
    setLPainPoint('');
    setLCurrentTool('');
    setLWorkflow('');
    setLBudgetFit('');
    setLTiming('');
    setLNextAction('');
    setLSource('outbound');
    setLStage('new_lead');
    setLEstNaira('');
    setLAssignee('');
    setLFollowUp('');
    setLReminder('');
    setLLostReason('');
    setLTenantId('');
    setLNotes('');
    setFormOpen(true);
  }

  function openEditLead(row: LeadRow) {
    setEditLead(row);
    setLBusiness(row.businessName);
    setLContact(row.contactName);
    setLEmail(row.contactEmail ?? '');
    setLPhone(row.contactPhone ?? '');
    setLConsent(Boolean(row.contactConsent));
    setLCategory(row.businessCategory);
    setLLocation(row.location ?? '');
    setLPainPoint(row.painPoint ?? '');
    setLCurrentTool(row.currentTool ?? '');
    setLWorkflow(row.relevantWorkflow ?? '');
    setLBudgetFit(row.budgetFit ?? '');
    setLTiming(row.timing ?? '');
    setLNextAction(row.nextAction ?? '');
    setLSource(row.source);
    setLStage(row.stage);
    setLEstNaira(
      BigInt(row.estimatedValueKobo || '0') > 0n
        ? String(Number(BigInt(row.estimatedValueKobo)) / 100)
        : '',
    );
    setLAssignee(row.assignedStaffId);
    setLFollowUp(toLocalDatetimeInput(row.nextFollowUpAt));
    setLReminder(row.reminderNote ?? '');
    setLLostReason(row.lostReason ?? '');
    setLTenantId(row.convertedTenantId ?? '');
    setLNotes(row.notes ?? '');
    setFormOpen(true);
  }

  async function onSaveLead(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const estKobo = lEstNaira.trim() ? (parseNairaToKobo(lEstNaira) ?? 0n).toString() : '0';
      const followIso = lFollowUp ? new Date(lFollowUp).toISOString() : undefined;
      if (editLead) {
        await act('PATCH', `/admin/sales-crm/leads/${editLead.id}`, {
          businessName: lBusiness.trim(),
          contactName: lContact.trim(),
          contactEmail: lEmail.trim() || null,
          contactPhone: lPhone.trim() || null,
          contactConsent: lConsent,
          businessCategory: lCategory,
          location: lLocation.trim() || null,
          painPoint: lPainPoint.trim() || null,
          currentTool: lCurrentTool.trim() || null,
          relevantWorkflow: lWorkflow.trim() || null,
          budgetFit: lBudgetFit.trim() || null,
          timing: lTiming.trim() || null,
          nextAction: lNextAction.trim() || null,
          source: lSource,
          stage: lStage,
          estimatedValueKobo: estKobo,
          nextFollowUpAt: lFollowUp ? new Date(lFollowUp).toISOString() : null,
          reminderNote: lReminder.trim() || null,
          lostReason: lStage === 'lost' ? lLostReason.trim() || null : null,
          convertedTenantId: lStage === 'converted' ? lTenantId || null : null,
          notes: lNotes.trim() || null,
        });
        toast(
          lStage === 'converted' && lTenantId
            ? 'Lead converted and linked to customer account & KPIs'
            : 'Lead updated',
          'success',
        );
      } else {
        await act('POST', '/admin/sales-crm/leads', {
          businessName: lBusiness.trim(),
          contactName: lContact.trim(),
          contactEmail: lEmail.trim() || undefined,
          contactPhone: lPhone.trim() || undefined,
          contactConsent: lConsent,
          businessCategory: lCategory,
          location: lLocation.trim() || undefined,
          painPoint: lPainPoint.trim() || undefined,
          currentTool: lCurrentTool.trim() || undefined,
          relevantWorkflow: lWorkflow.trim() || undefined,
          budgetFit: lBudgetFit.trim() || undefined,
          timing: lTiming.trim() || undefined,
          nextAction: lNextAction.trim() || undefined,
          source: lSource,
          stage: lStage,
          estimatedValueKobo: estKobo,
          assignedStaffId: data?.isSuperAdmin && lAssignee ? lAssignee : undefined,
          nextFollowUpAt: followIso,
          reminderNote: lReminder.trim() || undefined,
          notes: lNotes.trim() || undefined,
        });
        toast('Sales lead created', 'success');
      }
      setFormOpen(false);
      await load();
      if (detailId && editLead?.id === detailId) await loadDetail(detailId);
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onAddActivity(e: FormEvent) {
    e.preventDefault();
    if (!detailId || !actSummary.trim()) return;
    setBusy(true);
    try {
      await act('POST', `/admin/sales-crm/leads/${detailId}/activities`, {
        activityType: actType,
        summary: actSummary.trim(),
        nextFollowUpAt: actNextFollowUp ? new Date(actNextFollowUp).toISOString() : null,
        reminderNote: actReminder.trim() || null,
      });
      toast('Interaction & follow-up saved', 'success');
      setActSummary('');
      await Promise.all([load(), loadDetail(detailId)]);
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  async function onReassign(e: FormEvent) {
    e.preventDefault();
    if (!reassignTarget || !reassignStaffId) return;
    setBusy(true);
    try {
      await act('POST', `/admin/sales-crm/leads/${reassignTarget.id}/reassign`, {
        assignedStaffId: reassignStaffId,
        note: reassignNote.trim() || undefined,
      });
      toast('Lead reassigned', 'success');
      setReassignTarget(null);
      setReassignNote('');
      await load();
      if (detailId === reassignTarget.id) await loadDetail(detailId);
    } catch (err) {
      toast((err as ApiError).message, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHead
        title="Sales CRM"
        sub={
          data?.isSuperAdmin
            ? 'Full visibility into all sales leads, assigned representatives, communication history, and pending follow-ups.'
            : 'Manage your assigned leads, log customer conversations, schedule follow-ups, and track conversions.'
        }
        actions={<Button onClick={openNewLead}>+ New lead</Button>}
      />

      {error && <Alert tone="danger">{error}</Alert>}

      {data && (
        <div className="kpi-grid">
          <Card>
            <div className="small muted">Total Leads</div>
            <div className="kpi-value">{data.summary.total}</div>
            <div className="small muted">
              {data.summary.newLead} new · {data.summary.contacted} contacted
            </div>
          </Card>
          <Card>
            <div className="small muted">Active Pipeline</div>
            <div className="kpi-value">{formatNaira(data.summary.pipelineValueKobo)}</div>
            <div className="small muted">
              {data.summary.demoScheduled} demo · {data.summary.negotiation} negotiation
            </div>
          </Card>
          <Card>
            <div className="small muted">Converted / Lost</div>
            <div className="kpi-value">
              {data.summary.converted} won · {data.summary.lost} lost
            </div>
            <div className="small muted">Linked to customer accounts &amp; KPIs</div>
          </Card>
          <Card>
            <div className="small muted">Pending Follow-ups</div>
            <div className="kpi-value">{data.summary.pendingFollowUps}</div>
            <div className="small muted">
              {data.summary.overdueFollowUps > 0 ? (
                <strong style={{ color: 'var(--danger)' }}>
                  {data.summary.overdueFollowUps} overdue
                </strong>
              ) : (
                'All on schedule'
              )}
            </div>
          </Card>
        </div>
      )}

      <Card>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))',
            gap: 10,
          }}
        >
          <TextField
            label="Search"
            type="search"
            value={fSearch}
            onChange={(e) => setFSearch(e.target.value)}
            placeholder="Business, contact, email, phone"
          />
          {data?.isSuperAdmin && (
            <SelectField
              label="Sales Representative"
              value={fStaff}
              onChange={(e) => setFStaff(e.target.value)}
            >
              <option value="">All representatives</option>
              {data.staffList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </SelectField>
          )}
          <SelectField
            label="Lead Status"
            value={fStage}
            onChange={(e) => setFStage(e.target.value)}
          >
            <option value="">All stages</option>
            {Object.entries(STAGE_META).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Business Category"
            value={fCategory}
            onChange={(e) => setFCategory(e.target.value)}
          >
            <option value="">All categories</option>
            {BUSINESS_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </SelectField>
          <TextField
            label="From date"
            type="date"
            value={fFrom}
            onChange={(e) => setFFrom(e.target.value)}
          />
          <TextField
            label="To date"
            type="date"
            value={fTo}
            onChange={(e) => setFTo(e.target.value)}
          />
        </div>
        <div style={{ marginTop: 10 }}>
          <label className="check">
            <input
              type="checkbox"
              checked={fPendingOnly}
              onChange={(e) => setFPendingOnly(e.target.checked)}
            />
            <span>Show pending follow-ups only</span>
          </label>
        </div>
      </Card>

      <div style={{ marginTop: 16 }}>
        <Card title="Sales Pipeline">
          {!data ? (
            <Skeleton lines={6} />
          ) : data.leads.length === 0 ? (
            <EmptyState icon="handshake" title="No leads match your filters">
              Click <strong>+ New lead</strong> to add a business prospect to your sales pipeline.
            </EmptyState>
          ) : (
            <div className="table-wrap stack">
              <table className="table table-cards">
                <thead>
                  <tr>
                    <th>Business &amp; Category</th>
                    <th>Contact</th>
                    <th>Stage</th>
                    {data.isSuperAdmin && <th>Sales Rep</th>}
                    <th>Next Follow-up</th>
                    <th className="num-col">Est. Value</th>
                    <th className="num-col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.leads.map((l) => {
                    const meta = STAGE_META[l.stage];
                    return (
                      <tr key={l.id}>
                        <td data-label="Business">
                          <div>
                            <strong>{l.businessName}</strong>
                            <div className="small muted">
                              {l.businessCategory}
                              {l.location ? ` · ${l.location}` : ''}
                            </div>
                            {l.convertedTenantId && (
                              <div className="small">
                                Customer:{' '}
                                <Link className="link" href={`/companies/${l.convertedTenantId}`}>
                                  {l.convertedCompanyName || 'View company'}
                                </Link>
                              </div>
                            )}
                          </div>
                        </td>
                        <td data-label="Contact">
                          <div>
                            <div>
                              {l.contactName}{' '}
                              {l.contactConsent && <Badge tone="success">Consent</Badge>}
                            </div>
                            <div className="small muted">
                              {l.contactEmail && (
                                <a className="link" href={`mailto:${l.contactEmail}`}>
                                  {l.contactEmail}
                                </a>
                              )}
                              {l.contactEmail && l.contactPhone ? ' · ' : ''}
                              {l.contactPhone && (
                                <a
                                  className="link"
                                  href={`tel:${l.contactPhone.replace(/\s+/g, '')}`}
                                >
                                  {l.contactPhone}
                                </a>
                              )}
                            </div>
                            {l.relevantWorkflow && (
                              <div className="small muted">{l.relevantWorkflow}</div>
                            )}
                          </div>
                        </td>
                        <td data-label="Stage">
                          <div>
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            <div className="small muted" style={{ marginTop: 2 }}>
                              {l.activityCount} log{l.activityCount === 1 ? '' : 's'}
                            </div>
                          </div>
                        </td>
                        {data.isSuperAdmin && (
                          <td data-label="Sales Rep" className="small">
                            {l.assignedStaffName}
                          </td>
                        )}
                        <td data-label="Next Follow-up" className="small">
                          <div>
                            {l.nextAction && (
                              <div>
                                <strong>{l.nextAction}</strong>
                              </div>
                            )}
                            {l.nextFollowUpAt ? (
                              <>
                                <div>{fmtDateTime(l.nextFollowUpAt)}</div>
                                {l.isFollowUpOverdue && <Badge tone="danger">Overdue</Badge>}
                                {l.reminderNote && <div className="muted">{l.reminderNote}</div>}
                              </>
                            ) : !l.nextAction ? (
                              <span className="muted">—</span>
                            ) : null}
                          </div>
                        </td>
                        <td data-label="Est. Value" className="num num-col">
                          {BigInt(l.estimatedValueKobo) > 0n
                            ? formatNaira(l.estimatedValueKobo)
                            : '—'}
                        </td>
                        <td data-label="Actions" className="num-col">
                          <RowActions
                            title={l.businessName}
                            sub={l.contactName}
                            actions={[
                              {
                                label: 'History & follow-up',
                                onSelect: () => {
                                  setDetailId(l.id);
                                  setDetail(null);
                                  void loadDetail(l.id);
                                },
                              },
                              {
                                label: 'Edit / Update stage',
                                onSelect: () => openEditLead(l),
                              },
                              {
                                label: 'Reassign lead',
                                hidden: !data.isSuperAdmin,
                                onSelect: () => {
                                  setReassignTarget(l);
                                  setReassignStaffId(l.assignedStaffId);
                                  setReassignNote('');
                                },
                              },
                            ]}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* Create / Edit Lead Modal */}
      <Modal
        open={formOpen}
        title={editLead ? `Update Lead · ${editLead.businessName}` : 'New Sales Lead'}
        onClose={() => setFormOpen(false)}
      >
        <form onSubmit={onSaveLead} className="stack-form">
          <div className="form-row">
            <TextField
              label="Business name"
              value={lBusiness}
              onChange={(e) => setLBusiness(e.target.value)}
              required
            />
            <SelectField
              label="Business category"
              value={lCategory}
              onChange={(e) => setLCategory(e.target.value)}
            >
              {BUSINESS_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="form-row">
            <TextField
              label="Decision-maker name"
              value={lContact}
              onChange={(e) => setLContact(e.target.value)}
              required
            />
            <TextField
              label="Location (optional)"
              value={lLocation}
              onChange={(e) => setLLocation(e.target.value)}
              placeholder="e.g. Kano, Lagos, Abuja"
            />
          </div>
          <div className="form-row">
            <TextField
              label="Decision-maker email"
              type="email"
              value={lEmail}
              onChange={(e) => setLEmail(e.target.value)}
            />
            <TextField
              label="Decision-maker phone"
              type="tel"
              value={lPhone}
              onChange={(e) => setLPhone(e.target.value)}
            />
          </div>
          <label className="check">
            <input
              type="checkbox"
              checked={lConsent}
              onChange={(e) => setLConsent(e.target.checked)}
            />
            <span>Decision-maker gave consent to be contacted by Barakah Suite</span>
          </label>
          <div className="form-row">
            <TextField
              label="Pain point"
              value={lPainPoint}
              onChange={(e) => setLPainPoint(e.target.value)}
              placeholder="e.g. Weak financial records, manual payroll, poor stock visibility"
            />
            <TextField
              label="Current tool"
              value={lCurrentTool}
              onChange={(e) => setLCurrentTool(e.target.value)}
              placeholder="e.g. Notebooks, Excel, QuickBooks, None"
            />
          </div>
          <div className="form-row">
            <SelectField
              label="Relevant workflow"
              value={lWorkflow}
              onChange={(e) => setLWorkflow(e.target.value)}
            >
              <option value="">Select workflow…</option>
              {RELEVANT_WORKFLOWS.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Budget or plan fit"
              value={lBudgetFit}
              onChange={(e) => setLBudgetFit(e.target.value)}
            >
              <option value="">Select fit…</option>
              {BUDGET_FITS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="form-row">
            <SelectField
              label="Timing"
              value={lTiming}
              onChange={(e) => setLTiming(e.target.value)}
            >
              <option value="">Select timing…</option>
              {TIMING_OPTIONS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Next action"
              value={lNextAction}
              onChange={(e) => setLNextAction(e.target.value)}
              placeholder="e.g. Schedule demo, Send pricing, Onboarding handoff"
            />
          </div>
          <div className="form-row">
            <SelectField
              label="Lead stage"
              value={lStage}
              onChange={(e) => setLStage(e.target.value as LeadStage)}
            >
              {Object.entries(STAGE_META).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Lead source"
              value={lSource}
              onChange={(e) => setLSource(e.target.value as LeadSource)}
            >
              <option value="outbound">Outbound</option>
              <option value="inbound">Inbound</option>
              <option value="referral">Referral</option>
              <option value="demo_request">Demo request</option>
              <option value="blog">Blog article</option>
              <option value="event">Event</option>
              <option value="other">Other</option>
            </SelectField>
          </div>
          <div className="form-row">
            <MoneyField
              label="Estimated deal value (₦)"
              value={lEstNaira}
              onChange={(e) => setLEstNaira(e.target.value)}
            />
            {data?.isSuperAdmin && !editLead && (
              <SelectField
                label="Assign to sales rep"
                value={lAssignee}
                onChange={(e) => setLAssignee(e.target.value)}
              >
                <option value="">Assign to myself</option>
                {data.staffList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </SelectField>
            )}
          </div>
          {lStage === 'converted' && (
            <CompanySelect
              label="Link to Barakah Suite Customer (attributes revenue to KPIs)"
              value={lTenantId}
              onChange={setLTenantId}
            />
          )}
          {lStage === 'lost' && (
            <TextField
              label="Reason lost"
              value={lLostReason}
              onChange={(e) => setLLostReason(e.target.value)}
              placeholder="e.g. Budget, timing, competitor"
            />
          )}
          <div className="form-row">
            <TextField
              label="Next follow-up date & time"
              type="datetime-local"
              value={lFollowUp}
              onChange={(e) => setLFollowUp(e.target.value)}
            />
            <TextField
              label="Reminder note"
              value={lReminder}
              onChange={(e) => setLReminder(e.target.value)}
              placeholder="e.g. Send pricing deck after demo"
            />
          </div>
          <TextAreaField
            label="Notes"
            rows={2}
            value={lNotes}
            onChange={(e) => setLNotes(e.target.value)}
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              {editLead ? 'Save changes' : 'Create lead'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Lead Interaction History & Direct Follow-up Modal */}
      <Modal
        open={Boolean(detailId)}
        title={detail ? `${detail.lead.businessName} · Interaction History` : 'Lead History'}
        onClose={() => {
          setDetailId(null);
          setDetail(null);
        }}
      >
        {!detail ? (
          <Skeleton lines={5} />
        ) : (
          <div className="stack-md">
            <div className="flex-between">
              <div>
                <strong>{detail.lead.contactName}</strong> ·{' '}
                <span className="muted">{detail.lead.businessCategory}</span>{' '}
                <Badge tone={detail.lead.contactConsent ? 'success' : 'warning'}>
                  {detail.lead.contactConsent ? 'Contact consent' : 'No consent recorded'}
                </Badge>
                <div className="small muted">Assigned to {detail.lead.assignedStaffName}</div>
              </div>
              <div className="actions">
                {detail.lead.contactEmail && (
                  <a
                    className="btn btn-secondary btn-sm"
                    href={`mailto:${detail.lead.contactEmail}`}
                  >
                    Email
                  </a>
                )}
                {detail.lead.contactPhone && (
                  <a
                    className="btn btn-secondary btn-sm"
                    href={`tel:${detail.lead.contactPhone.replace(/\s+/g, '')}`}
                  >
                    Call
                  </a>
                )}
              </div>
            </div>

            {(detail.lead.painPoint ||
              detail.lead.currentTool ||
              detail.lead.relevantWorkflow ||
              detail.lead.budgetFit ||
              detail.lead.timing ||
              detail.lead.nextAction) && (
              <dl
                className="kv small"
                style={{
                  padding: 12,
                  borderRadius: 8,
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  margin: 0,
                }}
              >
                {detail.lead.painPoint && (
                  <>
                    <dt>Pain point</dt>
                    <dd>{detail.lead.painPoint}</dd>
                  </>
                )}
                {detail.lead.currentTool && (
                  <>
                    <dt>Current tool</dt>
                    <dd>{detail.lead.currentTool}</dd>
                  </>
                )}
                {detail.lead.relevantWorkflow && (
                  <>
                    <dt>Relevant workflow</dt>
                    <dd>{detail.lead.relevantWorkflow}</dd>
                  </>
                )}
                {detail.lead.budgetFit && (
                  <>
                    <dt>Budget / fit</dt>
                    <dd>{detail.lead.budgetFit}</dd>
                  </>
                )}
                {detail.lead.timing && (
                  <>
                    <dt>Timing</dt>
                    <dd>{detail.lead.timing}</dd>
                  </>
                )}
                {detail.lead.nextAction && (
                  <>
                    <dt>Next action</dt>
                    <dd>
                      <strong>{detail.lead.nextAction}</strong>
                    </dd>
                  </>
                )}
              </dl>
            )}

            <form onSubmit={onAddActivity} className="stack-form">
              <div className="form-row">
                <SelectField
                  label="Interaction type"
                  value={actType}
                  onChange={(e) =>
                    setActType(
                      e.target.value as
                        | 'call'
                        | 'email'
                        | 'whatsapp'
                        | 'meeting'
                        | 'demo'
                        | 'follow_up'
                        | 'note',
                    )
                  }
                >
                  <option value="call">Phone call</option>
                  <option value="whatsapp">WhatsApp</option>
                  <option value="email">Email</option>
                  <option value="demo">Demo</option>
                  <option value="meeting">Meeting</option>
                  <option value="follow_up">Follow-up</option>
                  <option value="note">Internal note</option>
                </SelectField>
                <TextField
                  label="Next follow-up / reminder"
                  type="datetime-local"
                  value={actNextFollowUp}
                  onChange={(e) => setActNextFollowUp(e.target.value)}
                />
              </div>
              <TextField
                label="Reminder note (optional)"
                value={actReminder}
                onChange={(e) => setActReminder(e.target.value)}
                placeholder="What to follow up on next"
              />
              <TextAreaField
                label="Conversation summary / notes"
                rows={2}
                value={actSummary}
                onChange={(e) => setActSummary(e.target.value)}
                placeholder="Record call outcome, customer feedback, or next steps"
                required
              />
              <div className="actions" style={{ justifyContent: 'flex-end' }}>
                <Button type="submit" loading={busy}>
                  Log interaction
                </Button>
              </div>
            </form>

            <div>
              <h4 style={{ margin: '0 0 8px' }}>Communication History</h4>
              {detail.activities.length === 0 ? (
                <p className="small muted">No interactions logged yet.</p>
              ) : (
                <ul className="list">
                  {detail.activities.map((a) => (
                    <li key={a.id} style={{ display: 'grid', gap: 4 }}>
                      <div className="flex-between">
                        <span>
                          <Badge tone={a.activityType === 'reassigned' ? 'warning' : 'neutral'}>
                            {ACTIVITY_LABELS[a.activityType]}
                          </Badge>{' '}
                          <strong className="small">{a.staffName}</strong>
                        </span>
                        <span className="small muted">{fmtDateTime(a.createdAt)}</span>
                      </div>
                      <p className="small" style={{ margin: 0 }}>
                        {a.summary}
                      </p>
                      {a.nextFollowUpAt && (
                        <div className="small muted">
                          Follow-up set: {fmtDateTime(a.nextFollowUpAt)}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Reassign Lead Modal (Super Admin Only) */}
      <Modal
        open={Boolean(reassignTarget)}
        title={`Reassign Lead · ${reassignTarget?.businessName ?? ''}`}
        onClose={() => setReassignTarget(null)}
      >
        <form onSubmit={onReassign} className="stack-form">
          <SelectField
            label="New sales representative"
            value={reassignStaffId}
            onChange={(e) => setReassignStaffId(e.target.value)}
            required
          >
            {(data?.staffList ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.email})
              </option>
            ))}
          </SelectField>
          <TextField
            label="Handover note (optional)"
            value={reassignNote}
            onChange={(e) => setReassignNote(e.target.value)}
            placeholder="Reason or context for reassignment"
          />
          <div className="actions" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setReassignTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy}>
              Confirm reassignment
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
