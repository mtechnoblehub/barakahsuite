'use client';
import { Alert, Button, LegalText, Skeleton } from '@barakah/ui';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export type TermsScope = 'takaful' | 'investment';

interface Terms {
  version: string;
  title: string;
  lead: string | null;
  body: string;
}

/**
 * The "I accept the terms and privacy notice" box on Takaful and Investment forms. The text is what
 * staff publish in the Admin Console; it is loaded fresh each time the form opens, and the version
 * shown is the one sent with the request, so the server can refuse if a newer one was published.
 */
export function ProductTermsAccept({
  scope,
  open,
  accepted,
  onChange,
}: {
  scope: TermsScope;
  /** the form is showing: reload the terms each time it opens */
  open: boolean;
  /** the accepted version, or null */
  accepted: string | null;
  onChange: (version: string | null) => void;
}) {
  const [terms, setTerms] = useState<Terms | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTerms(null);
    setProblem(null);
    setReading(false);
    onChange(null);
    api<Terms>('/public/funding-terms', { anonymous: true, query: { scope } })
      .then(setTerms)
      .catch(() => setProblem('The terms could not be loaded. Close this window and try again.'));
    // onChange is the parent's setter; reloading only when the form opens is intended
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scope]);

  if (problem) return <Alert tone="danger">{problem}</Alert>;
  if (!terms) return <Skeleton lines={1} />;

  return (
    <div className="terms-accept">
      <label className="terms-accept-row">
        <input
          type="checkbox"
          required
          checked={accepted === terms.version}
          onChange={(e) => onChange(e.target.checked ? terms.version : null)}
        />
        <span>
          I have read and accept the <strong>{terms.title}</strong>, including how my business’s
          information is shared.
        </span>
      </label>
      <Button type="button" variant="ghost" small onClick={() => setReading((r) => !r)}>
        {reading ? 'Hide the terms' : 'Read the terms'}
      </Button>
      {reading && (
        <div className="terms-accept-text" tabIndex={0} aria-label={terms.title}>
          {terms.lead && <p className="muted">{terms.lead}</p>}
          <LegalText body={terms.body} />
          <p className="small muted">Version {terms.version}</p>
        </div>
      )}
    </div>
  );
}
