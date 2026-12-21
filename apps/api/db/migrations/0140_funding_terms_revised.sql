-- Publish the revised funding terms on the landing page while retaining the wording
-- businesses previously accepted.
UPDATE funding_terms_versions
   SET status = 'superseded'
 WHERE scope = 'funding' AND status = 'published';

WITH next_version AS (
  SELECT
    to_char(now() AT TIME ZONE 'UTC', 'YYYY.MM') || '-v' || (count(*) + 1)::text AS version
    FROM funding_terms_versions
   WHERE scope = 'funding' AND status <> 'draft'
)
INSERT INTO funding_terms_versions
  (scope, version, status, title, lead, body, change_note, published_at)
SELECT
  'funding',
  next_version.version,
  'published',
  'Funding Terms and Conditions',
  'These terms explain what applies when your business prepares or submits a financing application through Barakah Suite.',
  $funding$## 1. What these terms cover

These terms apply when your business uses the Halal Finance area of Barakah Suite to prepare or submit a financing application, including Mudarabah, Musharakah, Murabahah or Qard Hasan. They supplement your Barakah Suite Account Terms and should be read with our [Privacy Notice](/privacy). In these terms, “we” means Barakah Suite.

## 2. Who can apply

By submitting an application, you confirm that you are authorised to act for the business and to provide its records for this purpose. The information and documents you provide must be accurate and complete to the best of your knowledge. Tell us promptly if anything material changes while the application is under review. If the records include personal data about other people, such as employees or customers, provide only what is necessary and ensure you have a lawful basis to disclose it.

## 3. What we access and why {#financial-records}

If you authorise access, designated Barakah Suite staff may review only the records needed to verify your application, assess your business’s financing readiness and refer the application to the financing partner. Depending on the product, this may include:

- Ledger entries, trial balance, income and expenses, and recorded cash and bank balances;
- Invoices, bills, receipts, journal entries and relevant fixed-asset records;
- Payroll summaries where needed, with individual-level details excluded unless necessary and lawfully disclosed;
- Relevant verified KYC information, compliance information and your Barakah Amana Index.

This permission does not give us direct access to your bank accounts or authorise us to move funds. Staff access for funding review is logged in the Barakah Admin Console. We do not use this permission to market to you.

## 4. What we share with financing partners

Before sharing your records, we will tell you which financing partner will receive them and which categories of records are needed. We will share only what is necessary for that partner to assess the application. Where the partner independently decides how to use the information for its own assessment, it is responsible for that processing under its own privacy notice. Any financing agreement is separate from these terms.

## 5. Declining or withdrawing access

You can decline to grant access. This does not affect your ordinary Barakah Suite account, but we may be unable to process the financing application without the necessary records.

You can withdraw permission at any time from the Funding page or by contacting support. Withdrawal stops further access and sharing based on that permission. It does not undo a review or disclosure that lawfully took place before withdrawal. If your application is still under review, withdrawing access may prevent it from progressing. If we have already shared information, we will tell you how to contact the financing partner about its copy. Withdrawal does not delete the original records from your Barakah Suite account.

## 6. Retention and privacy rights

We retain application materials and access logs for the periods set out in our [Privacy Notice](/privacy), then delete or anonymise them unless we have a lawful reason to retain them. Any personal data retained after withdrawal must have a separate lawful basis. Depending on the circumstances, you can request access to or correction of your personal data, request deletion or restriction, object to processing, or complain to the Nigeria Data Protection Commission.

## 7. No guarantee of funding

The Barakah Amana Index is a financing-readiness indicator. A qualifying score, the ability to apply or a referral does not guarantee funding. The financing partner makes its own decision and determines any terms it offers. These terms do not create a financing agreement or limit your rights under applicable law.

## 8. Questions and privacy requests

Email [support@barakahsuite.com](mailto:support@barakahsuite.com) or use [Contact Us](/contact).$funding$,
  'Revised terms covering application access, partner sharing, withdrawal and privacy rights.',
  now()
FROM next_version
WHERE NOT EXISTS (
  SELECT 1 FROM funding_terms_versions
   WHERE scope = 'funding' AND status = 'published'
);
