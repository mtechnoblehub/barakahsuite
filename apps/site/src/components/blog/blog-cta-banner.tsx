import { buttonClass } from '@barakah/ui';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { AppLink } from '@/components/app-link';

export function BlogCtaBanner() {
  const t = useTranslations('blog.cta');
  return (
    <section className="blog-cta-banner" aria-label={t('bannerLabel')}>
      <div>
        <h2>{t('bannerTitle')}</h2>
        <p>{t('bannerText')}</p>
      </div>
      <div className="blog-cta-banner-actions">
        <AppLink className={buttonClass('accent')} path="/signup">
          {t('trial')}
        </AppLink>
        <Link className={buttonClass('light')} href="/contact">
          {t('demo')}
        </Link>
      </div>
    </section>
  );
}
