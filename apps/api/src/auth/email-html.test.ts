import { describe, expect, it } from 'vitest';
import { renderEmailHtml } from './email-html.js';

describe('renderEmailHtml', () => {
  it('turns a link on its own line into a button and escapes the text', () => {
    const html = renderEmailHtml({
      kind: 'invitation',
      subject: 'You are invited to <Acme> & Co',
      text: 'Hello <b>there</b>\n\nAccept here:\nhttps://app.example.com/accept-invitation?token=abc&x=1\n\nExpires in 7 days.',
    });
    expect(html).toContain('Accept the invitation');
    expect(html).toContain('href="https://app.example.com/accept-invitation?token=abc&amp;x=1"');
    expect(html).toContain('&lt;b&gt;there&lt;/b&gt;');
    expect(html).toContain('&lt;Acme&gt; &amp; Co');
    expect(html).not.toContain('<b>there</b>');
  });
  it('handles a "Label: link" line', () => {
    const html = renderEmailHtml({
      kind: 'notification',
      subject: 'Approved',
      text: 'Bill approved\n\nOpen it: https://app.example.com/bills/1',
    });
    expect(html).toContain('Open it');
  });
  it('renders the upgraded verify_email template with feature bullets and business email', () => {
    const html = renderEmailHtml(
      {
        kind: 'verify_email',
        subject: 'Confirm your email to explore the upgraded Barakah Suite',
        text: [
          'Hello Yusuf,',
          'We’ve upgraded Barakah Suite so you can do more for Barakah Mart in one place.',
          'https://app.barakahsuite.com/verify-email?token=tok123',
          'Explore the upgraded Barakah Suite\n- Quick Sales — Record walk-in sales and issue itemised receipts.\n- Barakah Amana Index — Check how ready your business is to apply for financing.\nFinancing approval is at the provider’s discretion.',
        ].join('\n\n'),
      },
      'https://app.barakahsuite.com',
      'hello@barakahsuite.com',
    );
    expect(html).toContain('Welcome back to Barakah Suite');
    expect(html).toContain('Confirm my email');
    expect(html).toContain('<ul ');
    expect(html).toContain('Quick Sales');
    expect(html).toContain('Barakah Amana Index');
    expect(html).toContain('mailto:hello@barakahsuite.com');
    expect(html).toContain('If you weren’t expecting this email, you can safely ignore it.');
  });
  it('renders key-value summary cards, dual-tone accent, and tenant attribution for invoice emails', () => {
    const html = renderEmailHtml(
      {
        kind: 'document_share',
        subject: 'Invoice INV-00188 from A Yawuri Nigeria limited',
        brand: { name: 'A Yawuri Nigeria limited' },
        text: [
          'Hello Yusuf,',
          'Invoice number: INV-00188\nDue date: 09 Jan 2027\nAmount due: ₦11,000,000.00',
          'https://app.barakahsuite.com/p/inv/123',
        ].join('\n\n'),
      },
      'https://app.barakahsuite.com',
    );
    expect(html).toContain('INVOICE READY');
    expect(html).toContain('On behalf of A Yawuri Nigeria limited');
    expect(html).toContain('bs-panel');
    expect(html).toContain('bs-amount');
    expect(html).toContain('INV-00188');
    expect(html).toContain('#d4a024');
  });
});
