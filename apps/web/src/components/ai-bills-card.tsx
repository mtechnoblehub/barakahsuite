'use client';
import { Badge, Button, Card, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ConfirmDialog } from './confirm';
import { api } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

/** Whether staff may have a supplier's bill read by AI. Not shown where the service has not been set up. */
export function AiBillsCard({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useApi<{ aiDraftsEnabled: boolean; aiDraftsAvailable: boolean }>('/org/settings');
  const [asking, setAsking] = useState(false);
  const save = useSubmit();
  if (!q.data?.aiDraftsAvailable) return null;
  const on = q.data.aiDraftsEnabled;
  const set = (aiDraftsEnabled: boolean) =>
    void save.run(async () => {
      await api('/org/settings', { method: 'PATCH', body: { aiDraftsEnabled } });
      await qc.invalidateQueries();
      setAsking(false);
      toast(aiDraftsEnabled ? 'Reading bills with AI is on' : 'Reading bills with AI is off');
    });
  return (
    <Card title="Read bills with AI">
      <p className="muted small">
        Staff can choose a photo or PDF of a supplier’s bill and have the bill form filled in for
        them to check. Nothing is saved until a person saves the bill, and your approval rules stay
        the same.
      </p>
      <p className="muted small">
        The document and the names of your cost accounts are sent to Anthropic, the company that
        provides the AI.
      </p>
      <p>
        <Badge tone={on ? 'success' : 'neutral'}>{on ? 'On' : 'Off'}</Badge>
      </p>
      {canEdit && (
        <Button
          variant={on ? 'secondary' : 'primary'}
          loading={save.pending}
          onClick={() => (on ? set(false) : setAsking(true))}
        >
          {on ? 'Turn off' : 'Turn on'}
        </Button>
      )}
      <ConfirmDialog
        open={asking}
        title="Read bills with AI?"
        confirmLabel="Turn on"
        pending={save.pending}
        onClose={() => setAsking(false)}
        onConfirm={() => set(true)}
      >
        Bills your staff choose to have read will be sent to Anthropic, outside Barakah Suite. They
        may show your suppliers’ names, bank details and prices.
      </ConfirmDialog>
    </Card>
  );
}
