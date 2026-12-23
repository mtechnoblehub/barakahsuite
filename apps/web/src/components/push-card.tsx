'use client';
import { Alert, Button, Card, Icon, useToast } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { browserCanPush, usePush } from '@/lib/push';

/** Notifications on this device, and the daily reminders on or off. */
export function PushCard() {
  const t = useTranslations('nudges');
  const toast = useToast();
  const p = usePush();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast(done);
    } catch (e) {
      if ((e as Error).message !== 'blocked') toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  if (p.loading) return null;
  return (
    <Card title={t('title')}>
      <p className="muted">{t('text')}</p>
      {!browserCanPush() ? (
        <Alert tone="info">{t('unsupported')}</Alert>
      ) : !p.available ? null : p.blocked ? (
        <Alert tone="warning">{t('blocked')}</Alert>
      ) : (
        <div className="actions" style={{ alignItems: 'center' }}>
          {p.on ? (
            <>
              <span className="small">
                <Icon name="circle-check" size="sm" /> {t('isOn')}
              </span>
              <Button
                variant="secondary"
                loading={busy}
                onClick={() => void run(p.turnOff, t('turnedOff'))}
              >
                {t('off')}
              </Button>
            </>
          ) : (
            <Button loading={busy} onClick={() => void run(p.turnOn, t('turnedOn'))}>
              <Icon name="bell" size="sm" /> {t('on')}
            </Button>
          )}
        </div>
      )}
      <label className="check" style={{ marginBlockStart: 12 }}>
        <input
          type="checkbox"
          checked={p.nudgesOn}
          disabled={busy}
          onChange={(e) => void run(() => p.setNudges(e.target.checked))}
        />{' '}
        {t('tips')}
      </label>
      <p className="muted small">{t('tipsHint')}</p>
    </Card>
  );
}

const DISMISSED = 'barakah.push-prompt.dismissed';
const ASK_AGAIN_MS = 14 * 86_400_000;

/**
 * A short invitation on the dashboard to turn notifications on for this device. Shown only where push can work and
 * is not on yet, and not again for two weeks after "Not now".
 */
export function PushPrompt() {
  const t = useTranslations('nudges');
  const toast = useToast();
  const p = usePush();
  const [hidden, setHidden] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const at = Number(localStorage.getItem(DISMISSED) ?? 0);
    setHidden(Date.now() - at < ASK_AGAIN_MS);
  }, []);
  if (hidden || p.loading || !p.available || p.on || p.blocked || !p.nudgesOn) return null;
  const later = () => {
    localStorage.setItem(DISMISSED, String(Date.now()));
    setHidden(true);
  };
  return (
    <section className="card" aria-labelledby="push-prompt-title" style={{ marginBlockEnd: 16 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <span className="list-icon" aria-hidden="true">
          <Icon name="bell" />
        </span>
        <div style={{ flex: 1 }}>
          <h2 id="push-prompt-title" style={{ margin: 0 }}>
            {t('promptTitle')}
          </h2>
          <p className="muted">{t('promptText')}</p>
          <div className="actions">
            <Button
              loading={busy}
              onClick={() => {
                setBusy(true);
                void p
                  .turnOn()
                  .then(() => toast(t('turnedOn')))
                  .catch(() => undefined)
                  .finally(() => setBusy(false));
              }}
            >
              {t('promptAction')}
            </Button>
            <Button variant="secondary" onClick={later}>
              {t('later')}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
