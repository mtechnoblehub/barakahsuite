'use client';
import type { AiBillDraft, AiStatus } from '@barakah/contracts';
import { Alert, Button, Icon } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { MAX_ATTACHMENT_BYTES, toBase64 } from './attachments';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

const MAX_PHOTO_BYTES = 7 * 1024 * 1024;

/** Fills in the bill form from a photo or PDF. Shown only where the company has turned it on. */
export function BillReader({
  onRead,
}: {
  /** puts the values in the form, and returns anything more the person has to look at */
  onRead: (draft: AiBillDraft, file: File) => string[];
}) {
  const qc = useQueryClient();
  // reading takes a while: use the form as it is when the answer comes, not as it was when the file was chosen
  const latest = useRef(onRead);
  latest.current = onRead;
  const input = useRef<HTMLInputElement>(null);
  const status = useApi<AiStatus>('/accounting/ai');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; warnings: string[] } | null>(null);
  const read = useSubmit();
  const s = status.data;
  if (!s?.available || !s.enabled) return null;
  const left = Math.max(0, s.limit - s.used);

  const choose = async (f: File | undefined) => {
    if (input.current) input.current.value = '';
    if (!f) return;
    setProblem(null);
    const pdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
    if (f.size > (pdf ? MAX_ATTACHMENT_BYTES : MAX_PHOTO_BYTES))
      return setProblem(
        pdf
          ? 'That file is too large. Keep it under 10 MB.'
          : 'That photo is too large. Keep it under 7 MB.',
      );
    setDone(null);
    await read.run(async () => {
      const draft = await api<AiBillDraft>('/accounting/ai/bill', {
        method: 'POST',
        body: { name: f.name, dataBase64: await toBase64(f) },
      });
      setDone({ name: draft.fileName, warnings: [...draft.warnings, ...latest.current(draft, f)] });
    });
    await qc.invalidateQueries({ queryKey: ['/accounting/ai'] });
    await status.refetch();
  };

  return (
    <section className="card" aria-label="Fill in from a photo or PDF">
      <h2 className="step-title">Fill in from a photo or PDF</h2>
      <p className="muted small">
        AI reads the supplier’s bill and fills in this form, replacing what is in it. Check every
        field before you save. The document is sent to Anthropic, the company that provides the AI.
      </p>
      <input
        ref={input}
        type="file"
        className="visually-hidden"
        aria-label="Choose a photo or PDF of the bill"
        tabIndex={-1}
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        onChange={(e) => void choose(e.target.files?.[0])}
      />
      <Button
        type="button"
        variant="secondary"
        loading={read.pending}
        disabled={left === 0}
        onClick={() => input.current?.click()}
      >
        <Icon name="paperclip" size="sm" /> Choose a photo or PDF
      </Button>
      <p className="muted small" aria-live="polite">
        {read.pending
          ? 'Reading the bill. This can take a minute.'
          : left === 0
            ? `All ${s.limit} readings for this month are used. Type the bill in.`
            : `${left} of ${s.limit} readings left this month`}
      </p>
      {problem && <Alert tone="warning">{problem}</Alert>}
      {done && (
        <Alert tone={done.warnings.length ? 'warning' : 'info'}>
          <p>Filled in from {done.name}. Check it against the document before you save.</p>
          {done.warnings.length > 0 && (
            <ul>
              {done.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </Alert>
      )}
    </section>
  );
}
