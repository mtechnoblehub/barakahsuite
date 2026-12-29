'use client';
import { Alert, Badge, Button, Card, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

/** Whether a manual journal needs a document attached before it can be posted. */
export function JournalEvidenceCard({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useApi<{ journalEvidenceRequired: boolean }>('/org/settings');
  const save = useSubmit();
  const on = q.data?.journalEvidenceRequired === true;
  return (
    <Card title="Evidence for manual journals">
      <p className="muted small">
        When this is on, a manual journal cannot be posted until the document behind it is attached:
        a letter, a calculation or a bank advice. Reversals, and recurring journals that post by
        themselves, do not need one.
      </p>
      {q.isError && <Alert tone="danger">{q.error.message}</Alert>}
      {q.data && (
        <p>
          <Badge tone={on ? 'success' : 'neutral'}>{on ? 'Required' : 'Optional'}</Badge>
        </p>
      )}
      {canEdit && q.data && (
        <Button
          variant={on ? 'secondary' : 'primary'}
          loading={save.pending}
          onClick={() =>
            void save.run(async () => {
              await api('/org/settings', {
                method: 'PATCH',
                body: { journalEvidenceRequired: !on },
              });
              await qc.invalidateQueries();
              toast(on ? 'Evidence is now optional' : 'Evidence is now required');
            })
          }
        >
          {on ? 'Make evidence optional' : 'Require evidence'}
        </Button>
      )}
    </Card>
  );
}
