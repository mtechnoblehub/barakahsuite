'use client';
import { Alert, Button, Card, Icon, useToast } from '@barakah/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toBase64 } from './attachments';
import { ConfirmDialog } from './confirm';
import { api, apiFile } from '@/lib/api';
import { useApi } from '@/lib/queries';
import { useSubmit } from '@/lib/use-submit';

export const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
export const MAX_PHOTOS = 10;
const TYPES = ['image/png', 'image/jpeg', 'image/webp'];

interface Photo {
  id: string;
  fileName: string;
  size: number;
  scanStatus?: 'pending' | 'clean' | 'infected' | 'failed';
}

/** Loads one photo through the signed-in API and shows it; the browser cannot fetch it on its own. */
function Thumb({ path, alt }: { path: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let live = true;
    void apiFile(path)
      .then(({ blob }) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  return src ? (
    <a href={src} target="_blank" rel="noopener" className="asset-photo-link">
      <img src={src} alt={alt} className="asset-photo" />
    </a>
  ) : (
    <span className="asset-photo asset-photo-loading" aria-label={`Loading ${alt}`} />
  );
}

export function AssetPhotos({ assetId, canAdd }: { assetId: string; canAdd: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Photo | null>(null);
  const s = useSubmit();
  const base = `/attachments/fixed_asset_photo/${assetId}`;
  const list = useApi<{ attachments: Photo[] }>(base);
  const photos = list.data?.attachments ?? [];
  const room = MAX_PHOTOS - photos.length;

  const choose = async (files: FileList | null) => {
    setProblem(null);
    const picked = Array.from(files ?? []);
    if (picked.length === 0) return;
    const wrongType = picked.filter((f) => !TYPES.includes(f.type));
    const tooBig = picked.filter((f) => f.size > MAX_PHOTO_BYTES);
    const ok = picked.filter((f) => TYPES.includes(f.type) && f.size <= MAX_PHOTO_BYTES);
    const sent = ok.slice(0, Math.max(0, room));
    const left = ok.length - sent.length;
    const notes = [
      tooBig.length && `${tooBig.map((f) => f.name).join(', ')}: over 2 MB.`,
      wrongType.length && `${wrongType.map((f) => f.name).join(', ')}: not a PNG, JPEG or WebP.`,
      left > 0 &&
        `${left} more photo${left === 1 ? '' : 's'} left out: up to ${MAX_PHOTOS} per asset.`,
    ].filter(Boolean);
    if (notes.length) setProblem(notes.join(' '));
    if (sent.length === 0) {
      if (input.current) input.current.value = '';
      return;
    }
    await s.run(async () => {
      for (const f of sent) {
        await api(base, { method: 'POST', body: { name: f.name, dataBase64: await toBase64(f) } });
      }
      await qc.invalidateQueries();
      toast(sent.length === 1 ? 'Photo added' : `${sent.length} photos added`);
    });
    if (input.current) input.current.value = '';
  };

  return (
    <Card title="Photos">
      {problem && <Alert tone="warning">{problem}</Alert>}
      {list.isPending ? null : list.isError ? (
        <Alert tone="danger">{list.error.message}</Alert>
      ) : photos.length === 0 ? (
        <p className="muted small">
          No photos yet. PNG, JPEG or WebP, up to 2 MB each and {MAX_PHOTOS} per asset.
        </p>
      ) : (
        <ul className="asset-photos" aria-label="Photos">
          {photos.map((p) => (
            <li key={p.id}>
              {!p.scanStatus || p.scanStatus === 'clean' ? (
                <Thumb path={`${base}/${p.id}`} alt={p.fileName} />
              ) : (
                <span className="asset-photo asset-photo-loading">
                  {p.scanStatus === 'pending' ? 'Scanning…' : 'Unavailable'}
                </span>
              )}
              {canAdd && (
                <Button
                  small
                  variant="ghost"
                  className="asset-photo-remove"
                  aria-label={`Remove ${p.fileName}`}
                  onClick={() => setRemoving(p)}
                >
                  <Icon name="trash-2" size="sm" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canAdd && (
        <>
          <input
            ref={input}
            type="file"
            accept={TYPES.join(',')}
            multiple
            className="visually-hidden"
            id={`asset-photos-${assetId}`}
            aria-label="Choose photos of this asset"
            tabIndex={-1}
            onChange={(e) => void choose(e.target.files)}
          />
          <div className="actions">
            <Button
              variant="secondary"
              loading={s.pending}
              disabled={room <= 0}
              onClick={() => input.current?.click()}
            >
              <Icon name="image-plus" size="sm" /> Add photos
            </Button>
            <span className="small muted">
              {room <= 0
                ? `All ${MAX_PHOTOS} photo places are used. Remove one to add another.`
                : `${photos.length} of ${MAX_PHOTOS} · up to 2 MB each`}
            </span>
          </div>
        </>
      )}
      <ConfirmDialog
        open={removing !== null}
        title="Remove this photo?"
        confirmLabel="Remove photo"
        pending={s.pending}
        onClose={() => setRemoving(null)}
        onConfirm={() =>
          void s.run(async () => {
            await api(`${base}/${removing!.id}`, { method: 'DELETE' });
            setRemoving(null);
            await qc.invalidateQueries();
            toast('Photo removed');
          })
        }
      >
        The photo is deleted from this asset. The removal is kept in the audit log.
      </ConfirmDialog>
    </Card>
  );
}
