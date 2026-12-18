-- 0116_blog_seo_and_growth.sql
-- Upgrades Blog CMS with:
--   * Image SEO alt text, E-E-A-T author profile fields, Key Takeaways (TL;DR), FAQPage JSON-LD items
--   * Bilingual English/Hausa (en/ha) support with translation_slug for hreflang
--   * Scheduled publishing (status = 'scheduled' + scheduled_at)
--   * Blog conversion analytics (cta_clicks_count, leads_count)
--   * Direct blog image media storage (blog_media)
--   * Newsletter / digest subscribers (blog_subscribers)
--   * Blog -> Sales CRM lead attribution ('blog' source in admin_sales_leads)

ALTER TABLE blog_posts
  ADD COLUMN IF NOT EXISTS cover_image_alt     TEXT,
  ADD COLUMN IF NOT EXISTS author_bio          TEXT,
  ADD COLUMN IF NOT EXISTS author_avatar_url   TEXT,
  ADD COLUMN IF NOT EXISTS author_linkedin_url TEXT,
  ADD COLUMN IF NOT EXISTS key_takeaways       TEXT[]      NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS faqs                JSONB       NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS locale              TEXT        NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS translation_slug    TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cta_clicks_count    INTEGER     NOT NULL DEFAULT 0 CHECK (cta_clicks_count >= 0),
  ADD COLUMN IF NOT EXISTS leads_count         INTEGER     NOT NULL DEFAULT 0 CHECK (leads_count >= 0);

-- Allow 'scheduled' in blog_posts.status and 'en'/'ha' in locale
ALTER TABLE blog_posts DROP CONSTRAINT IF EXISTS blog_posts_status_check;
ALTER TABLE blog_posts
  ADD CONSTRAINT blog_posts_status_check
  CHECK (status IN ('draft', 'scheduled', 'published', 'archived'));

ALTER TABLE blog_posts DROP CONSTRAINT IF EXISTS blog_posts_locale_check;
ALTER TABLE blog_posts
  ADD CONSTRAINT blog_posts_locale_check
  CHECK (locale IN ('en', 'ha'));

CREATE INDEX IF NOT EXISTS blog_posts_scheduled_idx
  ON blog_posts (scheduled_at)
  WHERE status = 'scheduled';

CREATE INDEX IF NOT EXISTS blog_posts_locale_status_idx
  ON blog_posts (locale, status, featured DESC, published_at DESC);

-- Direct blog media uploads (images stored safely and served via /public/blog/media/:id)
CREATE TABLE IF NOT EXISTS blog_media (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  filename    TEXT        NOT NULL,
  mime_type   TEXT        NOT NULL
    CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes  INTEGER     NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 4194304),
  alt_text    TEXT,
  data_bytea  BYTEA       NOT NULL,
  uploaded_by UUID        REFERENCES platform_users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS blog_media_created_idx ON blog_media (created_at DESC);

-- Newsletter / weekly digest subscribers captured from blog pages
CREATE TABLE IF NOT EXISTS blog_subscribers (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email       TEXT        NOT NULL UNIQUE,
  name        TEXT,
  locale      TEXT        NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ha')),
  source_slug TEXT,
  status      TEXT        NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'unsubscribed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS blog_subscribers_status_idx
  ON blog_subscribers (status, created_at DESC);

-- Allow 'blog' as a lead source in Admin Sales CRM
ALTER TABLE admin_sales_leads DROP CONSTRAINT IF EXISTS admin_sales_leads_source_check;
ALTER TABLE admin_sales_leads
  ADD CONSTRAINT admin_sales_leads_source_check
  CHECK (source IN ('inbound', 'outbound', 'referral', 'demo_request', 'event', 'blog', 'other'));

GRANT SELECT, INSERT, UPDATE, DELETE ON blog_media TO barakah_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON blog_subscribers TO barakah_platform;

-- Enrich the 2 seeded starter posts with Key Takeaways, FAQs, E-E-A-T author bio,
-- structured comparison tables, internal links, and embedded interactive calculators.
UPDATE blog_posts
   SET author_bio = 'Our Ethical Finance & MSME Growth team helps Nigerian businesses build audit-ready financial records for Shariah-compliant working capital and asset financing.',
       key_takeaways = ARRAY[
         'Most MSME financing applications fail due to unverifiable records rather than weak sales.',
         'Weekly bank reconciliation and separating owner drawings from business cash are the fastest credibility wins.',
         'Use the interactive Murabahah calculator below to estimate ethical cost-plus repayment schedules before applying.'
       ],
       faqs = '[
         {"question": "What documents do Halal financiers ask Nigerian MSMEs for?", "answer": "Most non-interest banks and ethical financiers request 6 to 12 months of reconciled bank statements, a Profit & Loss statement, a Balance Sheet, customer/supplier ledgers, and CAC registration documents."},
         {"question": "How is Murabahah different from a conventional interest loan?", "answer": "In Murabahah, the financier purchases the asset or inventory and sells it to your business at an agreed cost plus a transparent, fixed markup — with zero compounding interest."},
         {"question": "How long does it take to become finance-ready on Barakah Suite?", "answer": "Businesses that record daily sales, bills, and weekly bank reconciliations typically build a verifiable financial trail within 90 days."}
       ]'::jsonb,
       content_md = CASE
         WHEN content_md NOT LIKE '%[[calculator:murabaha]]%' THEN
           content_md || E'\n\n## Conventional Loan vs. Murabahah Financing\n\n| Feature | Conventional Interest Loan | Halal Murabahah Facility |\n| --- | --- | --- |\n| Structure | Cash lent at compounding interest | Asset/inventory bought and resold at agreed markup |\n| Repayment certainty | Floating rates can increase cost | Fixed total price agreed upfront |\n| Record requirement | Collateral-heavy | Clean sales, inventory, and cash-flow records |\n\n## Estimate Your Murabahah Repayment\n\n[[calculator:murabaha]]\n\nReady to organise your accounts? Explore [Barakah Suite features](/features) or [request a guided demo](/contact) with our team.'
         ELSE content_md
       END
 WHERE slug = 'how-nigerian-msmes-build-financial-credibility-for-halal-financing'
   AND array_length(key_takeaways, 1) IS NULL;

UPDATE blog_posts
   SET author_bio = 'Our Zakah & Waqf Advisory team works with Islamic foundations, charities, and endowments to implement ring-fenced fund accounting and four-eyes disbursement governance.',
       key_takeaways = ARRAY[
         'Zakah, Waqf, and Sadaqah must be ring-fenced in separate funds so restricted obligations are never commingled.',
         'Four-eyes approval separates the officer preparing a disbursement from the trustee authorising payment.',
         'Use the interactive Zakah calculator below to check Nisab thresholds and estimate annual Zakah due.'
       ],
       faqs = '[
         {"question": "Why can''t an Islamic foundation use a single general bank ledger for Zakah and Sadaqah?", "answer": "Zakah is strictly restricted to the eight Asnaf categories defined in the Quran, whereas Sadaqah and administrative funds have broader uses. Ring-fenced fund accounting guarantees full Shariah and trustee compliance."},
         {"question": "What is four-eyes disbursement control?", "answer": "Four-eyes control means one staff member records and prepares a beneficiary disbursement while a separate authorised trustee or director reviews and approves it before funds are released."},
         {"question": "Can Barakah Suite manage HR and Payroll for foundation staff too?", "answer": "Yes. The Zakah & Waqf plan includes HR and Payroll alongside Donors, Zakah Fund, Waqf Fund, Appeals, and Beneficiaries so operational costs remain cleanly separated from restricted funds."}
       ]'::jsonb,
       content_md = CASE
         WHEN content_md NOT LIKE '%[[calculator:zakah]]%' THEN
           content_md || E'\n\n## Restricted Fund Governance Matrix\n\n| Fund Type | Primary Purpose | Principal Preserved? | Typical Approval |\n| --- | --- | --- | --- |\n| Zakah Fund | Eight eligible Asnaf categories | Distributed in full | Welfare Officer + Trustee |\n| Waqf Endowment | Long-term community benefit | Yes (principal preserved) | Waqf Committee + Trustee |\n| Sadaqah / General | Welfare & operational support | Spent per donor intent | Programme Lead + Finance |\n\n## Interactive Zakah Estimator\n\n[[calculator:zakah]]\n\nSee how foundations run transparent appeals and disbursements on our [pricing page](/pricing) or [book a demo](/contact).'
         ELSE content_md
       END
 WHERE slug = 'practical-guide-to-zakah-and-waqf-fund-accounting-for-foundations'
   AND array_length(key_takeaways, 1) IS NULL;
