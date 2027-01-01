'use client';
import { useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useSubmit } from '@/lib/use-submit';

/** One button, one change: sends it, reads the page again and says it is done. */
export function useSend() {
  const s = useSubmit();
  const qc = useQueryClient();
  const toast = useToast();
  return {
    pending: s.pending,
    send: (path: string, method: 'POST' | 'DELETE', done: string, body?: object) =>
      void s.run(async () => {
        await api(path, { method, ...(body ? { body } : {}) });
        await qc.invalidateQueries();
        toast(done, 'success');
      }),
  };
}
