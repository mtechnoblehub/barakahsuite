import { buttonClass } from '@barakah/ui';
import Link from 'next/link';
import { AppLink } from '@/components/app-link';

export function BlogCtaBanner() {
  return (
    <section className="blog-cta-banner" aria-label="Try Barakah Suite">
      <div>
        <h2>Ready to build finance-ready business records?</h2>
        <p>Accounting, banking, inventory, HR, payroll and halal finance in one trusted system.</p>
      </div>
      <div className="blog-cta-banner-actions">
        <AppLink className={buttonClass('accent')} path="/signup">
          Start your 14-day free trial
        </AppLink>
        <Link className={buttonClass('light')} href="/contact">
          Book a demo
        </Link>
      </div>
    </section>
  );
}
