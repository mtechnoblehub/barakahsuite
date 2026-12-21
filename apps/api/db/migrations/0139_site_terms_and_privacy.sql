-- The website's Terms of Use and Privacy Policy, shown at /terms and /privacy. Staff edit and publish them in the Admin
-- Console (Terms & privacy) like the Funding, Takaful and Investment terms: a draft, then numbered published versions,
-- each kept so the wording in force on any date can be read again.

ALTER TABLE funding_terms_versions DROP CONSTRAINT IF EXISTS funding_terms_versions_scope_check;
ALTER TABLE funding_terms_versions
  ADD CONSTRAINT funding_terms_versions_scope_check
    CHECK (scope IN ('funding', 'takaful', 'investment', 'terms', 'privacy'));

-- First versions, as supplied by Barakah Suite management (December 2026).
INSERT INTO funding_terms_versions (scope, version, status, title, lead, body, change_note, published_at)
SELECT 'terms', 'terms-2026.12-v1', 'published', 'Terms of Use',
  'The terms that apply when you access or use Barakah Suite.',
  $terms$These Terms of Use govern your access to and use of Barakah Suite, operated by Mtech Noblehub International Ltd. By accessing or using the platform, you agree to be bound by these Terms. If you do not agree, you should not use the platform.

## 1. About Barakah Suite

Barakah Suite is a digital business management platform that provides tools for accounting, HR, payroll, inventory, payments, reporting, virtual accounts, wallets, zakah management, waqf management, and access to selected ethical finance-related opportunities.

## 2. Eligibility

To use Barakah Suite, you must:

- Provide accurate registration information and have the legal authority to use Barakah Suite on behalf of yourself, your business, or your organisation.

Where a business or organisation account is created, the person registering confirms that they are authorised to act on behalf of that business or organisation.

## 3. User Account

When you create an account on Barakah Suite, you are responsible for:

- Maintaining the confidentiality of your login credentials and all activity that occurs under your account

You must notify Barakah Suite immediately if you suspect unauthorised access, data compromise, or suspicious activity.

## 4. Acceptable Use

You agree not to use Barakah Suite for:

- Fraudulent activity
- Money laundering
- False Accounting
- Illegal transactions
- Terrorism Financing
- Misuse of donor or beneficiary data
- Uploading harmful software or malicious code
- Unauthorised access to another user's data
- Misrepresenting business, financial, employee, donor, beneficiary, or transaction information
- Any activity that violates applicable laws, regulations, or ethical standards

## 5. Business and Financial Records

You are responsible for the accuracy of all business, accounting, payroll, HR, inventory, donor, beneficiary, zakah, waqf, and financial information entered into Barakah Suite.

Barakah Suite provides tools for recordkeeping, reporting, and management, but the user remains responsible for verifying records and complying with tax, accounting, employment, charity, zakah, waqf, audit, and regulatory obligations.

## 6. Payments, Wallets, and Virtual Accounts

Where payment, wallet, or virtual account services are available, they may be provided through licensed banks, payment processors, wallet providers, or financial technology partners.

Transactions may be subject to partner terms, transaction limits, compliance checks, settlement timelines, account verification requirements, and regulatory obligations.

Barakah Suite is not responsible for delays or failures caused by third-party financial service providers, except where required by applicable law.

## 7. Financing and Partner Opportunities

Barakah Suite may help businesses prepare reports or share authorised data with partner institutions for possible financing, takaful, pension, investment, zakah, waqf, or social finance opportunities.

Use of Barakah Suite does not guarantee approval for financing, investment, takaful, pension, grants, zakah, waqf support, or any financial service.

Final decisions remain with the relevant partner institution.

## 8. Zakah and Waqf Management

Barakah Suite may provide tools for zakah collection tracking, waqf asset management, donor management, beneficiary records, fund allocation, disbursement tracking, and impact reporting.

Users are fully responsible for ensuring that zakah, waqf, sadaqah, grants, and social finance funds are collected, managed, invested, distributed, and reported in accordance with applicable laws, internal policies, trustee obligations, Shariah requirements, donor restrictions, and regulatory standards.

Barakah Suite provides technology tools. It does not replace the responsibility of trustees, boards, Shariah advisers, auditors, management teams, or regulatory authorities.

## 9. Subscription and Fees

Some features of Barakah Suite may require paid subscription plans.

Fees, billing cycles, renewal terms, available features, implementation fees, integration charges, and support arrangements will be communicated on the platform or through an official quotation.

Failure to pay applicable fees may result in restricted access, suspension, or termination of services.

## 10. Implementation and Customisation

Enterprise, zakah, waqf, and institutional deployments may require custom implementation.

This may include setup, data migration, payment integration, wallet integration, reporting customisation, user training, approval workflow configuration, and dedicated technical support.

Implementation timelines, responsibilities, and fees will be agreed separately where applicable.

## 11. Data and Privacy

Our use of your personal, business, employee, donor, beneficiary, and financial data is governed by our [Privacy Policy](/privacy).

By using Barakah Suite, you consent to the collection and processing of information as described in the Privacy Policy.

## 12. Intellectual Property

All software, designs, trademarks, content, workflows, databases, reports, dashboards, technology, documentation, and system architecture associated with Barakah Suite belong to Barakah Suite or its licensors.

You may not copy, modify, reverse-engineer, resell, sublicense, or exploit any part of the platform without written permission.

## 13. Service Availability

We aim to keep Barakah Suite available and reliable. However, we do not guarantee uninterrupted access at all times.

The platform may be temporarily unavailable due to maintenance, updates, technical issues, internet failures, third-party service disruptions, cybersecurity incidents, regulatory restrictions, or events beyond our control.

## 14. Third-Party Services

Barakah Suite may integrate with third-party services, including banks, payment processors, wallet providers, biometric systems, HR tools, cloud services, takaful operators, pension providers, and financial institutions.

We are not responsible for the actions, omissions, downtime, pricing, policies, or service failures of third-party providers.

## 15. Limitation of Liability

To the maximum extent permitted by law, Barakah Suite will not be liable for indirect losses, loss of profit, loss of business opportunity, data loss, service interruption, third-party failure, user errors, incorrect data entry, regulatory non-compliance by users, or unauthorised account activity caused by user negligence.

## 16. Suspension or Termination

We may suspend or terminate access where a user:

- Violate these Terms
- Engage in suspicious, or Illegal activity
- Fails to pay applicable fees
- Misuses the platform
- Attempts unauthorized access
- Violates data protection, payment, charity, zakah, waqf, or financial regulations
- Uses the platform in a way that may expose Barakah Suite or other users to risk

## 17. Changes to These Terms

We may update these Terms from time to time to reflect changes in our services, legal obligations, or business practices. We will notify users of material changes through the platform or via email. Continued use of Barakah Suite after notification of changes constitutes your acceptance of the updated Terms.

## 18. Governing Law

These Terms shall be governed by and construed in accordance with the laws of the Federal Republic of Nigeria. Any disputes arising from the use of Barakah Suite shall be subject to the jurisdiction of the courts of Nigeria.

## 19. Contact

For questions, concerns, or legal notices related to these Terms, please contact us:

- Email: [info@barakahsuite.com](mailto:info@barakahsuite.com)
- Email: [support@barakahsuite.com](mailto:support@barakahsuite.com)
- Phone: 07040906022
- Address: No. 19A Guda Abdullahi Road, Farm Centre, Kano, Nigeria$terms$,
  'First published version.', now()
WHERE NOT EXISTS (SELECT 1 FROM funding_terms_versions WHERE scope = 'terms');

INSERT INTO funding_terms_versions (scope, version, status, title, lead, body, change_note, published_at)
SELECT 'privacy', 'privacy-2026.12-v1', 'published', 'Privacy Policy',
  'How Barakah Suite collects, uses, stores, protects and shares your information.',
  $privacy$Barakah Suite respects your privacy and is committed to protecting the personal, business, financial, employee, donor, beneficiary, and operational information you provide while using our platform.

This Privacy Policy explains how we collect, use, store, protect, and share information when you access or use Barakah Suite.

## 1. Information We Collect

We may collect the following types of information:

- **Business information:** including business name, registration details, address, industry, business profile, branch details, and operational records.
- **Personal account information:** full name, email address, phone number, job role and login details
- **Financial and transaction information,** including income records, expenses, invoices, payroll data, wallet activity, payment records, virtual account references, sales, purchases, receivables, payables, and reports.
- **Employee information,** where businesses use our HR features, including staff names, roles, departments, salary information, attendance, leave, performance records, and employment details.
- **Payment and transaction data:** payment history, wallet activity, virtual account transactions
- **Zakah, waqf, donor, and beneficiary information,** where social finance organisations use our platform, including contributor records, beneficiary records, fund allocation data, disbursement details, project records, and impact reports.
- **Technical information,** including device type, browser, IP address, usage logs, cookies, and platform activity.
- **Support information,** including complaints, inquiries, support tickets, messages, and communication history.

## 2. How We Use Your Information

We use your data to:

- Provide and improve Barakah Suite services
- Create and manage user accounts.
- Process accounting, HR, payroll, inventory, payment, wallet, and reporting functions.
- Generate business, financial, employee, zakah, waqf, donor, beneficiary, and impact reports
- Support payment reconciliation and financial records
- Support virtual account and wallet services where available
- Improve platform security and user experience
- Provide customer support
- Support audit, compliance, tax, internal control, and reporting needs
- Assess business eligibility for financing, takaful, pension, social finance, or related opportunities, where applicable and with proper authorisation
- Comply with legal, regulatory, tax, audit, and compliance obligations

## 3. Business and Financial Data

Barakah Suite may process business financial data, payment records, payroll records, employee records, operational reports, donor records, beneficiary records, zakah records, waqf records, and social finance reports.

This information is used to help users manage their activities, improve accountability, and, where authorised, support eligibility assessment for financing, investment, takaful, pension, zakah, waqf, or other ethical financial services.

We do not sell your business data.

## 4. Sharing of Information

We may share information with:

- Payment Processors
- Banks and Financial Institutions
- Wallet and Virtual Account Providers
- Technology Service Providers
- Regulatory authorities, where required by law
- Auditors, compliance consultants, legal advisers, or professional advisers.
- Partner institutions offering financing, takaful, pension, zakah, waqf, investment, or related services, where authorised by the user.

## 5. Data Security

We apply reasonable technical, administrative, and organisational safeguards to protect your information against unauthorised access, loss, misuse, alteration, or disclosure.

However, no digital system is completely risk-free. Users are responsible for keeping login details secure and reporting suspicious activity promptly.

## 6. Data Retention

We retain your information for as long as necessary to provide services, comply with legal obligations, resolve disputes, enforce agreements, support audit requirements, and maintain business records.

## 7. Your Rights

Subject to applicable law, you may request to:

- Access your personal data
- Correct inaccurate information
- Update your business or organisation profile
- Request deletion of certain data
- Withdraw consent where processing is based on consent
- Ask questions about how your data is used
- Request clarification on third-party data sharing

To exercise any of these rights, please contact us using the details in Section 12.

## 8. Cookies and Tracking

Barakah Suite may use cookies and similar technologies to improve user experience, monitor platform performance, enhance security, and understand usage patterns.

Users may manage cookie preferences through their browser settings.

## 9. Third-Party Services

Our platform may connect with banks, payment processors, wallet providers, HR tools, biometric systems, reporting tools, takaful operators, pension providers, and other third-party services.

Where third-party services are used, their own terms and privacy policies may apply.

## 10. Children's Data

Barakah Suite is intended for use by businesses and organisations. It is not designed for direct use by children.

Where a school, charity, zakah body, waqf foundation, or social finance organisation processes beneficiary information involving minors, that organisation is responsible for ensuring it has the proper consent, authority, and legal basis to process such data.

## 11. Changes to This Policy

We may update this Privacy Policy from time to time. Updated versions will be posted on this page with a revised effective date. Continued use of Barakah Suite after updates means you accept the revised Privacy Policy.

## 12. Contact

For privacy-related enquiries, data access requests, or complaints, please contact us:

- Email: [info@barakahsuite.com](mailto:info@barakahsuite.com)
- Email: [support@barakahsuite.com](mailto:support@barakahsuite.com)
- Phone: 07040906022
- Address: No. 19A Guda Abdullahi Road, Farm Centre, Kano, Nigeria$privacy$,
  'First published version.', now()
WHERE NOT EXISTS (SELECT 1 FROM funding_terms_versions WHERE scope = 'privacy');
