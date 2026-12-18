'use client';

import { Button, EmptyState, Icon, Modal, Skeleton, useToast } from '@barakah/ui';
import { useEffect, useRef, useState } from 'react';
import { act, API_URL, get } from '@/lib/api';
import { type BlogMedia, resolveMediaUrl } from './types';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif';

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.readAsDataURL(file);
  });
}

/** Alt text guessed from a file name: "zakah-calc_2.png" becomes "zakah calc 2". */
export function altFromFilename(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
}

/** Uploads one image to the blog's media store and returns the path to use in the article. */
export async function uploadBlogImage(file: File, altText: string): Promise<string> {
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) {
    throw new Error('Use a PNG, JPG, WebP or GIF image.');
  }
  if (file.size > MAX_IMAGE_BYTES) throw new Error('Images must be 3 MB or smaller.');
  const contentBase64 = await readAsDataUrl(file);
  const res = await act<{ path: string }>('POST', '/admin/blog/media', {
    filename: file.name,
    contentBase64,
    altText: altText || altFromFilename(file.name) || file.name,
  });
  return res.path;
}

/** The blog's image library: pick an image already uploaded, or upload a new one. */
export function MediaPicker({
  open,
  onClose,
  onPick,
  title = 'Choose an image',
}: {
  open: boolean;
  onClose: () => void;
  onPick: (path: string, alt: string) => void;
  title?: string;
}) {
  const toast = useToast();
  const [media, setMedia] = useState<BlogMedia[] | null>(null);
  const [uploading, setUploading] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    get<{ media: BlogMedia[] }>('/admin/blog/media')
      .then((r) => alive && setMedia(r.media))
      .catch((e: Error) => {
        if (alive) setMedia([]);
        toast(e.message || 'Could not load the image library', 'danger');
      });
    return () => {
      alive = false;
    };
  }, [open, toast]);

  async function upload(file: File) {
    setUploading(true);
    try {
      const path = await uploadBlogImage(file, altFromFilename(file.name));
      onPick(path, altFromFilename(file.name));
      onClose();
    } catch (e) {
      toast((e as Error).message || 'Upload failed', 'danger');
    } finally {
      setUploading(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      sub="Images you have uploaded to the blog"
      wide
    >
      <div className="stack-md">
        <div className="be-media-toolbar">
          <input
            ref={input}
            type="file"
            accept={IMAGE_TYPES}
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
              e.target.value = '';
            }}
          />
          <Button variant="secondary" onClick={() => input.current?.click()} disabled={uploading}>
            <Icon name="upload" size="sm" />
            {uploading ? 'Uploading…' : 'Upload new image'}
          </Button>
          <span className="muted small">PNG, JPG, WebP or GIF, up to 3 MB</span>
        </div>
        {media === null ? (
          <Skeleton lines={3} />
        ) : media.length === 0 ? (
          <EmptyState icon="image" title="No images yet">
            Upload an image and it will be kept here to reuse in any article.
          </EmptyState>
        ) : (
          <div className="be-media-grid">
            {media.map((m) => (
              <button
                key={m.id}
                type="button"
                className="be-media-item"
                onClick={() => {
                  onPick(m.path, m.altText || altFromFilename(m.filename));
                  onClose();
                }}
              >
                <img
                  src={resolveMediaUrl(API_URL, m.path) ?? ''}
                  alt={m.altText || m.filename}
                  loading="lazy"
                />
                <span>{m.altText || m.filename}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
