import type { EmailMessage } from './email-sender.js';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type Kind = EmailMessage['kind'];

const LOOK: Record<Kind, { button: string; headline: string; badge: string; security: boolean }> = {
  verify_email: {
    button: 'Confirm my email',
    headline: 'Welcome back to Barakah Suite',
    badge: 'WELCOME',
    security: true,
  },
  reset_password: {
    button: 'Choose a new password',
    headline: 'Reset your password',
    badge: 'SECURITY',
    security: true,
  },
  invitation: {
    button: 'Accept the invitation',
    headline: 'You are invited',
    badge: 'INVITATION',
    security: true,
  },
  document_share: {
    button: 'View the invoice',
    headline: 'Your invoice is ready',
    badge: 'INVOICE READY',
    security: false,
  },
  notification: {
    button: 'Open it',
    headline: '',
    badge: 'NOTIFICATION',
    security: false,
  },
};

const URL_ONLY = /^(https?:\/\/\S+)$/;
const LABEL_URL = /^(.*?):?\s*(https?:\/\/\S+)$/;
const BULLET_LINE = /^-\s+(.+?)\s+[—–-]\s+(.+)$/;
const KV_LINE = /^([A-Za-z][A-Za-z0-9 #/()-]{1,28}):\s+(.+)$/;
const AMOUNT_KEY = /\b(amount|total|balance|due|paid)\b/i;
const GREETING_LINE = /^(hello|hi|dear|assalamu)\b/i;
const DEFAULT_BUSINESS_EMAIL = 'support@barakahsuite.com';

// The brand (packages/ui/src/styles/tokens.css). Mail apps ignore stylesheets, so the light look is written inline and
// the dark look comes from DARK_CSS below, for the apps that honour prefers-color-scheme.
const GREEN = '#107050'; // Barakah Green
const GREEN_SOFT = '#eaf6f1';
const GREEN_BORDER = '#cde7dc';
const GOLD = '#d4a024'; // Barakah Gold
const INK = '#0a1f3c'; // headings: Barakah Blue
const BODY = '#2a3342';
const MUTED = '#647082';
const LINE = '#e5dfd1';
const DIVIDER = '#efeae0';
const PAGE = '#f5f2e8'; // Barakah Beige
const CARD = '#ffffff';
const FOOTER_BG = '#fbfaf6';
const PANEL_BG = '#f9f7f2';
const LINKBOX_BG = '#f6f4ee';
const SECURITY_BG = '#f4f7fb';
const SECURITY_BORDER = '#dce5f0';

/** The app's own dark theme (09-dark.css). Gmail's apps darken mail their own way and ignore this; Apple Mail, iOS,
 *  Outlook and most others use it. The [data-ogsc]/[data-ogsb] selectors are how Outlook.com marks dark mode. */
const DARK_CSS = `:root{color-scheme:light dark;supported-color-schemes:light dark}
@media (prefers-color-scheme:dark){
.bs-page{background:#061326!important}
.bs-card{background:#0e2444!important;border-color:#1d3557!important}
.bs-footer-bg{background:#0b1d38!important;border-color:#1a304f!important}
.bs-panel{background:#0a1b34!important;border-color:#1d3557!important}
.bs-divider{border-color:#1a304f!important}
.bs-linkbox{background:#08162c!important}
.bs-security{background:#0b1c36!important;border-color:#1c3456!important}
.bs-badge{background:#0d3227!important;color:#4fd1a5!important;border-color:#185440!important}
.bs-ink{color:#f5f2e8!important}
.bs-body{color:#dbe4f0!important}
.bs-muted{color:#8ea1bc!important}
.bs-soft{background:#0d3227!important;border-color:#185440!important}
.bs-link,.bs-amount{color:#4fd1a5!important}
}
[data-ogsb] .bs-page{background:#061326!important}
[data-ogsb] .bs-card{background:#0e2444!important}
[data-ogsb] .bs-footer-bg{background:#0b1d38!important}
[data-ogsb] .bs-panel{background:#0a1b34!important}
[data-ogsb] .bs-linkbox{background:#08162c!important}
[data-ogsb] .bs-security{background:#0b1c36!important}
[data-ogsb] .bs-badge{background:#0d3227!important}
[data-ogsb] .bs-soft{background:#0d3227!important}
[data-ogsc] .bs-ink{color:#f5f2e8!important}
[data-ogsc] .bs-body{color:#dbe4f0!important}
[data-ogsc] .bs-muted{color:#8ea1bc!important}
[data-ogsc] .bs-badge{color:#4fd1a5!important}
[data-ogsc] .bs-link,[data-ogsc] .bs-amount{color:#4fd1a5!important}`;

const FONT = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono',monospace";

function renderBeforeBlock(lines: string[], isFirst: boolean): string {
  // Structured key-value summary card when a paragraph consists of 2+ "Label: Value" lines
  if (lines.length >= 2 && lines.every((l) => KV_LINE.test(l) && !URL_ONLY.test(l))) {
    const rows = lines
      .map((line, idx) => {
        const m = KV_LINE.exec(line)!;
        const label = m[1]!.trim();
        const value = m[2]!.trim();
        const strong = AMOUNT_KEY.test(label);
        const padTop = idx === 0 ? '14px' : '10px';
        const padBot = idx === lines.length - 1 ? '14px' : '10px';
        const borderTop = idx > 0 ? `border-top:1px solid ${DIVIDER};` : '';
        return `<tr><td class="bs-muted bs-divider" style="padding:${padTop} 16px ${padBot};font:500 13px/1.4 ${FONT};color:${MUTED};${borderTop}">${esc(label)}</td><td align="right" class="${strong ? 'bs-amount' : 'bs-ink'} bs-divider" style="padding:${padTop} 16px ${padBot};font:${strong ? '700 16px' : '600 13.5px'}/1.4 ${FONT};color:${strong ? GREEN : INK};${borderTop}">${esc(value)}</td></tr>`;
      })
      .join('');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bs-panel" style="margin:20px 0;background:${PANEL_BG};border:1px solid ${LINE};border-radius:12px"><tbody>${rows}</tbody></table>`;
  }
  if (isFirst && lines.length === 1 && GREETING_LINE.test(lines[0]!)) {
    return `<p class="bs-ink" style="margin:0 0 12px;font:600 15px/1.6 ${FONT};color:${INK}">${esc(lines[0]!)}</p>`;
  }
  return `<p class="bs-body" style="margin:0 0 14px;font:400 15px/1.65 ${FONT};color:${BODY}">${lines.map(esc).join('<br>')}</p>`;
}

function renderAfterBlock(lines: string[], isSecurity: boolean): string {
  const hasBullets = lines.some((l) => l.startsWith('- '));
  if (!hasBullets) {
    if (isSecurity) {
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bs-security" style="margin:22px 0 0;background:${SECURITY_BG};border:1px solid ${SECURITY_BORDER};border-radius:10px"><tr><td class="bs-muted" style="padding:12px 16px;font:400 12.5px/1.55 ${FONT};color:${MUTED}">${lines.map(esc).join('<br>')}</td></tr></table>`;
    }
    return `<p class="bs-muted" style="margin:18px 0 0;font:400 13.5px/1.6 ${FONT};color:${MUTED}">${lines.map(esc).join('<br>')}</p>`;
  }
  const parts: string[] = [];
  const listItems: string[] = [];
  const flushList = () => {
    if (listItems.length) {
      parts.push(
        `<ul class="bs-body" style="margin:8px 0 10px;padding:0 0 0 18px;font:400 13.5px/1.6 ${FONT};color:${BODY}">${listItems.join('')}</ul>`,
      );
      listItems.length = 0;
    }
  };
  for (const line of lines) {
    const bm = BULLET_LINE.exec(line);
    if (bm) {
      listItems.push(
        `<li style="margin:0 0 8px"><strong class="bs-ink" style="color:${INK}">${esc(bm[1]!)}</strong> — ${esc(bm[2]!)}</li>`,
      );
    } else if (line.startsWith('- ')) {
      listItems.push(`<li style="margin:0 0 8px">${esc(line.slice(2))}</li>`);
    } else {
      flushList();
      const isHeading = parts.length === 0;
      parts.push(
        isHeading
          ? `<div class="bs-link" style="margin:0 0 8px;font:700 12.5px/1.3 ${FONT};letter-spacing:0.04em;text-transform:uppercase;color:${GREEN}">${esc(line)}</div>`
          : `<div class="bs-muted" style="margin:6px 0 0;font:400 12px/1.5 ${FONT};color:${MUTED}">${esc(line)}</div>`,
      );
    }
  }
  flushList();
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0"><tr><td class="bs-soft" style="background:${GREEN_SOFT};border:1px solid ${GREEN_BORDER};border-radius:12px;padding:18px 20px">${parts.join('')}</td></tr></table>`;
}

function button(href: string, label: string): string {
  const h = esc(href);
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 16px"><tr><td align="center" bgcolor="${GREEN}" style="border-radius:11px"><a href="${h}" style="display:inline-block;padding:14px 30px;font:600 15px/1.1 ${FONT};color:#ffffff;text-decoration:none;border-radius:11px">${esc(label)} &rarr;</a></td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bs-linkbox" style="margin:0;background:${LINKBOX_BG};border-radius:8px"><tr><td class="bs-muted" style="padding:10px 12px;font:400 11.5px/1.55 ${FONT};color:${MUTED}">If the button doesn’t work, copy and paste this link into your browser:<br><a class="bs-link" href="${h}" style="color:${GREEN};word-break:break-all;font-family:${MONO};font-size:11px;text-decoration:none">${h}</a></td></tr></table>`;
}

function header(logoUrl: string | undefined, brandName: string, badge: string): string {
  const mark = logoUrl
    ? `<img src="${esc(logoUrl)}" alt="Barakah Suite" width="36" height="36" style="display:block;width:36px;height:36px;border:0;outline:none;border-radius:10px">`
    : `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" width="36" height="36" bgcolor="${GREEN}" style="width:36px;height:36px;border-radius:10px;font:700 18px/36px ${FONT};color:#ffffff">B</td></tr></table>`;
  const sub = brandName
    ? `<div class="bs-muted" style="font:500 11.5px/1.3 ${FONT};color:${MUTED}">On behalf of ${esc(brandName)}</div>`
    : '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px"><tr><td style="vertical-align:middle"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="vertical-align:middle">${mark}</td><td style="vertical-align:middle;padding-left:10px"><div class="bs-ink" style="font:700 16px/1.15 ${FONT};color:${INK};letter-spacing:-0.01em">Barakah <span class="bs-muted" style="font-weight:400;color:${MUTED}">Suite</span></div>${sub}</td></tr></table></td><td align="right" style="vertical-align:middle"><span class="bs-badge" style="display:inline-block;padding:4px 10px;border-radius:999px;background:${GREEN_SOFT};color:${GREEN};font:700 10.5px/1.2 ${FONT};letter-spacing:0.06em">${esc(badge)}</span></td></tr></table>`;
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
      if (run.length) {
        if (link === null) before.push(renderBeforeBlock(run, before.length === 0));
        else after.push(renderAfterBlock(run, look.security));
      }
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
  const isReminder = msg.kind === 'document_share' && /^reminder/i.test(msg.subject);
  const headline = isReminder ? 'A friendly reminder' : look.headline || msg.subject;
  const badge = isReminder ? 'PAYMENT REMINDER' : look.badge;
  const who = msg.brand?.name ?? '';
  const preheader = msg.text.split('\n').find((l) => l.trim() && !/^hello/i.test(l)) ?? msg.subject;
  const mailHtml = `<a class="bs-link" href="mailto:${esc(bizMail)}" style="color:${GREEN};text-decoration:none;font-weight:500">${esc(bizMail)}</a>`;
  const footer = [
    `<strong class="bs-ink" style="color:${INK};font-weight:600">Barakah Suite</strong> · The Ethical Finance Engine for MSMEs`,
    msg.brand ? `Sent securely on behalf of ${esc(who)}.` : '',
    look.security ? 'If you weren’t expecting this email, you can safely ignore it.' : '',
  ]
    .filter(Boolean)
    .join('<br>');

  const iconHtml = base
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td align="center" class="bs-badge" style="width:46px;height:46px;border-radius:12px;background:${GREEN_SOFT};border:1px solid ${GREEN_BORDER};padding:6px"><img src="${esc(base)}/email/${msg.kind}.png" alt="" width="32" height="32" style="display:block;width:32px;height:32px;border:0"></td></tr></table>`
    : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(msg.subject)}</title><style>${DARK_CSS}</style></head><body class="bs-page" style="margin:0;padding:0;background:${PAGE}"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(preheader)}</div><table class="bs-page" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE}"><tr><td align="center" style="padding:28px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px"><tr><td style="padding:0 4px">${header(logoUrl, who, badge)}</td></tr><tr><td class="bs-card" style="background:${CARD};border:1px solid ${LINE};border-radius:16px;overflow:hidden"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="72%" height="4" bgcolor="${GREEN}" style="background:${GREEN};height:4px;line-height:4px;font-size:0">&nbsp;</td><td width="28%" height="4" bgcolor="${GOLD}" style="background:${GOLD};height:4px;line-height:4px;font-size:0">&nbsp;</td></tr></table><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:32px 32px 28px">${iconHtml}<h1 class="bs-ink" style="margin:0 0 14px;font:700 24px/1.25 ${FONT};color:${INK};letter-spacing:-0.02em">${esc(headline)}</h1>${before.join('')}${link ? button(link, look.button) : ''}${after.join('')}</td></tr><tr><td class="bs-footer-bg bs-muted" style="padding:14px 32px;background:${FOOTER_BG};border-top:1px solid ${DIVIDER};font:400 12px/1.6 ${FONT};color:${MUTED}">Need help? Contact ${mailHtml}</td></tr></table></td></tr><tr><td class="bs-muted" style="padding:18px 12px 4px;font:400 11.5px/1.7 ${FONT};color:${MUTED};text-align:center">${footer}</td></tr></table></td></tr></table></body></html>`;
}
