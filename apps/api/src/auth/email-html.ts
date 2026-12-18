import type { EmailMessage } from './email-sender.js';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type Kind = EmailMessage['kind'];

const LOOK: Record<Kind, { button: string; headline: string; security: boolean }> = {
  verify_email: {
    button: 'Confirm my email',
    headline: 'Welcome back to Barakah Suite',
    security: true,
  },
  reset_password: {
    button: 'Choose a new password',
    headline: 'Reset your password',
    security: true,
  },
  invitation: {
    button: 'Accept the invitation',
    headline: 'You are invited',
    security: true,
  },
  document_share: {
    button: 'View the invoice',
    headline: 'Your invoice is ready',
    security: false,
  },
  notification: { button: 'Open it', headline: '', security: false },
};

const URL_ONLY = /^(https?:\/\/\S+)$/;
const LABEL_URL = /^(.*?):?\s*(https?:\/\/\S+)$/;
const BULLET_LINE = /^-\s+(.+?)\s+[—–-]\s+(.+)$/;
const DEFAULT_BUSINESS_EMAIL = 'support@barakahsuite.com';

// The brand (packages/ui/src/styles/tokens.css). Mail apps ignore stylesheets, so the light look is written inline and
// the dark look comes from DARK_CSS below, for the apps that honour prefers-color-scheme.
const GREEN = '#107050'; // Barakah Green
const GREEN_SOFT = '#e7f4ef';
const INK = '#0a1f3c'; // headings: Barakah Blue
const BODY = '#1c1c1c';
const MUTED = '#62666d';
const LINE = '#e6e1d5';
const PAGE = '#f5f2e8'; // Barakah Beige
const CARD = '#ffffff';
/** The app's own dark theme (09-dark.css). Gmail's apps darken mail their own way and ignore this; Apple Mail, iOS,
 *  Outlook and most others use it. The [data-ogsc]/[data-ogsb] selectors are how Outlook.com marks dark mode. */
const DARK_CSS = `:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (prefers-color-scheme:dark){
.bs-page{background:#061326!important}
.bs-card{background:#0e2444!important;border-color:#1d314d!important}
.bs-ink{color:#f5f2e8!important}
.bs-body{color:#e8edf4!important}
.bs-muted{color:#8b9bb3!important}
.bs-soft{background:#0d3227!important}
.bs-link{color:#4fd1a5!important}
}
[data-ogsb] .bs-page{background:#061326!important}
[data-ogsb] .bs-card{background:#0e2444!important}
[data-ogsb] .bs-soft{background:#0d3227!important}
[data-ogsc] .bs-ink{color:#f5f2e8!important}
[data-ogsc] .bs-body{color:#e8edf4!important}
[data-ogsc] .bs-muted{color:#8b9bb3!important}
[data-ogsc] .bs-link{color:#4fd1a5!important}`;
const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const p = (lines: string[]) =>
  `<p class="bs-body" style="margin:0 0 16px;font:400 16px/1.65 ${FONT};color:${BODY}">${lines.map(esc).join('<br>')}</p>`;

function renderAfterBlock(lines: string[]): string {
  const hasBullets = lines.some((l) => l.startsWith('- '));
  if (!hasBullets) {
    return `<p class="bs-muted" style="margin:18px 0 0;font:400 14px/1.6 ${FONT};color:${MUTED}">${lines.map(esc).join('<br>')}</p>`;
  }
  const parts: string[] = [];
  const listItems: string[] = [];
  const flushList = () => {
    if (listItems.length) {
      parts.push(
        `<ul class="bs-body" style="margin:8px 0 10px;padding:0 0 0 18px;font:400 14px/1.6 ${FONT};color:${BODY}">${listItems.join('')}</ul>`,
      );
      listItems.length = 0;
    }
  };
  for (const line of lines) {
    const bm = BULLET_LINE.exec(line);
    if (bm) {
      listItems.push(
        `<li style="margin:0 0 6px"><strong class="bs-ink" style="color:${INK}">${esc(bm[1]!)}</strong> — ${esc(bm[2]!)}</li>`,
      );
    } else if (line.startsWith('- ')) {
      listItems.push(`<li style="margin:0 0 6px">${esc(line.slice(2))}</li>`);
    } else {
      flushList();
      const isHeading = parts.length === 0;
      parts.push(
        isHeading
          ? `<div class="bs-ink" style="margin:0 0 6px;font:700 15px/1.4 ${FONT};color:${INK}">${esc(line)}</div>`
          : `<div class="bs-muted" style="margin:4px 0 0;font:400 12px/1.5 ${FONT};color:${MUTED}">${esc(line)}</div>`,
      );
    }
  }
  flushList();
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0"><tr><td class="bs-soft" style="background:${GREEN_SOFT};border-radius:12px;padding:16px 18px">${parts.join('')}</td></tr></table>`;
}

function button(href: string, label: string): string {
  const h = esc(href);
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 14px"><tr><td align="center" bgcolor="${GREEN}" style="border-radius:12px"><a href="${h}" style="display:inline-block;padding:15px 34px;font:600 16px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:12px">${esc(label)}</a></td></tr></table><p class="bs-muted" style="margin:0;font:400 12px/1.6 ${FONT};color:${MUTED}">If the button doesn’t work, copy and paste this link into your browser:<br><a class="bs-link" href="${h}" style="color:${GREEN};word-break:break-all">${h}</a></p>`;
}

function header(logoUrl: string | undefined): string {
  const mark = logoUrl
    ? `<img src="${esc(logoUrl)}" alt="Barakah Suite" width="44" height="44" style="display:block;width:44px;height:44px;border:0;outline:none;border-radius:12px">`
    : `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" width="44" height="44" bgcolor="${GREEN}" style="width:44px;height:44px;border-radius:12px;font:700 20px/44px ${FONT};color:#ffffff">B</td></tr></table>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px"><tr><td style="vertical-align:middle">${mark}</td><td class="bs-ink" style="vertical-align:middle;padding-left:12px;font:700 19px/1.2 ${FONT};color:${INK}">Barakah <span class="bs-muted" style="font-weight:400;color:${MUTED}">Suite</span></td></tr></table>`;
}

export function renderEmailHtml(
  msg: Pick<EmailMessage, 'kind' | 'subject' | 'text' | 'brand'>,
  appUrl?: string,
  businessEmail?: string,
): string {
  const base = appUrl?.replace(/\/$/, '');
  const logoUrl = base ? `${base}/icon-192.png` : undefined;
  const bizMail = businessEmail?.trim() || DEFAULT_BUSINESS_EMAIL;
  const look = LOOK[msg.kind];
  const before: string[] = [];
  const after: string[] = [];
  let link: string | null = null;
  for (const para of msg.text.split(/\n{2,}/)) {
    const lines = para
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    let run: string[] = [];
    const flush = () => {
      if (run.length)
        (link === null ? before : after).push(link === null ? p(run) : renderAfterBlock(run));
      run = [];
    };
    for (const [i, line] of lines.entries()) {
      const next = lines[i + 1];
      const only: RegExpExecArray | null = link === null ? URL_ONLY.exec(line) : null;
      const labelled: RegExpExecArray | null = link === null ? LABEL_URL.exec(line) : null;
      if (only) {
        flush();
        link = only[1]!;
      } else if (labelled?.[1]) {
        // "Open it: https://..." keeps its words only if they say more than a lead-in to the button
        flush();
        link = labelled[2]!;
      } else if (next && URL_ONLY.test(next) && link === null && /:$/.test(line)) {
        // "Accept here:" above a link is only a lead-in to the button
      } else run.push(line);
    }
    flush();
  }
  const headline =
    msg.kind === 'document_share' && /^reminder/i.test(msg.subject)
      ? 'A friendly reminder'
      : look.headline || msg.subject;
  const who = msg.brand?.name ?? '';
  const preheader = msg.text.split('\n').find((l) => l.trim() && !/^hello/i.test(l)) ?? msg.subject;
  const mailHtml = `<a class="bs-link" href="mailto:${esc(bizMail)}" style="color:${GREEN};text-decoration:none">${esc(bizMail)}</a>`;
  const footer = [
    `Barakah Suite · The Ethical Finance Engine for MSMEs · ${mailHtml}`,
    look.security ? 'If you weren’t expecting this email, you can safely ignore it.' : '',
    msg.brand ? `Sent on behalf of ${esc(who)}.` : '',
  ]
    .filter(Boolean)
    .join('<br>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(msg.subject)}</title><style>${DARK_CSS}</style></head><body class="bs-page" style="margin:0;padding:0;background:${PAGE}"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(preheader)}</div><table class="bs-page" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE}"><tr><td align="center" style="padding:32px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td style="padding:0 4px">${header(logoUrl)}</td></tr><tr><td class="bs-card" style="background:${CARD};border:1px solid ${LINE};border-top:4px solid ${GREEN};border-radius:16px;padding:36px 32px">${base ? `<img src="${esc(base)}/email/${msg.kind}.png" alt="" width="52" height="52" style="display:block;width:52px;height:52px;border:0;margin:0 0 20px">` : ''}<h1 class="bs-ink" style="margin:0 0 18px;font:700 24px/1.3 ${FONT};color:${INK}">${esc(headline)}</h1>${before.join('')}${link ? button(link, look.button) : ''}${after.join('')}</td></tr><tr><td class="bs-muted" style="padding:20px 8px 0;font:400 12px/1.7 ${FONT};color:${MUTED};text-align:center">${footer}</td></tr></table></td></tr></table></body></html>`;
}
