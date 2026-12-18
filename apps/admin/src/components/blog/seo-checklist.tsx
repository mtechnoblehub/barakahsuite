'use client';

import { Icon } from '@barakah/ui';

export interface SeoCheckInput {
  title: string;
  slug: string;
  excerpt: string;
  contentMd: string;
  seoTitle: string;
  seoDescription: string;
  seoKeywords: string;
  coverImageUrl: string;
  coverImageAlt: string;
  keyTakeaways: string;
  faqsCount: number;
}

export interface SeoCheck {
  label: string;
  ok: boolean;
  /** what is there now */
  hint: string;
  /** what to do about it, when it fails */
  fix: string;
}

export function computeSeoAudit(input: SeoCheckInput) {
  const effectiveTitle = (input.seoTitle || input.title).trim();
  const effectiveDesc = (input.seoDescription || input.excerpt).trim();
  const focusKw = input.seoKeywords
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)[0];
  const h2Count = (input.contentMd.match(/^##\s+/gm) ?? []).length;
  const hasInternalLink = /\]\(\/[a-z0-9/_-]*\)/i.test(input.contentMd);
  const wordCount = input.contentMd.trim().split(/\s+/).filter(Boolean).length;
  const takeawaysCount = input.keyTakeaways
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;

  const checks: SeoCheck[] = [
    {
      label: 'Search title is 35–60 characters',
      ok: effectiveTitle.length >= 35 && effectiveTitle.length <= 60,
      hint: `${effectiveTitle.length} characters`,
      fix:
        effectiveTitle.length > 60
          ? 'Shorten the title, or set a shorter search title.'
          : 'Make the title more descriptive.',
    },
    {
      label: 'Meta description is 110–160 characters',
      ok: effectiveDesc.length >= 110 && effectiveDesc.length <= 160,
      hint: `${effectiveDesc.length} characters`,
      fix:
        effectiveDesc.length > 160
          ? 'Trim the excerpt or meta description.'
          : 'Write a fuller excerpt or meta description.',
    },
    {
      label: 'Focus keyword in title or URL',
      ok: Boolean(
        focusKw &&
          (effectiveTitle.toLowerCase().includes(focusKw) ||
            input.slug.toLowerCase().includes(focusKw.replace(/\s+/g, '-'))),
      ),
      hint: focusKw ? `“${focusKw}”` : 'No keyword yet',
      fix: focusKw ? 'Use the keyword in the title or URL.' : 'Add a focus keyword below.',
    },
    {
      label: 'At least two sections (## headings)',
      ok: h2Count >= 2,
      hint: `${h2Count} ${h2Count === 1 ? 'section' : 'sections'}`,
      fix: 'Break the article into sections with H2 headings.',
    },
    {
      label: 'Links to a Barakah Suite page',
      ok: hasInternalLink,
      hint: hasInternalLink ? 'Found' : 'None',
      fix: 'Link to a page such as /features or /pricing.',
    },
    {
      label: 'At least 300 words',
      ok: wordCount >= 300,
      hint: `${wordCount} words`,
      fix: 'Expand the article with more detail or examples.',
    },
    {
      label: 'Two or more key takeaways',
      ok: takeawaysCount >= 2,
      hint: `${takeawaysCount} added`,
      fix: 'Summarise the article in a few takeaways.',
    },
    {
      label: 'At least one FAQ',
      ok: input.faqsCount >= 1,
      hint: `${input.faqsCount} added`,
      fix: 'Answer a question readers often ask.',
    },
    {
      label: 'Cover image has alt text',
      ok: !input.coverImageUrl.trim() || input.coverImageAlt.trim().length >= 8,
      hint: input.coverImageUrl.trim()
        ? input.coverImageAlt.trim()
          ? 'Set'
          : 'Missing'
        : 'No cover',
      fix: 'Describe the cover image for screen readers and image search.',
    },
  ];

  const passed = checks.filter((c) => c.ok).length;
  const score = Math.round((passed / checks.length) * 100);
  return { score, checks, passed, effectiveTitle, effectiveDesc, wordCount };
}

export const scoreTone = (score: number) =>
  score >= 80 ? 'good' : score >= 55 ? 'fair' : ('poor' as const);

/** A small ring showing the SEO score, for list rows and the sidebar. */
export function SeoScoreRing({ score, size = 36 }: { score: number; size?: number }) {
  const r = 15.5;
  const c = 2 * Math.PI * r;
  return (
    <span
      className={`be-score be-score--${scoreTone(score)}`}
      style={{ inlineSize: size, blockSize: size }}
      role="img"
      aria-label={`SEO score ${score} out of 100`}
    >
      <svg viewBox="0 0 36 36" aria-hidden="true">
        <circle cx="18" cy="18" r={r} className="be-score-track" />
        <circle
          cx="18"
          cy="18"
          r={r}
          className="be-score-value"
          strokeDasharray={`${(score / 100) * c} ${c}`}
        />
      </svg>
      <span>{score}</span>
    </span>
  );
}

/** How the article shows in Google. */
export function SerpPreview({
  siteUrl,
  slug,
  title,
  description,
}: {
  siteUrl: string;
  slug: string;
  title: string;
  description: string;
}) {
  const host = siteUrl.replace(/^https?:\/\//, '');
  return (
    <div className="be-serp" aria-label="Search result preview">
      <div className="be-serp-site">
        <span className="be-serp-favicon" aria-hidden="true">
          B
        </span>
        <div>
          <div className="be-serp-name">Barakah Suite</div>
          <div className="be-serp-url">
            {host} › blog › {slug || 'your-article'}
          </div>
        </div>
      </div>
      <div className="be-serp-title">
        {title || 'Your article title'}
        {title ? ' · Barakah Suite' : ''}
      </div>
      <div className="be-serp-desc">
        {description
          ? description.length > 160
            ? `${description.slice(0, 157).trimEnd()}…`
            : description
          : 'Your excerpt or meta description shows here in search results.'}
      </div>
    </div>
  );
}

export function SeoChecklist({ checks }: { checks: SeoCheck[] }) {
  const sorted = [...checks].sort((a, b) => Number(a.ok) - Number(b.ok));
  return (
    <ul className="be-checks">
      {sorted.map((c) => (
        <li key={c.label} className={c.ok ? 'is-ok' : 'is-todo'}>
          <Icon name={c.ok ? 'circle-check' : 'circle'} size="sm" />
          <div>
            <span className="be-check-label">{c.label}</span>
            <span className="be-check-hint">{c.ok ? c.hint : `${c.hint}. ${c.fix}`}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}
