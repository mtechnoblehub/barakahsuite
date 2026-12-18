import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import { fetchBlogPost } from '@/lib/blog';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default async function BlogArticleOgImage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const data = await fetchBlogPost(slug);
  const logo = await readFile(join(process.cwd(), 'public', 'icon-512.png'));

  const title = data?.post.title ?? 'Barakah Suite Journal';
  const category = data?.post.category ?? 'MSME & Ethical Finance';
  const meta = data
    ? `${data.post.authorName} · ${data.post.readingTimeMinutes} min read`
    : 'Practical guides for Nigerian businesses & foundations';

  return new ImageResponse(
    (
      <div
        style={{
          backgroundColor: '#f5f2e8',
          color: '#0a1f3c',
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          justifyContent: 'space-between',
          padding: '64px 76px',
          position: 'relative',
          width: '100%',
        }}
      >
        <div
          style={{
            backgroundColor: '#107050',
            bottom: 0,
            left: 0,
            position: 'absolute',
            top: 0,
            width: 18,
          }}
        />
        <div style={{ alignItems: 'center', display: 'flex', justifyContent: 'space-between' }}>
          <div style={{ alignItems: 'center', display: 'flex', gap: 16 }}>
            <img
              alt=""
              height={54}
              src={`data:image/png;base64,${logo.toString('base64')}`}
              width={54}
            />
            <span style={{ color: '#107050', fontSize: 22, fontWeight: 700, letterSpacing: 2 }}>
              BARAKAH SUITE JOURNAL
            </span>
          </div>
          <div
            style={{
              backgroundColor: '#e7f4ef',
              borderRadius: 999,
              color: '#107050',
              fontSize: 20,
              fontWeight: 700,
              padding: '10px 22px',
            }}
          >
            {category}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 20,
            maxWidth: 1020,
          }}
        >
          <div
            style={{
              fontSize: title.length > 72 ? 44 : 54,
              fontWeight: 800,
              lineHeight: 1.15,
            }}
          >
            {title.slice(0, 115)}
          </div>
          <div style={{ backgroundColor: '#d4af37', height: 6, width: 96 }} />
        </div>

        <div
          style={{
            alignItems: 'center',
            color: '#414042',
            display: 'flex',
            fontSize: 24,
            justifyContent: 'space-between',
          }}
        >
          <span>{meta}</span>
          <span style={{ color: '#107050', fontWeight: 700 }}>barakahsuite.com/blog</span>
        </div>
      </div>
    ),
    size,
  );
}
