import { Fragment, type ReactNode } from 'react';
import type { BlogBlock, BlogCalculatorKind, BlogInline } from '../blog-markdown';

export interface BlogProseRender {
  /** how a link is drawn: the site hands internal paths to its router */
  link?: (href: string, children: ReactNode, key: number) => ReactNode;
  /** an interactive calculator; the admin preview draws a placeholder */
  calculator?: (kind: BlogCalculatorKind, key: number) => ReactNode;
  /** turns a stored image path into one the browser can load */
  imageSrc?: (src: string) => string;
}

function defaultLink(href: string, children: ReactNode, key: number) {
  const external = /^https?:\/\//i.test(href);
  return (
    <a
      key={key}
      href={href}
      {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    >
      {children}
    </a>
  );
}

export function BlogInlineText({
  parts,
  render = {},
}: {
  parts: BlogInline[];
  render?: BlogProseRender;
}) {
  const link = render.link ?? defaultLink;
  return (
    <>
      {parts.map((p, i) => {
        if (p.href) return link(p.href, p.text, i);
        if (p.code) return <code key={i}>{p.text}</code>;
        if (p.bold) return <strong key={i}>{p.text}</strong>;
        if (p.italic) return <em key={i}>{p.text}</em>;
        return <Fragment key={i}>{p.text}</Fragment>;
      })}
    </>
  );
}

/** Renders parsed article blocks. Style comes from the shared `.blog-prose` rules. */
export function BlogProse({
  blocks,
  render = {},
  className,
}: {
  blocks: BlogBlock[];
  render?: BlogProseRender;
  className?: string;
}) {
  const inline = (parts: BlogInline[]) => <BlogInlineText parts={parts} render={render} />;
  return (
    <div className={['blog-prose', className].filter(Boolean).join(' ')}>
      {blocks.map((b, k) => {
        switch (b.kind) {
          case 'heading': {
            const Tag = `h${b.level}` as 'h2' | 'h3' | 'h4';
            return (
              <Tag key={k} id={b.id}>
                {inline(b.text)}
              </Tag>
            );
          }
          case 'paragraph':
            return <p key={k}>{inline(b.text)}</p>;
          case 'list': {
            const Tag = b.ordered ? 'ol' : 'ul';
            return (
              <Tag key={k}>
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it)}</li>
                ))}
              </Tag>
            );
          }
          case 'quote':
            return <blockquote key={k}>{inline(b.text)}</blockquote>;
          case 'table':
            return (
              <div
                key={k}
                className="blog-prose-table"
                role="region"
                tabIndex={0}
                aria-label="Table"
              >
                <table>
                  <thead>
                    <tr>
                      {b.head.map((h, j) => (
                        <th key={j} scope="col">
                          {inline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, n) => (
                          <td key={n}>{inline(c)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'image':
            return (
              <figure key={k}>
                <img
                  src={render.imageSrc ? render.imageSrc(b.src) : b.src}
                  alt={b.alt}
                  loading="lazy"
                  decoding="async"
                />
                {b.alt && <figcaption>{b.alt}</figcaption>}
              </figure>
            );
          case 'code':
            return (
              <pre key={k} data-lang={b.lang || undefined}>
                <code>{b.code}</code>
              </pre>
            );
          case 'divider':
            return <hr key={k} />;
          case 'calculator':
            return render.calculator ? (
              <Fragment key={k}>{render.calculator(b.calculator, k)}</Fragment>
            ) : null;
        }
      })}
    </div>
  );
}
