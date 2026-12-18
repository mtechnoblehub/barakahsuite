-- 0126_terms_per_product.sql
-- The terms staff edit and publish in the Admin Console now cover three products: Funding (as before),
-- Takaful and Investments. Each product has its own draft and its own version in force. A business must
-- accept the version in force, with its privacy section, before it enrols a Takaful policy or applies to
-- invest, and the policy or application records the version it accepted.

ALTER TABLE funding_terms_versions
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'funding'
    CHECK (scope IN ('funding', 'takaful', 'investment'));

DROP INDEX IF EXISTS funding_terms_one_draft_uidx;
DROP INDEX IF EXISTS funding_terms_one_published_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS terms_one_draft_per_scope_uidx
  ON funding_terms_versions (scope) WHERE status = 'draft';
CREATE UNIQUE INDEX IF NOT EXISTS terms_one_published_per_scope_uidx
  ON funding_terms_versions (scope) WHERE status = 'published';

ALTER TABLE takaful_policies
  ADD COLUMN IF NOT EXISTS terms_version text,
  ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
ALTER TABLE investment_applications
  ADD COLUMN IF NOT EXISTS terms_version text,
  ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;

-- First versions, for staff to revise from the Admin Console.
INSERT INTO funding_terms_versions (scope, version, status, title, lead, body, change_note, published_at)
SELECT 'takaful', 'takaful-2026.12-v1', 'published', 'Takaful Terms and Privacy Notice',
  'What applies when your business enrols a Takaful policy through Barakah Suite, and how we handle your information.',
  $terms$## 1. About these terms

These terms apply when your business uses Barakah Suite to enrol a Takaful policy with a licensed Takaful operator. They sit alongside the terms you accepted when you opened your Barakah Suite account.

## 2. Barakah Suite is not the operator

Your cover is provided by the Takaful operator you choose, under that operator's own policy wording. Barakah Suite records your request and passes it on. Claims, contributions and cover decisions are between your business and the operator.

## 3. Accuracy of what you tell us

The details you give (what you want to cover, its cost, and any description) must be true and complete. Wrong or missing details can make the cover invalid.

## 4. Privacy

To arrange your cover we share your business name, contact details and the details of this policy request with the operator you chose. We do not sell your information. We keep the record of this request for as long as the law and your account require, and you can ask us what we hold about your business at any time.

## 5. Questions

Contact Barakah Suite support from the Help menu in the app.$terms$,
  'First version', now()
WHERE NOT EXISTS (SELECT 1 FROM funding_terms_versions WHERE scope = 'takaful');

INSERT INTO funding_terms_versions (scope, version, status, title, lead, body, change_note, published_at)
SELECT 'investment', 'investment-2026.12-v1', 'published', 'Investment Terms and Privacy Notice',
  'What applies when your business applies to invest through Barakah Suite, and how we handle your information.',
  $terms$## 1. About these terms

These terms apply when your business applies to invest in a Shari'ah-compliant opportunity, or asks an ethical investment provider to contact you, through Barakah Suite.

## 2. Investment risk

The value of an investment can go down as well as up, and you may get back less than you put in. Returns shown are indicative, not promised. Barakah Suite does not give investment advice: take independent advice if you are unsure.

## 3. Barakah Suite is not the issuer

Each opportunity is offered by its issuer or provider, under its own documents. Barakah Suite reviews applications and passes them on, but does not guarantee any investment.

## 4. Privacy

To process your application we share your business name, contact details, the amount and the opportunity you chose with the issuer or provider. We do not sell your information. We keep the record of your application for as long as the law and your account require, and you can ask us what we hold about your business at any time.

## 5. Questions

Contact Barakah Suite support from the Help menu in the app.$terms$,
  'First version', now()
WHERE NOT EXISTS (SELECT 1 FROM funding_terms_versions WHERE scope = 'investment');

ALTER TABLE investment_referrals
  ADD COLUMN IF NOT EXISTS terms_version text,
  ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz;
