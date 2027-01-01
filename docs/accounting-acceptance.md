# Accounting acceptance results

Results for the 40 acceptance tests in section 18 of the *Barakah Suite Accounting Module* specification (v1.0), checked on 30 December 2026.

**All 40 pass.** Every result rests on an automated test that anyone can run again. Passing means the software behaves as specified. It does not replace the approvals listed at the end.

## Results

Evidence names a test file in `apps/api/test`. "P1" to "P14" stand for `accounting-framework-phase1.test.ts` to `accounting-framework-phase14.test.ts`.

| ID | Area | Result | What was shown | Evidence |
|---|---|---|---|---|
| AT01 | Sales | Pass | Invoices, receipts, returns and advances agree with what customers owe | P7 "one business, every register"; P3 part 1 |
| AT02 | Purchases | Pass | Bills, advances and supplier payments agree with what is owed to suppliers | P7 "one business, every register"; P3 part 3 |
| AT03 | Inventory | Pass | The stock register and the stock account hold the same value | P7 "one business, every register"; P1 part 3 |
| AT04 | Payroll | Pass | Salaries and deductions agree before and after payment | P7 "one business, every register"; `payroll` |
| AT05 | Banking | Pass | A statement cannot be reconciled while it disagrees with the books | `banking`; P7 "a bank statement line recorded in the wrong account" |
| AT06 | Pay/POS | Pass | ₦100,000 sold, ₦98,500 received and a ₦1,500 fee, each counted once | P3 part 2 |
| AT07 | Assets | Pass | The asset register and depreciation agree with the books | P7 "one business, every register"; `assets` |
| AT08 | Financiers | Pass | Capital, principal and approved profit stay apart | P6 "financiers" |
| AT09 | Islamic contracts | Pass | Each contract posts by its own rules, only after approval | P6 "Islamic contracts" |
| AT10 | Zakah | Pass | The business's own Zakah and Zakah held for others are separate | P5 "Zakah of the business", "money held for others" |
| AT11 | Waqf | Pass | Capital and income are kept apart | P5 "Waqf" |
| AT12 | Qard Hasan | Pass | Principal, repayments and forgiveness agree | P5 "Qard Hasan" |
| AT13 | Sadaqah | Pass | Donations and distributions agree | P5 "money held for others" |
| AT14 | Cooperative | Pass | Shares, savings, contributions, welfare and Ajo agree with the members' records, and never count as income | P12 "cooperative members"; P7 "what is not a sale" |
| AT15 | Fund accounting | Pass | Restricted money is refused for other uses | P5 "money held for others" |
| AT16 | Journals | Pass | Unbalanced and repeated postings are refused, by the app and by the database | P7 "deliberate failures"; P4 "journals"; `ledger.db`; `ledger.engine` |
| AT17 | Trial balance | Pass | The difference between debits and credits is zero | P7 "one business, every register"; P4 "Appendix B" |
| AT18 | Profit and loss | Pass | Capital, financing and deposits never appear as sales | P7 "what is not a sale" |
| AT19 | Balance sheet | Pass | Assets equal liabilities plus equity | P7 "one business, every register"; P4 "Appendix B" |
| AT20 | Cash flow | Pass | Closing cash equals the cash and bank accounts | P7 "one business, every register"; P4 "Appendix B" |
| AT21 | Period closure | Pass | Nothing enters a closed period; only an approver may reopen one, with a reason | P7 "deliberate failures"; P4 "closing"; P1 part 1 |
| AT22 | Audit history | Pass | Every entry records its source, who posted it and when. Entries cannot be edited or deleted | P7 "deliberate failures"; `audit`; `ledger.db` |
| AT23 | Recovery | Pass | A posting cut off halfway leaves nothing, and trying again records it once | P7 "deliberate failures"; `ledger.engine` |
| AT24 | Tenant isolation | Pass | One business cannot see or use another's books | P7 "two businesses with the same references"; `rls` |
| AT25 | AI accounting | Pass | AI can only fill in the form for a supplier’s bill. A person saves it, and it then needs the same checks and approval as any other bill. Tested with a stand-in for the AI service, not with real bills | P14 "bills filled in by AI"; P7 "entries from outside" |
| AT26 | Owner's personal spending | Pass | Recorded as drawings, it does not reduce profit. The app cannot tell by itself that a purchase was personal | P7 "what is not a sale" |
| AT27 | Sale paid in a later period | Pass | Revenue when sold, cash when paid | P7 "a sale paid for in a later period" |
| AT28 | Payment retries | Pass | Repeated notices from the payment provider make one receipt | `invoice-payments`; `virtual-accounts` |
| AT29 | Transfer to own wallet | Pass | No income, expense or cash flow | P7 "what is not a sale"; P4 "Appendix B" |
| AT30 | Sale recorded as capital | Pass | The entry is listed for review with the unpaid invoice it matches, and the closing checklist asks about it | P7 "a sale written down as capital" |
| AT31 | Credit note and part refund | Pass | Revenue is corrected, the refund is limited to what is owed, and the original stays | P1 parts 3 and 6; P3 part 1 |
| AT32 | Supplier prepayment | Pass | Used on the bill without paying or counting the cost twice | P3 part 3 |
| AT33 | Zakah for ordinary costs | Pass | Refused unless a written authority is recorded and a second person agrees; it then stays flagged | P5 "money held for others" |
| AT34 | Waqf restrictions | Pass | Capital and income have separate balances and separate spending rules | P5 "Waqf" |
| AT35 | Qard Hasan part repaid, part forgiven | Pass | Principal and allowance agree, and the debt never grows | P5 "Qard Hasan" |
| AT36 | Correcting an earlier period | Pass | Corrected by an approved, linked reversal; closed periods stay protected | P4 "Appendix B"; P7 "a bank statement line recorded in the wrong account" |
| AT37 | Closing twice | Pass | Closing again changes nothing | P4 "Appendix B" |
| AT38 | Cash but no sales | Pass | Shown as financing, with no revenue | P7 "what is not a sale" |
| AT39 | Filtered export | Pass | The export has the totals and filter shown on screen | P4 "closing" |
| AT40 | Same reference in two businesses | Pass | Both keep their own entry, with no access to the other's | P7 "two businesses with the same references" |

## Deliberate failures

| Attempt | What happens |
|---|---|
| Unbalanced journal | Refused |
| The same payment sent five times | One payment |
| Deleting a posted invoice or entry | Refused, in the database too |
| Changing a closed period | Refused |
| Selling more than is in stock | Refused, unless the business has chosen to allow it |
| Backdating stock out to before it came in | Refused in the same way |
| Refunding more than was paid | Refused |
| Posting cut off halfway | Nothing is saved |
| Personal spending | Recorded as drawings, on the Owner's money page or when the user chooses that account |
| Capital, drawings and dividends | Owner's money page. Money out and dividends wait for a second person when there is one. A dividend cannot be more than the profit |
| Using another business's entry | "Not found" |
| Leaving out an exchange rate | Refused, unless a rate is saved for that day or before it |
| Skipping approval | Refused |
| Paying another customer's invoice | Refused |
| Restoring from a backup | Restored books match the original |
| Sharing the same profit twice | Refused |
| Treating a deposit as a sale | Recorded as owed to the customer |
| One sale through POS and the marketplace | Stopped as a possible repeat. The user can go on only by saying it is a different sale |

## Fields and features added after the acceptance tests

The 40 tests do not cover every field and feature the specification asks for. A second reading, field by field, found the gaps below. All are now built.

| Area | Now in the app | Evidence |
|---|---|---|
| Journal and ledger lines | Customer or supplier, project, fund, branch and department on each line | P8 "what a journal line belongs to" |
| Journals in another currency | The foreign amount and rate are kept, and the books take the naira value | P8 "a journal in another currency" |
| Evidence | Documents on a journal, and a company setting that requires them before posting | P8 "evidence for a journal" |
| An entry's page | Source document, posting date, status, period, and who made, approved and posted it | P8 |
| Chart of accounts | Normal balance, currency, tax link, permitted fund, and start and end dates. The currency, fund and dates are checked when posting | P8 "what an account will take" |
| Journal register and reports | Filters for person, state, amount, fund, department, currency, and customer or supplier | P8 "what a journal line belongs to", "departments" |
| Tax rates | Start and end dates | P8 "tax rates, bank lines and Waqf" |
| Bank reconciliation | Who is looking into an unmatched line, and how long it has waited | P8 "tax rates, bank lines and Waqf" |
| Waqf | Deed reference and named beneficiaries | P8 "tax rates, bank lines and Waqf" |
| Bad debts | Money set aside, debts written off and money recovered, with a second person approving everything except money recovered | P9 "bad debts" |
| Retention | Held back on invoices and bills, and released later | P9 "retention" |
| Card disputes | Money the bank takes back, then won, lost or owed again | P9 "card disputes" |
| Debit notes | An extra charge to a customer, and a claim on a supplier | P9 "debit notes" |
| Recurring invoices and bills | Made on their dates as drafts, or issued without review where an approver allows it | P9 "recurring invoices and bills" |
| Landed costs | Freight and duty added to the cost of the goods they brought in | P9 "landed costs" |
| Till counts | A float at opening, a count at closing, and a difference recorded only once agreed | P9 "the till" |
| Sales commission | Worked out from rates, approved by a second person, paid, and taken back when a sale is credited | P10 "sales commission" |
| Marketplace sales | Own goods count as sales in full; goods sold for someone else count only the commission. Payouts, fees and returns are recorded | P10 "marketplace sales" |
| Foreign currency | Invoices, bills, payments and bank accounts in other currencies, with exchange gains and losses and their line in the cash flow. The books stay in naira | P11 "money in other currencies" |
| Cooperative | Members, shares, savings, contributions, welfare, Ajo, sharing of surplus and group buying | P12 "cooperative members" |
| Group of companies | One profit and loss and one balance sheet for a company and those it owns more than half of, without what they sold and owe each other | P13 "a group of companies" |
| Bills filled in by AI | A photo or PDF of a supplier's bill fills in the bill form for a person to check. Off until the installation has an Anthropic key and the company turns it on | P14 "bills filled in by AI" |
| Older records missing from the books | A list, on the Reconciliation page, of returned goods and Islamic finance records saved before 29 December 2026 without a full entry. It changes nothing | `old-gaps` |

## Not built

- AI for anything other than supplier bills
- Books kept in a currency other than naira
- Importing marketplace orders from a file. They are entered one at a time, and a return covers the whole order
- Credit notes in a foreign currency. They are entered in naira
- Refunds from a foreign bank account, and online payment of foreign invoices
- ~~A cash flow statement for a group of companies, companies owned by half or less, and goodwill~~ *(now built & verified in Phases 18 and 22)*
- Taking out profit on goods still in stock inside a group automatically. It is entered by hand and approved

## Approvals still needed

The specification asks each of these to approve its own controls before release.

| Who | What to approve |
|---|---|
| Finance | The 12 accounts added to the specification's list, including 1225 "Exchange differences on open balances", 1716 "Murabaha goods awaiting sale", 1809 "Dedicated Waqf cash", 4305 "Waqf income" and 6611 "Waqf maintenance and repairs" |
| Finance | How commission, marketplace sales and exchange differences are recorded, and what is taken out of the group statements |
| Finance | A difference between the order price and the bill price goes to cost of sales |
| Finance | A card dispute that is lost goes to 6703 "Other operating expenses", and a bad debt recovered lowers 6504 "Receivable impairment" |
| Finance | VAT already charged on a bad debt is not claimed back by the app |
| Finance and Shariah | Whether each charity holds Zakah and Sadaqah for others or as its own fund |
| Finance and Shariah | Murabaha and long Ijarah profit is counted in proportion to each payment |
| Finance and Shariah | When a partner's capital is a debt and when it is a share in the business |
| Finance and Shariah | Whether a cooperative's shares are owed back to members or are part ownership, chosen by each cooperative |
| Shariah | Surplus is shared by shares, purchases or equally, never by savings, because a return on savings would be interest |
| Shariah | Non-halal income is held as money to give away, not as income |
| Finance and Shariah | **The accounting for Kafala, Rahn and Hawala. It is built and can be used now, before this approval.** Each contract still needs its own Shariah approver and reference before anything is recorded on it |
| Finance and Shariah | Counting rent when it is due, and investment profit once it is declared, before the money arrives |
| Finance | The framework layouts, earnings per share, associates and translation into another currency (see Phase 25–30) |
| Compliance | Who may record goods received, and whether staff limited to one branch may see whole-company reports |
| Compliance | Sending supplier bills to Anthropic to be read, what the Privacy Policy says about it, and the cost |
| Finance | What to do about each record on the list of older records missing from the books |
| Product | The items under "Not built" |
| Engineering | These results, and a restore drill on the live server |

## Running the tests again

From `apps/api`, with the test database running:

```
npx vitest run test/accounting-framework-phase7.test.ts
```

Leave out the file name to run everything. The restore drill is `infra/server/scripts/restore-drill.sh`.

## Accounting Module v2.0 extension (Phases 15–22)

Built and verified on 30 December 2026 against *Barakah Suite Accounting Module* v2.0 (29 December 2026) using live PostgreSQL 17 (`infra/docker/compose.yml`). **All 8 v2.0 acceptance suites (28 tests) + `provisioning.test.ts` (12 tests) + `@barakah/contracts` (107 tests) pass.**

| Phase | Scope | Key AT / TX coverage | Evidence file | Status |
|---|---|---|---|---|
| P15 | `J43–J52` journal types, Appendix A8 COA (432 accounts), Entity Profile & Framework, 6-year tax retention & legal hold, off-ledger Memorandum Registers (`M01–M09`), Petty Cash Imprest | AT45, AT54, TX043–TX045 | `accounting-framework-phase15.test.ts` | **Pass** |
| P16 | Automated Schedules (prepayments, deferred revenue, accruals, deferred grants) & Provisions/Warranties roll-forwards | AT55–AT58, TX051–TX058, TX068–TX072, TX080–TX081 | `accounting-framework-phase16.test.ts` | **Pass** |
| P17 | Nigeria Tax Act 2025 compliance: CIT & Development Levy filings/accruals/remittance, IAS 12 Deferred Tax schedules, NRS structured e-invoices prepared with IRN idempotency (not sent: no access point provider is connected) | AT53, AT65, TX116–TX122 | `accounting-framework-phase17.test.ts`, `accounting-framework-phase23.test.ts` | **Part**: sending is built (Phase 32), and AT53 waits for a provider's login details and a test with NRS |
| P18 | Group Cash Flow statement, Equity-Method Associates (20%–50%), Cash-in-Transit clearing (`1107`), legally-permitted AR/AP set-off | AT72–AT73, TX028, TX041–TX042 | `accounting-framework-phase18.test.ts` | **Pass** |
| P19 | Zero-net analytical cost allocation profiles, IFRS 16 Lease schedules (ROU/liability/depreciation), Capital WIP commissioning, PPE upward OCI revaluation & impairment, Working Capital / Break-Even / Cash Forecast | AT62, AT64, AT74, AT98, TX091–TX095, TX101–TX103 | `accounting-framework-phase19.test.ts` | **Pass** |
| P20 | Institutional Islamic Finance (AAOIFI FAS 45 Quasi-Equity `3601`, FAS 47 Investment Pools & PER/IRR `3602–3603`, FAS 46 Off-BS AUM Custody Register) | AT84–AT86, TX201–TX205 | `accounting-framework-phase20.test.ts` | **Pass** |
| P21 | Multi-invoice allocation with advance, security deposit, non-cash owner contribution, subsequent events (`M07` vs `J52`), direct vs indirect cash flow tie-out, conditional grant clawback | AT41, AT48, AT66, AT70, AT94, AT99 | `accounting-framework-phase21.test.ts` | **Pass** |
| P22 | Voucher Workspace + downloadable PDF vouchers, Statement of Comprehensive Income (OCI) + IFRS 18/19 framework metadata, immutable Report Snapshots & Prior-Period Restatements, Manufacturing/WIP & abnormal waste, Intangible R&D schedule (research vs capitalised development + amortisation), Group Business Combinations / IFRS 3 Goodwill | AT60, AT63, AT69, TX083–TX086, TX098–TX100 | `accounting-framework-phase22.test.ts` | **Pass** |

### Corrections after a second comparison with the PDFs (Phase 23)

A check of the code against both PDFs found v2.0 items that passed their tests but did not do what the PDF asks. These are corrected in migration `0176_accounting_v2_corrections.sql` and tested in `accounting-framework-phase23.test.ts`, with changed expectations in the phase 11, 17, 19, 20, 22 and privacy tests.

| Item | What was wrong | Now |
|---|---|---|
| Supplier payments (AT44, TX030) | A payment returned by the bank could not be reversed | Reversed with a reason; the bills, advance, withholding tax and exchange difference go back |
| Investment pools | A pool could pay out money it did not hold | Money in and out is recorded, and a transfer above the pool's balance is refused |
| Deferred tax (AT65) | Recording a new position posted the whole amount again | Only the change is posted |
| Capital projects | A finished project never reached the asset register | It becomes a fixed asset with its own code and depreciation |
| Manufacturing | Batches did not touch stock | Materials leave stock at cost and the finished item comes in |
| Goodwill (AT69) | It never reached the group balance sheet | Included once the purchase is linked to the company in the group |
| Second-person approval | One person could post leases, revaluations, provisions, tax accruals, deferred tax and acquisitions | They wait for someone else, unless nobody else has the permission |
| Legal hold and retention | Recorded but not enforced | Deleting records, erasing members and the Free plan reset are blocked under hold; evidence of posted invoices, bills and payments is kept for the retention period |

The screens that were missing are also built: capital projects, revaluations and impairments, lease payments and depreciation, sharing costs between departments, investment pools and investor accounts, custody fees, marking a tax return as filed, preparing e-invoices, reversing schedule periods, petty cash vouchers, deferred tax and set-offs, cancelling a transfer in transit, and using a supplier advance or credit note on another bill. Most are tested in the browser by `accounting-corrections.spec.ts` and `accounting-forms.spec.ts`.

Still open: the Free plan's yearly reset, which can remove books younger than the retention period when there is no legal hold. "Pass" in the table above means the named tests pass, not that every line of the PDF is built.

### Corrections to things that gave wrong results (Phase 24)

A third comparison, on 31 December 2026, found ten things that were built but gave wrong figures or could not be put right. They are corrected in migration `0184_accounting_corrections.sql` and tested in `accounting-framework-phase24.test.ts`, with changed expectations in the phase 4, 19 and `comprehensive-prd-erp` tests.

| Item | What was wrong | Now |
|---|---|---|
| Budgets | "Actual" counted every department's spending and ignored refunds | Only the budget's own department counts, and refunds and reversals come off |
| Break-even and expected cash | No dates could be chosen, and expected cash ignored when money is due | Worked out for chosen dates; cash is shown at 30, 60 and 90 days from due dates |
| Revaluation and impairment (AT98) | The asset register and depreciation did not change | Recorded against one asset; its value and later depreciation follow |
| Reversals | Leases, capital projects, valuations, shared costs, provisions, tax accruals, production, development costs, investment pools, investor accounts and custody fees could not be reversed | Reversed from the entry, with a second person's approval when there is one; the record behind the entry goes back too |
| Month-end checklist | Schedule periods that were due and entries waiting for approval were missed | Both are listed |
| Signed-off reports (AT69) | They were kept but could not be opened | Opened exactly as signed off |
| Notes to the statements | One text for every year | Kept for each year; an earlier year's text carries over until it is changed |
| Group cash flow (AT72) | Payments between the companies were counted | Taken out, with a separate line when only one company has recorded a payment |
| Unadjusted trial balance | It included some adjustments | Adjustments and their reversals are left out |
| Extra cash in a till | It lowered expenses | Held as money of unknown origin until someone says what it was |

Points for Finance to confirm: when a revalued asset is sold, what is left of its revaluation reserve moves to retained earnings, not to profit; reversing a valuation keeps the depreciation already recorded; spending with no department counts in no department's budget. Valuations recorded before this change against an account, not an asset, do not reach the register until they are reversed and recorded again.

### Features that were missing (Phases 25–30)

Finished on 1 January 2027 in migrations `0185` to `0190`.

| Phase | What was added | Tests |
|---|---|---|
| 25 | Due schedule periods post by themselves where allowed; schedules end early or are spread again; petty cash counts; tax reminders; VAT, WHT, PAYE and pension set beside the books; Auditor and Shariah reviewer roles | `accounting-framework-phase25.test.ts` |
| 26 | Bank lines matched in parts or to several records; ageing by chosen bands, currency and branch; a worked-out allowance for bad debts; moving a receipt to another invoice; security deposits | `accounting-framework-phase26.test.ts` |
| 27 | Lease present value, payment schedule, changes and early end; stock written down and taken back; parts of an asset; leave and gratuity | `accounting-framework-phase27.test.ts` |
| 28 | Posting rules with start dates; dimensions an account cannot go without; the books through the public API | `accounting-framework-phase28.test.ts` |
| 29 | Statement layouts for each framework; going concern; segments; parts being given up; earnings per share; associates; group statements in another currency; budget commitments; a dated cash forecast with what-ifs | `accounting-framework-phase29.test.ts` |
| 30 | Rent and investment profit counted when due; Kafala, Rahn and Hawala; regular donations; donor statements | `accounting-framework-phase30.test.ts` |

In the browser: `accounting-planning.spec.ts`.

Limits:

- An associate's losses are not stopped when they pass what the investment cost, and unrealised profit with an associate is taken out by hand.
- Group statements in another currency translate all equity at the opening rate, including capital added in the year.
- When a guarantee, pledge or transfer of debt settles what a customer owes or a supplier is owed, the balance of that person goes down but the invoice or bill itself still shows as unpaid. Set-offs already worked this way.
- Goods pledged to us or by us are a record with a value, and are not linked to stock or the asset register.
- A new business now starts with the current year open. An existing business still opens each new year itself.

### Businesses still on the old chart of accounts (Phase 31)

Leases, valuations, capital projects, production, development costs, tax accruals, deferred tax, petty cash, cash in transit and investors' accounts used to stop with "account is not active" for these businesses. The app now uses the account that already stands for the same thing, or adds it the first time it is needed (migration `0191_old_chart_accounts.sql`). An account of the business's own that has the same number is left alone. Moving to the new chart afterwards keeps every balance and gives these accounts their new numbers. Tested in `accounting-framework-phase31.test.ts`.

### Account numbers and NRS sending (Phase 32)

- **Account numbers** (migration `0192_prd_account_numbers.sql`): version 2 of the specification numbers some accounts the app had numbered itself, and uses some of the app's numbers for other accounts. Businesses on the new chart now have the specification's numbers: input VAT 1221, withholding tax 1222, retention 1215, assets held for disposal 1514, other fixed assets 1516, and accumulated right-of-use depreciation 1608. The accounts that had those numbers moved to 1225, 1611, 1716, 1809, 4305, 6218 and 6611. Balances and entries do not change, and signed-off reports keep the numbers they were signed with. Where retention was already recorded, it stays in 1212.
- **NRS e-invoices** (migration `0193_nrs_e_invoice_sending.sql`): written in the published layout and number format, and sent through Interswitch as access point provider once its login details are set on the server. An e-invoice that does not get through is tried again by itself. One that NRS may already have is held until someone checks the NRS portal. The reference number and QR code are printed on accepted invoices. Tested in `e-invoice-sending.test.ts`.

Limits of sending:

- It has been tested against a stand-in for Interswitch built from its public documentation, not against Interswitch or NRS.
- A line without VAT is sent as zero-rated, because the app does not record which lines are exempt.
- NRS is not told when an invoice that was already sent is paid later.
- Every amount is sent in naira, also for an invoice in another currency.
- Each business enrols on the NRS portal itself, chooses the provider there, and types its business ID and service ID under Tax compliance.

Run all v2.0 suites together once the test database is running:

```bash
pnpm --filter @barakah/api test -- test/accounting-framework-phase15.test.ts test/accounting-framework-phase16.test.ts test/accounting-framework-phase17.test.ts test/accounting-framework-phase18.test.ts test/accounting-framework-phase19.test.ts test/accounting-framework-phase20.test.ts test/accounting-framework-phase21.test.ts test/accounting-framework-phase22.test.ts test/accounting-framework-phase23.test.ts test/accounting-framework-phase24.test.ts test/accounting-framework-phase25.test.ts test/accounting-framework-phase26.test.ts test/accounting-framework-phase27.test.ts test/accounting-framework-phase28.test.ts test/accounting-framework-phase29.test.ts test/accounting-framework-phase30.test.ts
```
