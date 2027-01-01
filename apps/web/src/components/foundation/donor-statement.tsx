'use client';

import { Button, Card, Icon, TextField, useToast } from '@barakah/ui';
import { useState } from 'react';
import { apiFile, saveFile } from '@/lib/api';
import { today } from '@/lib/foundation';

/** Everything one donor gave between two dates, to send to them. */
export function DonorStatement({ donorId, name }: { donorId: string; name: string }) {
  const toast = useToast();
  const [from, setFrom] = useState(`${today().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today());
  const [busy, setBusy] = useState(false);
  const get = async (format: 'pdf' | 'xlsx') => {
    setBusy(true);
    try {
      const f = await apiFile(
        `/foundation/donors/${donorId}/statement?from=${from}&to=${to}&format=${format}`,
      );
      saveFile(f.blob, `${name} statement ${from} to ${to}.${format}`);
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Donor statement">
      <p className="small muted">
        Everything they gave between two dates, with a total for each fund. Promised donations are
        not counted.
      </p>
      <div className="toolbar">
        <TextField
          label="From"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <TextField label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <div className="actions">
          <Button allowReadOnly disabled={busy || !from || !to} onClick={() => void get('pdf')}>
            <Icon name="download" size="sm" /> PDF
          </Button>
          <Button
            allowReadOnly
            variant="secondary"
            disabled={busy || !from || !to}
            onClick={() => void get('xlsx')}
          >
            <Icon name="download" size="sm" /> Excel
          </Button>
        </div>
      </div>
    </Card>
  );
}
