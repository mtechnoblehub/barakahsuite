-- 0115_blog_cms.sql
-- SEO-focused Blog CMS managed from Admin Console and rendered publicly on apps/site.

CREATE TABLE IF NOT EXISTS blog_posts (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                 TEXT        NOT NULL UNIQUE,
  title                TEXT        NOT NULL,
  subtitle             TEXT,
  excerpt              TEXT        NOT NULL,
  content_md           TEXT        NOT NULL,
  category             TEXT        NOT NULL DEFAULT 'MSME Growth',
  tags                 TEXT[]      NOT NULL DEFAULT '{}',
  cover_image_url      TEXT,
  author_name          TEXT        NOT NULL,
  author_role          TEXT,
  author_id            UUID        REFERENCES platform_users(id) ON DELETE SET NULL,
  reading_time_minutes INTEGER     NOT NULL DEFAULT 3 CHECK (reading_time_minutes >= 1),
  status               TEXT        NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'published', 'archived')),
  featured             BOOLEAN     NOT NULL DEFAULT false,
  seo_title            TEXT,
  seo_description      TEXT,
  seo_keywords         TEXT[]      NOT NULL DEFAULT '{}',
  canonical_url        TEXT,
  views_count          INTEGER     NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  likes_count          INTEGER     NOT NULL DEFAULT 0 CHECK (likes_count >= 0),
  published_at         TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS blog_posts_published_idx
  ON blog_posts (status, featured DESC, published_at DESC);
CREATE INDEX IF NOT EXISTS blog_posts_category_idx
  ON blog_posts (category, published_at DESC)
  WHERE status = 'published';

CREATE TABLE IF NOT EXISTS blog_comments (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id      UUID        NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  author_name  TEXT        NOT NULL,
  author_email TEXT,
  body         TEXT        NOT NULL,
  status       TEXT        NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'hidden')),
  moderated_by UUID        REFERENCES platform_users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS blog_comments_post_status_idx
  ON blog_comments (post_id, status, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON blog_posts TO barakah_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON blog_comments TO barakah_platform;

-- Seed 2 comprehensive, SEO-optimized starter articles (idempotent by slug)
INSERT INTO blog_posts (
  slug, title, subtitle, excerpt, content_md, category, tags,
  author_name, author_role, reading_time_minutes, status, featured,
  seo_title, seo_description, seo_keywords, published_at
)
SELECT
  'how-nigerian-msmes-build-financial-credibility-for-halal-financing',
  'How Nigerian MSMEs Build Financial Credibility for Halal Business Financing',
  'A practical playbook for moving from notebooks and spreadsheets to finance-ready ethical records.',
  'Most growing businesses are declined for financing not because they lack sales, but because their financial records cannot be verified. Learn the five habits that make an MSME finance-ready.',
  E'## Why Good Businesses Still Struggle to Access Ethical Financing\n\nAcross Nigeria, thousands of profitable retailers, wholesalers, schools, clinics, and agribusinesses generate steady cash flow every week — yet struggle when they apply for Murabahah, Ijarah, or working-capital financing.\n\nThe bottleneck is rarely ambition or revenue. Financial institutions must verify **consistent bookkeeping, reconciled bank accounts, clear cash-flow history, and clean supplier/customer ledgers** before approving any facility.\n\n> Qualification to apply for financing does not guarantee approval — but clean, verifiable records dramatically strengthen every application.\n\n## The 5 Pillars of Finance-Readiness\n\n### 1. Record Every Sale and Expense Daily\nWaiting until month-end to reconstruct receipts from WhatsApp chats and paper notebooks leads to missing numbers and understated profit. Use a daily invoicing and Quick Sale workflow so every transaction posts automatically to your ledger.\n\n### 2. Reconcile Your Bank Accounts Weekly\nUnreconciled bank statements are one of the fastest ways to delay a credit review. Match your bank inflows and outflows against recorded customer receipts and supplier bills every week.\n\n### 3. Separate Owner Drawings from Business Cash\nMixing personal spending with business cash makes true profitability impossible to prove. Pay yourself a documented salary through Payroll or record owner drawings cleanly in your chart of accounts.\n\n### 4. Track Inventory and Receivables Accurately\nKnowing exactly what is in your warehouse and who owes you (and for how long) protects your cash conversion cycle and demonstrates operational discipline.\n\n### 5. Monitor Your Finance-Readiness Score\nWith Barakah Suite''s Halal Finance & Readiness engine, your daily operations automatically feed into structured financial statements — Profit & Loss, Balance Sheet, and Cash Flow — ready to share with partner institutions on your terms.\n\n## Next Steps for Your Business\n\nStart small: bring your bank account, customer list, and daily sales into one system this week. Within 90 days, you will have the clean financial trail every ethical financier looks for.',
  'Ethical Finance',
  ARRAY['Halal Finance', 'MSME Nigeria', 'Murabahah', 'Bookkeeping', 'Finance Readiness'],
  'Barakah Suite Editorial',
  'Ethical Finance & MSME Growth Team',
  4,
  'published',
  true,
  'How Nigerian MSMEs Build Financial Credibility for Halal Financing',
  'Learn the 5 bookkeeping and cash-flow habits that help Nigerian MSMEs become finance-ready for ethical Halal business financing like Murabahah and Ijarah.',
  ARRAY['halal business financing Nigeria', 'MSME bookkeeping Nigeria', 'Murabahah financing', 'ethical finance ERP', 'Barakah Suite'],
  now() - interval '2 days'
WHERE NOT EXISTS (
  SELECT 1 FROM blog_posts WHERE slug = 'how-nigerian-msmes-build-financial-credibility-for-halal-financing'
);

INSERT INTO blog_posts (
  slug, title, subtitle, excerpt, content_md, category, tags,
  author_name, author_role, reading_time_minutes, status, featured,
  seo_title, seo_description, seo_keywords, published_at
)
SELECT
  'practical-guide-to-zakah-and-waqf-fund-accounting-for-foundations',
  'A Practical Guide to Zakah & Waqf Fund Accounting for Foundations',
  'How Islamic charities and NGOs keep restricted funds separated, transparent, and trustee-ready.',
  'Managing Zakah, Waqf, and Sadaqah donations requires strict fund ring-fencing, Asnaf eligibility tracking, and four-eyes disbursement controls. Here is how modern foundations stay audit-ready.',
  E'## Why Charities Need Fund Accounting (Not Generic Spreadsheets)\n\nUnlike a trading company where revenue flows into one general pool, Islamic foundations and NGOs manage **restricted funds** with distinct Shariah and legal obligations:\n\n- **Zakah Fund**: Must be ring-fenced and distributed strictly to the eight eligible Asnaf categories.\n- **Waqf Fund**: Principal endowment assets must be preserved while generated income funds approved programmes.\n- **Sadaqah & General Donations**: Can support broader welfare programmes and operational needs as designated by donors.\n\n## Four Controls Every Trusted Foundation Should Run\n\n### 1. Official Donor Receipts for Every Gift\nIssuing sequential, verifiable receipts builds immediate donor confidence and eliminates end-of-year reconciliation headaches.\n\n### 2. Shareable Appeals with Live Progress\nWhen running a Ramadan Food Drive or scholarship appeal, sharing a public link and QR code with live progress and official bank details helps donors give with confidence.\n\n### 3. Four-Eyes Approval on Disbursements\nSeparating the officer who prepares a beneficiary disbursement from the trustee who approves it protects both the foundation''s integrity and its staff.\n\n### 4. Programme-Level Allocation Tracking\nEarmarking fund balances to specific welfare programmes ensures you never accidentally over-commit restricted Zakah or Waqf funds.\n\n## Built Specifically for Zakah & Waqf Organisations\n\nBarakah Suite''s Zakah & Waqf workspace brings donors, restricted funds, Asnaf beneficiaries, four-eyes disbursements, HR, payroll, and trustee-ready reports together in one transparent platform.',
  'Zakah & Waqf',
  ARRAY['Zakah Accounting', 'Waqf Management', 'Islamic Charity', 'NGO Governance'],
  'Barakah Suite Editorial',
  'Zakah & Waqf Advisory Team',
  4,
  'published',
  false,
  'Zakah & Waqf Fund Accounting Guide for Foundations & NGOs',
  'Discover how Islamic charities and NGOs ring-fence Zakah, Waqf, and Sadaqah funds with Asnaf tracking, four-eyes disbursements, and trustee-ready reports.',
  ARRAY['Zakah fund accounting', 'Waqf management software', 'Islamic charity ERP', 'Asnaf distribution tracking', 'NGO accounting Nigeria'],
  now() - interval '1 day'
WHERE NOT EXISTS (
  SELECT 1 FROM blog_posts WHERE slug = 'practical-guide-to-zakah-and-waqf-fund-accounting-for-foundations'
);
