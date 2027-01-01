# Barakah Suite — Full Live Google Chrome QA & Compliance Report

**Date:** 2027-01-01  
**Browser:** Live Google Chrome (remote debugging session)  
**Target:** `http://localhost:3001` (`@barakah/web` production build) + `http://localhost:3000` (`@barakah/api`, PostgreSQL 17 with all 207 migrations)  
**Test Entity:** `Barakah Compliance Ltd 175536` (`compliance.175536@barakahcheck.ng`, Commercial SME + Islamic Finance)  
**Reference Specifications:** `Barakah_Suite_Master_Accounting_Framework.pdf` (v1.0) & `Barakah_Suite_Accounting_Module_PRD_v2.pdf`

---

## Executive Summary

- **Total Screens Visually Inspected in Live Chrome:** **49 screens** across 3 sequential batches (Core Accounting, AR/AP, Banking, Financial Statements, Tax, Schedules, Management, Budgeting, Inventory, Procurement, Projects, Fixed Assets, Documents, QHSE, CRM, HR, Payroll, Approvals, Reports Hub, Settings, Islamic Social Finance, and Cooperative).
- **App Console Errors:** **0** across all 49 screens.
- **API / Network Errors:** **0** after initial post-login reload (100% `200 OK` across all API & RSC calls).
- **Master Accounting Framework Invariants Verified Live:**
  - Trial Balance balanced: `Debits ₦1,472,500.00 === Credits ₦1,472,500.00`.
  - Balance Sheet balanced: `Assets ₦1,472,500.00 === Liabilities ₦472,500.00 + Equity ₦1,000,000.00`.
  - Cash Flow closing cash (`₦75,000.00`) ties exactly to Bank GL (`1103`).
  - AR (`₦1,075,000.00`), AP (`₦322,500.00`), Output VAT (`₦75,000.00`), Input VAT (`₦22,500.00`), GRNI (`₦0.00`), and Unidentified Receipts Suspense `2604` (`₦75,000.00`) all reconcile 100% to GL.
  - Cooperative member-only gate verified: `/accounting/cooperative` automatically redirects to `/settings/cooperative` with zero admin controls exposed.

---

## Spotted Bugs & Visual/UX Findings

### P1 — Real Bug Caught in Multi-Account Browser Session

1. **Stale `x-branch-id` Header Persists Across Account Logins (`402 ENTERPRISE_PLAN_REQUIRED`)**
   - **Where:** Initial `/login` → `/dashboard` transition.
   - **What Happened:** When signing into a non-Enterprise company in a Chrome profile that previously held a stored branch selection (`x-branch-id`) from another session, the initial `/me`, `/me/access`, `/dashboard/summary`, `/announcements/pinned`, `/notifications/broadcasts`, `/org/document-branding`, and `/accounting/currencies` requests sent the stale `x-branch-id` header and failed with `402 ENTERPRISE_PLAN_REQUIRED`. A page reload cleared the state and loaded cleanly.
   - **Recommended Fix:** Clear any stored `x-branch-id` in `localStorage`/session state on logout and on successful `POST /auth/login` (and ignore `x-branch-id` on `/me` and `/me/access` on the API side).

### P2 — Visual / Data Formatting Bug

2. **Raw Kobo Values & `Debit 0 vs Credit 0` in Unified Cross-Statement Tie-Out (`/accounting/readiness`)**
   - **Where:** `/accounting/readiness` → Unified Cross-Statement Tie-Out table (`GET /accounting/reports/tie-out`).
   - **What Happened:**
     - `Trial balance debits equal credits` displayed `Debit 0 vs Credit 0` (Pass) instead of `₦1,472,500.00 vs ₦1,472,500.00`.
     - `P&L net profit ties to Balance Sheet current-year result` displayed raw kobo integers: `P&L Net Profit 100000000 vs BS Current Year 100000000`.
     - `Cash Flow closing cash ties to Balance Sheet cash & equivalents` displayed raw kobo: `Cash Flow Closing Cash 7500000`.
   - **Recommended Fix:** Format all amounts in `ReportsService.tieOut()` with `formatNaira(...)` and pull `tb.json.closingDebit` / `tb.json.closingCredit` (or `totalDebit` / `totalCredit`) for the Trial Balance tie-out detail string.

### P3 — Minor Cosmetic Polish

3. **Duplicate Count Prefix on Customers & Suppliers Headers**
   - **Where:** `/accounting/customers` (`"1 customer · 1 customer · ..."`) and `/accounting/suppliers` (`"1 supplier · 1 supplier · ..."`).
4. **Framework Casing in Subtitles**
   - **Where:** `/accounting` and `/accounting/readiness` show `"Ifrs sme 2027"` instead of `"IFRS for SMEs 2027"`.
5. **Dual Dispute Buttons on Bill Detail**
   - **Where:** `/accounting/bills/[id]` shows `"Flag dispute"` in the top action bar (dispute flag) and `"Dispute"` under `"More"` at the bottom (dispute adjustment). Consider renaming the bottom adjustment button to `"Dispute adjustment"`.

---

## Full 49-Screen Verification Matrix

### Batch 1 — Core Accounting, Sales/AR, Purchases/AP & Banking (16 Screens)

| # | Route | Status | Key Visual & Functional Verification |
|---|---|---|---|
| 1 | `/login` | **PASS** | Clean layout, `POST /auth/refresh?bootstrap=1` returned `200` (zero 401 console noise) |
| 2 | `/dashboard` | **WARN → PASS** | Caught stale `x-branch-id` 402 on initial transition; after reload: Cash `₦75,000`, Sales `₦1,000,000`, AR `₦1,075,000`, AP `₦322,500` |
| 3 | `/accounting` | **PASS** | All KPIs accurate; `"Run due automations"` returned `200 OK` |
| 4 | `/accounting/receivables` | **PASS** | `1201 Trade Receivables` Subledger `₦1,075,000` vs GL `₦1,075,000` — **Reconciled** |
| 5 | `/accounting/quotes` | **PASS** | Shows `QTE-00001` (`converted`) with working **View invoice** link |
| 6 | `/accounting/invoices` & `[id]` | **PASS** | `INV-00001` (`₦1,075,000` incl. 7.5% VAT), all actions present |
| 7 | `/accounting/customers` | **PASS** | Lists `Zaria Distributors Ltd` (`₦1,075,000` owing) |
| 8 | `/accounting/suppliers` | **PASS** | Lists `Kaduna Hardware Wholesale` (`₦322,500` owed) |
| 9 | `/accounting/payables` | **PASS** | `2101 Trade Payables` Subledger `₦322,500` vs GL `₦322,500` — **Reconciled** |
| 10 | `/accounting/grni` | **PASS** | `2110 GRNI` Open `₦0` vs GL `₦0` — **Reconciled** |
| 11 | `/accounting/bills` & `[id]` | **PASS** | `BILL-00001` (`₦322,500`), **"Flag dispute"** button visible |
| 12 | `/accounting/unidentified-receipts` | **PASS** | `SUSP-00001` (`₦75,000`), GL `2604` `₦75,000`, **Reclassify** action |
| 13 | `/accounting/vouchers` | **PASS** | 0 errors, 10 voucher categories, **Contra voucher** links to `/banking/accounts` |
| 14 | `/accounting/general-ledger` | **PASS** | Account statements + **Health & review (1)** tab flagging open suspense `2604` |
| 15 | `/accounting/posting-exceptions` | **PASS** | Clean empty state + links to reconciliation & journals |
| 16 | `/accounting/reconciliation` & `/banking/accounts` | **PASS** | 5/6 registers agree (`AR`, `AP`, `VAT Out`, `VAT In`, `Suspense 2604`); OFX & MT940 lines and Reconcile tab verified |

### Batch 2 — Financial Statements, Tax & All ERP Modules (26 Screens)

| # | Route | Status | Key Verification |
|---|---|---|---|
| 17 | `/accounting/reports` | **PASS** | P&L (`₦1,000,000` revenue & EBITDA), BS (`₦1,472,500` balanced), TB (`₦1,472,500` balanced), CF (`₦75,000`), CSV/Excel/PDF exports |
| 18 | `/accounting/related-parties` | **PASS** | IAS 24 register & Add related party modal |
| 19 | `/accounting/readiness` | **WARN** | KPIs & Evidence Package PDF work; Tie-Out detail strings show raw kobo (see P2 #2 above) |
| 20 | `/accounting/chart` | **PASS** | Full hierarchical Appendix A COA with live balances |
| 21 | `/accounting/fiscal-years` | **PASS** | 12/12 periods open, Close period/year & History actions |
| 22 | `/accounting/tax` | **PASS** | VAT `₦75,000`, statutory due dates (VAT, WHT, PAYE, Pension, NHF) |
| 23 | `/accounting/tax-compliance` | **PASS** | Returns, Deferred Tax, NRS E-Invoices, VAT/WHT tabs |
| 24 | `/accounting/memorandum` | **PASS** | All 9 memorandum registers (`M01`–`M09`) |
| 25 | `/accounting/treasury-controls` | **PASS** | Money in transit & AR/AP set-off workspace |
| 26 | `/accounting/management` | **PASS** | Net working capital `₦1,127,500`, 90-day cash projection, Leases, Capital projects |
| 27 | `/accounting/schedules` | **PASS** | Schedules & Provisions + `"Run due postings"` |
| 28–42 | `/budgeting`, `/inventory`, `/procurement`, `/projects`, `/assets`, `/documents`, `/qhse`, `/crm`, `/hr/me`, `/hr`, `/payroll`, `/approvals`, `/reports`, `/settings/users`, `/settings/company` | **PASS** | All 15 ERP & settings modules loaded cleanly (`200 OK`, 0 console/network errors, full sub-navs & actions intact) |

### Batch 3 — Islamic Finance & Central Cooperative (7 Screens)

| # | Route | Status | Key Verification |
|---|---|---|---|
| 43 | `/halal-finance/funding` | **PASS** | Barakah Amanah Index (`24.9/100`), Recalculate score, Financing Ledger tabs |
| 44 | `/halal-finance/zakah` | **PASS** | Gold/Silver Nisab, Hawl Tracker & Tenant Nisab Override, Dedicated AAOIFI FAS 9 Statement (all 8 Asnaf) |
| 45 | `/halal-finance/waqf` | **PASS** | Waqf Asset Register & Dedicated AAOIFI FAS 37 Statement |
| 46 | `/halal-finance/qard-hasan` | **PASS** | Revolving-Fund Liquidity Dashboard, Overdue Ageing buckets, Applicant Intake Queue |
| 47 | `/halal-finance/zakah-calculator` | **PASS** | Live calculation verified (`₦10,000,000` → Zakah Due `₦250,000`), PDF & Word export |
| 48–49 | `/accounting/cooperative` → `/settings/cooperative` | **PASS** | Automatic redirect to member-only Cooperative view; zero admin controls exposed |
