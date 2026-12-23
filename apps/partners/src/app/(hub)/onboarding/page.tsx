'use client';

import { TRAINING_WATCH_PCT } from '@barakah/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  Icon,
  PageHead,
  SelectField,
  TextField,
  type Tone,
  useToast,
} from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { PartnerPlaceFields } from '@/components/place-fields';
import Link from 'next/link';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { TrainingVideos } from '@/components/training-videos';
import { act, type PartnerProfile } from '@/lib/api';
import { num, showDate, showDateTime } from '@/lib/format';
import { usePartnerSession } from '@/lib/session';

/** the handbook a partner accepts; its version is recorded with the acceptance (CURRENT_AGREEMENT_VERSION) */
const HANDBOOK_URL = '/docs/barakah-suite-partner-handbook-v2.0.pdf';

type StepKey = 'identity' | 'agreement' | 'training';
const STEP_ORDER: StepKey[] = ['identity', 'agreement', 'training'];

function parseHashStep(): StepKey | null {
  if (typeof window === 'undefined') return null;
  const h = window.location.hash.replace(/^#/, '');
  return h === 'identity' || h === 'agreement' || h === 'training' ? h : null;
}

type StateKey =
  | 'approved'
  | 'checking'
  | 'needsChange'
  | 'notApproved'
  | 'toDo'
  | 'signed'
  | 'done';
type StepState = { tone: Tone; label: StateKey; done: boolean };

/** where identity verification stands; its words are in the messages (onboarding.states) */
function identityState(p: PartnerProfile): StepState {
  switch (p.kycStatus) {
    case 'approved':
      return { tone: 'success', label: 'approved', done: true };
    case 'submitted':
      return { tone: 'info', label: 'checking', done: false };
    case 'correction_requested':
      return { tone: 'warning', label: 'needsChange', done: false };
    case 'rejected':
      return { tone: 'danger', label: 'notApproved', done: false };
    default:
      return { tone: 'neutral', label: 'toDo', done: false };
  }
}

const ID_TYPES = ['NIN', 'BVN', 'Passport', 'DriversLicense'] as const;

/** the last four digits only: enough to recognise the account, nothing more on screen */
const masked = (n: string | null) => (n ? `•••• ${n.slice(-4)}` : '—');

export default function PartnerOnboardingPage() {
  const t = useTranslations('onboarding');
  /** "handbook-2.0" as "Partner Handbook v2.0"; an older agreement keeps its own label */
  const versionLabel = (v: string) => {
    const m = /^handbook-(.+)$/.exec(v);
    return m ? t('handbookVersion', { version: m[1]! }) : t('agreementVersion', { version: v });
  };
  const { state, refreshProfile } = usePartnerSession();
  const toast = useToast();
  const partner = state.status === 'ready' ? state.partner : null;

  const [orgName, setOrgName] = useState(partner?.organizationName ?? '');
  const [phone, setPhone] = useState(partner?.phone ?? '');
  const [place, setPlace] = useState({
    state: partner?.locationState ?? '',
    lga: partner?.locationLga ?? '',
  });
  const [city, setCity] = useState(partner?.locationCity ?? '');
  const [idType, setIdType] = useState('NIN');
  const [idNumber, setIdNumber] = useState('');
  const [cacNumber, setCacNumber] = useState('');
  const [payoutType, setPayoutType] = useState<'bank' | 'virtual'>(
    partner?.payoutAccountType ?? 'bank',
  );
  const [bankName, setBankName] = useState(partner?.bankName ?? '');
  const [bankAccountNo, setBankAccountNo] = useState(partner?.bankAccountNo ?? '');
  const [bankAccountName, setBankAccountName] = useState(partner?.bankAccountName ?? '');
  const [sigName, setSigName] = useState(partner?.name ?? '');
  const [editingIdentity, setEditingIdentity] = useState(false);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState<'kyc' | 'agreement' | 'training' | null>(null);
  const [readHandbook, setReadHandbook] = useState(false);
  const [watchedAll, setWatchedAll] = useState(false);
  const [activeStep, setActiveStep] = useState<StepKey>('identity');
  const initializedStep = useRef(false);

  // Pick initial step once partner profile is ready (honouring URL hash like /onboarding#identity)
  useEffect(() => {
    if (!partner || initializedStep.current) return;
    initializedStep.current = true;
    const fromHash = parseHashStep();
    if (fromHash) {
      setActiveStep(fromHash);
      return;
    }
    const kycDoneOrSubmitted =
      partner.kycStatus === 'approved' || partner.kycStatus === 'submitted';
    if (!kycDoneOrSubmitted) {
      setActiveStep('identity');
    } else if (!partner.agreementSignedAt) {
      setActiveStep('agreement');
    } else if (!partner.trainingCompletedAt) {
      setActiveStep('training');
    } else {
      setActiveStep('identity');
    }
  }, [partner]);

  // Keep in sync with browser hash navigation
  useEffect(() => {
    const onHash = () => {
      const s = parseHashStep();
      if (s) setActiveStep(s);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  if (!partner) return null;

  const identity = identityState(partner);
  const signed = Boolean(partner.agreementSignedAt);
  const trained = Boolean(partner.trainingCompletedAt);
  const active = partner.onboardingStage === 'active';
  const doneCount = [identity.done, signed, trained].filter(Boolean).length;
  const progressPct = Math.round((doneCount / 3) * 100);

  // the form shows until details are sent, when staff ask for a change, or when the partner chooses to change them
  const showForm =
    editingIdentity ||
    partner.kycStatus === 'pending' ||
    partner.kycStatus === 'correction_requested';
  // Influencers / strategic community partners do not need to submit NIN or other ID numbers.
  const isInfluencer =
    partner.category === 'strategic' || partner.category.toLowerCase().includes('influencer');
  const idOk = isInfluencer || idNumber.trim().length >= 4;
  const accountOk = /^\d{10}$/.test(bankAccountNo.trim());
  const orgOk = orgName.trim().length >= 2;
  const kycMissing = !orgOk || !idOk || !bankName.trim() || !accountOk || !bankAccountName.trim();

  function goToStep(step: StepKey) {
    setActiveStep(step);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', `#${step}`);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  async function onSubmitKyc(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (kycMissing) return;
    setBusy('kyc');
    try {
      await act('POST', '/partner/onboarding/kyc', {
        organizationName: orgName.trim(),
        phone: phone.trim() || undefined,
        ...(place.state && place.lga ? { locationState: place.state, locationLga: place.lga } : {}),
        locationCity: city.trim() || undefined,
        ...(isInfluencer
          ? {}
          : {
              kycIdType: idType,
              kycIdNumber: idNumber.trim(),
              kycCacNumber: cacNumber.trim() || undefined,
            }),
        bankName: bankName.trim(),
        bankAccountNo: bankAccountNo.trim(),
        bankAccountName: bankAccountName.trim(),
        payoutAccountType: payoutType,
      });
      toast(t('toast.submitted'), 'success');
      setEditingIdentity(false);
      setTried(false);
      setIdNumber('');
      await refreshProfile();
      if (!signed) goToStep('agreement');
      else if (!trained) goToStep('training');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(null);
    }
  }

  async function onSignAgreement(e: FormEvent) {
    e.preventDefault();
    setBusy('agreement');
    try {
      await act('POST', '/partner/onboarding/agreement', { signatureName: sigName.trim() });
      toast(t('toast.accepted'), 'success');
      await refreshProfile();
      if (!trained) goToStep('training');
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(null);
    }
  }

  async function onCompleteTraining() {
    setBusy('training');
    try {
      await act('POST', '/partner/onboarding/training', {});
      toast(t('toast.trained'), 'success');
      await refreshProfile();
    } catch (err) {
      toast((err as Error).message, 'danger');
    } finally {
      setBusy(null);
    }
  }

  const steps: Array<{
    key: StepKey;
    title: string;
    subtitle: string;
    state: StepState;
  }> = [
    {
      key: 'identity',
      title: t('steps.identity.title'),
      subtitle: t('steps.identity.subtitle'),
      state: identity,
    },
    {
      key: 'agreement',
      title: t('steps.agreement.title'),
      subtitle: t('steps.agreement.subtitle'),
      state: signed
        ? { tone: 'success', label: 'signed', done: true }
        : { tone: 'neutral', label: 'toDo', done: false },
    },
    {
      key: 'training',
      title: t('steps.training.title'),
      subtitle: t('steps.training.subtitle'),
      state: trained
        ? { tone: 'success', label: 'done', done: true }
        : { tone: 'neutral', label: 'toDo', done: false },
    },
  ];

  const activeIdx = STEP_ORDER.indexOf(activeStep);
  const prevStep = activeIdx > 0 ? steps[activeIdx - 1] : null;
  const nextStep = activeIdx < steps.length - 1 ? steps[activeIdx + 1] : null;

  return (
    <>
      <PageHead
        title={active ? t('titleActive') : t('title')}
        sub={active ? t('subActive') : t('sub')}
      />

      {active ? (
        <Alert tone="success">
          <span>
            {t.rich('activeAlert', {
              b: (c) => <strong>{c}</strong>,
              link: (c) => (
                <Link className="link" href="/referrals">
                  {c}
                </Link>
              ),
            })}
          </span>
        </Alert>
      ) : (
        <div className="ph-wizard-summary">
          <div className="ph-wizard-summary-head">
            <span className="small">
              <strong>{t('stepOf', { step: activeIdx + 1, total: steps.length })}</strong>{' '}
              <span className="muted">· {t('completedOf', { done: doneCount, total: 3 })}</span>
            </span>
            <span className="small muted">{t('percent', { pct: progressPct / 100 })}</span>
          </div>
          <div className="ph-wizard-bar" aria-hidden="true">
            <span style={{ inlineSize: `${progressPct}%` }} />
          </div>
        </div>
      )}

      <nav aria-label={t('stepsLabel')}>
        <ol className="ph-progress" role="tablist">
          {steps.map((s, i) => {
            const isCurrent = s.key === activeStep;
            return (
              <li
                key={s.key}
                className={[s.state.done ? 'done' : '', isCurrent ? 'current' : '']
                  .filter(Boolean)
                  .join(' ')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  aria-controls={`panel-${s.key}`}
                  id={`tab-${s.key}`}
                  className="ph-step-btn"
                  onClick={() => goToStep(s.key)}
                >
                  <span className="ph-step-mark" aria-hidden="true">
                    {s.state.done ? <Icon name="check" size="sm" /> : num(i + 1)}
                  </span>
                  <span className="ph-progress-text">
                    <strong>{s.title}</strong>
                    <span className="small muted">{s.subtitle}</span>
                    <Badge tone={s.state.tone}>{t(`states.${s.state.label}`)}</Badge>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {activeStep === 'identity' && (
        <Card id="panel-identity" role="tabpanel" aria-labelledby="tab-identity">
          <div className="card-head">
            <div>
              <h2>{t('identity.title')}</h2>
              <p className="small muted" style={{ margin: 0 }}>
                {t('identity.sub')}
              </p>
            </div>
            <Badge tone={identity.tone}>{t(`states.${identity.label}`)}</Badge>
          </div>

          {partner.kycStatus === 'correction_requested' && partner.kycNotes && (
            <Alert tone="warning">
              <span>
                <strong>{t('identity.whatToChange')}</strong> {partner.kycNotes}
              </span>
            </Alert>
          )}
          {partner.kycStatus === 'rejected' && (
            <Alert tone="danger">
              <span>
                {t('identity.rejected')} {partner.kycNotes ? `${partner.kycNotes} ` : ''}
                {t.rich('identity.contact', {
                  link: (c) => (
                    <Link className="link" href="/support">
                      {c}
                    </Link>
                  ),
                })}
              </span>
            </Alert>
          )}

          {!showForm ? (
            <>
              <dl className="ph-facts">
                <div>
                  <dt>{t('fields.organisation')}</dt>
                  <dd>{partner.organizationName || '—'}</dd>
                </div>
                <div>
                  <dt>{t('fields.phone')}</dt>
                  <dd>{partner.phone || '—'}</dd>
                </div>
                <div>
                  <dt>{t('fields.location')}</dt>
                  <dd>
                    {[partner.locationCity, partner.locationState].filter(Boolean).join(', ') ||
                      '—'}
                  </dd>
                </div>
                <div>
                  <dt>
                    {partner.payoutAccountType === 'virtual'
                      ? t('fields.virtualAccount')
                      : t('fields.payoutBank')}
                  </dt>
                  <dd>
                    {partner.bankName && partner.bankAccountNo ? (
                      <>
                        {partner.bankName} {masked(partner.bankAccountNo)}
                        {partner.bankVerified && (
                          <>
                            {' '}
                            <Badge tone="success">{t('fields.verified')}</Badge>
                          </>
                        )}
                      </>
                    ) : (
                      <span className="muted">{t('fields.notAdded')}</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t('fields.accountName')}</dt>
                  <dd>{partner.bankAccountName || '—'}</dd>
                </div>
              </dl>
              {partner.kycStatus !== 'submitted' && (
                <div className="actions">
                  <Button variant="secondary" onClick={() => setEditingIdentity(true)}>
                    <Icon name="pencil" size="sm" /> {t('identity.change')}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <form onSubmit={onSubmitKyc} className="stack-form" noValidate>
              {partner.kycStatus === 'approved' && (
                <Alert tone="info">{t('identity.changedNote')}</Alert>
              )}
              <fieldset className="ph-fieldset">
                <legend>{t('identity.aboutYou')}</legend>
                <div className="form-grid">
                  <TextField
                    label={t('fields.organisation')}
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    required
                    error={tried && !orgOk ? t('errors.org') : undefined}
                  />
                  <TextField
                    label={t('fields.phone')}
                    type="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    hint={t('fields.phoneHint')}
                  />
                  <PartnerPlaceFields {...place} onChange={setPlace} />
                  <TextField
                    label={t('fields.city')}
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                  />
                </div>
              </fieldset>
              {!isInfluencer && (
                <fieldset className="ph-fieldset">
                  <legend>{t('identity.proof')}</legend>
                  <div className="form-grid">
                    <SelectField
                      label={t('fields.idType')}
                      value={idType}
                      onChange={(e) => setIdType(e.target.value)}
                    >
                      {ID_TYPES.map((v) => (
                        <option key={v} value={v}>
                          {t(`idTypes.${v}`)}
                        </option>
                      ))}
                    </SelectField>
                    <TextField
                      label={t('fields.idNumber')}
                      value={idNumber}
                      onChange={(e) => setIdNumber(e.target.value)}
                      required
                      autoComplete="off"
                      error={tried && !idOk ? t('errors.id') : undefined}
                    />
                    <TextField
                      label={t('fields.cac')}
                      value={cacNumber}
                      onChange={(e) => setCacNumber(e.target.value)}
                      hint={t('fields.cacHint')}
                    />
                  </div>
                </fieldset>
              )}
              <fieldset className="ph-fieldset">
                <legend>{t('identity.payTo')}</legend>
                <div className="form-grid">
                  <SelectField
                    label={t('fields.accountType')}
                    value={payoutType}
                    onChange={(e) => setPayoutType(e.target.value as 'bank' | 'virtual')}
                  >
                    <option value="bank">{t('fields.bankAccount')}</option>
                    <option value="virtual">{t('fields.virtualAccount')}</option>
                  </SelectField>
                  <TextField
                    label={payoutType === 'virtual' ? t('fields.provider') : t('fields.bank')}
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    required
                    hint={payoutType === 'virtual' ? t('fields.providerHint') : undefined}
                    error={
                      tried && !bankName.trim()
                        ? payoutType === 'virtual'
                          ? t('errors.provider')
                          : t('errors.bank')
                        : undefined
                    }
                  />
                  <TextField
                    label={t('fields.accountNumber')}
                    inputMode="numeric"
                    value={bankAccountNo}
                    onChange={(e) =>
                      setBankAccountNo(e.target.value.replace(/\D/g, '').slice(0, 10))
                    }
                    required
                    hint={t('fields.accountNumberHint')}
                    error={tried && !accountOk ? t('errors.accountNumber') : undefined}
                  />
                  <TextField
                    label={t('fields.accountName')}
                    value={bankAccountName}
                    onChange={(e) => setBankAccountName(e.target.value)}
                    required
                    hint={t('fields.accountNameHint')}
                    error={tried && !bankAccountName.trim() ? t('errors.accountName') : undefined}
                  />
                </div>
              </fieldset>
              <div className="actions">
                <Button type="submit" loading={busy === 'kyc'}>
                  {t('saveContinue')}
                </Button>
                {editingIdentity && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setEditingIdentity(false);
                      setTried(false);
                    }}
                  >
                    {t('cancel')}
                  </Button>
                )}
              </div>
            </form>
          )}
        </Card>
      )}

      {activeStep === 'agreement' && (
        <Card id="panel-agreement" role="tabpanel" aria-labelledby="tab-agreement">
          <div className="card-head">
            <div>
              <h2>{t('agreement.title')}</h2>
              <p className="small muted" style={{ margin: 0 }}>
                {t('agreement.sub')}
              </p>
            </div>
            <Badge tone={signed ? 'success' : 'neutral'}>
              {signed ? t('states.accepted') : t('states.toDo')}
            </Badge>
          </div>
          <a className="ph-handbook" href={HANDBOOK_URL} target="_blank" rel="noopener" download>
            <span className="ph-handbook-icon">
              <Icon name="book-open-text" />
            </span>
            <span className="ph-handbook-text">
              <strong>{t('agreement.handbook')}</strong>
              <span className="small muted">{t('agreement.handbookMeta')}</span>
            </span>
            <span className="ph-handbook-action">
              <Icon name="download" size="sm" /> {t('agreement.download')}
            </span>
          </a>
          {signed ? (
            <Alert tone="success">
              <span>
                {t.rich('agreement.acceptedOn', {
                  date: showDateTime(partner.agreementSignedAt),
                  b: (c) => <strong>{c}</strong>,
                })}
                {partner.agreementVersion ? ` (${versionLabel(partner.agreementVersion)})` : ''}
              </span>
            </Alert>
          ) : (
            <form onSubmit={onSignAgreement} className="stack-form">
              <blockquote className="ph-ack">{t('agreement.statement')}</blockquote>
              {t('agreement.englishOnly') && (
                <p className="small muted" style={{ margin: 0 }}>
                  {t('agreement.englishOnly')}
                </p>
              )}
              <label className="check">
                <input
                  type="checkbox"
                  checked={readHandbook}
                  onChange={(e) => setReadHandbook(e.target.checked)}
                />
                <span>{t('agreement.readAgree')}</span>
              </label>
              <TextField
                label={t('agreement.typeName')}
                value={sigName}
                onChange={(e) => setSigName(e.target.value)}
                required
                autoComplete="name"
              />
              <div className="actions">
                <Button
                  type="submit"
                  loading={busy === 'agreement'}
                  disabled={!readHandbook || !sigName.trim()}
                >
                  {t('agreement.accept')}
                </Button>
              </div>
            </form>
          )}
        </Card>
      )}

      {activeStep === 'training' && (
        <Card id="panel-training" role="tabpanel" aria-labelledby="tab-training">
          <div className="card-head">
            <div>
              <h2>{t('training.title')}</h2>
              <p className="small muted" style={{ margin: 0 }}>
                {t('training.sub')}
              </p>
            </div>
            <Badge tone={trained ? 'success' : 'neutral'}>
              {trained ? t('states.done') : t('states.toDo')}
            </Badge>
          </div>
          {trained ? (
            <div className="stack-form">
              <Alert tone="success">
                <span>
                  {t.rich('training.completedOn', {
                    date: showDate(partner.trainingCompletedAt),
                    b: (c) => <strong>{c}</strong>,
                  })}
                </span>
              </Alert>
              {active && (
                <div className="actions">
                  <Link className="btn btn-primary" href="/referrals">
                    {t('training.openReferrals')}
                  </Link>
                </div>
              )}
            </div>
          ) : (
            <div className="stack-form">
              <TrainingVideos partnerId={partner.id} onAllWatched={setWatchedAll} />
              <div className="actions">
                <Button
                  onClick={() => void onCompleteTraining()}
                  loading={busy === 'training'}
                  disabled={!watchedAll}
                >
                  {t('training.complete')}
                </Button>
              </div>
              {watchedAll ? null : (
                <p className="small muted" style={{ margin: 0 }}>
                  {t('training.watchNote', { pct: TRAINING_WATCH_PCT / 100 })}
                </p>
              )}
            </div>
          )}
        </Card>
      )}

      <div className="ph-wizard-footer">
        <div>
          {prevStep ? (
            <Button variant="secondary" onClick={() => goToStep(prevStep.key)}>
              <Icon name="arrow-left" size="sm" /> {t('back', { step: prevStep.title })}
            </Button>
          ) : (
            <span />
          )}
        </div>
        <div>
          {nextStep ? (
            <Button variant="secondary" onClick={() => goToStep(nextStep.key)}>
              {t('next', { step: nextStep.title })} <Icon name="arrow-right" size="sm" />
            </Button>
          ) : active ? (
            <Link className="btn btn-primary" href="/referrals">
              {t('goReferrals')} <Icon name="arrow-right" size="sm" />
            </Link>
          ) : null}
        </div>
      </div>
    </>
  );
}
