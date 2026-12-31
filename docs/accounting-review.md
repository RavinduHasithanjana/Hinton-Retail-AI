# Accounting Review Packet — Hinton Retail (Phase 7)

Prepared for sign-off by a Sri Lankan qualified accountant (CA Sri Lanka /
AATSL member) before the pilot's books are declared production-grade.

## 1. What the reviewer is verifying

That Hinton Retail's books are **double-entry, balanced, and reconcilable**:
every business event produces a balanced journal entry; the trial balance
nets to zero; the statements derive from the ledger — not from spreadsheets.

## 2. Chart of accounts (27 system accounts, auto-provisioned per tenant)

| Code | Account | Type |
|---|---|---|
| 1000 / 1010 | Cash on Hand / Petty Cash | asset (cash) |
| 1100 | Main Bank Account | asset (bank) |
| 1150 | Post-Dated Cheques Receivable | asset |
| 1200 | Accounts Receivable | asset |
| 1300 | Inventory / Merchandise Stock | asset |
| 2000 / 2050 / 2100 / 2200 | Accounts Payable / GRN Clearing / PDC Payable / Tax Payable | liability |
| 3000 / 3100 | Owner's Capital / Retained Earnings | equity |
| 4000 / 4050 / 4100 / 4200 | Sales Revenue / Sales Returns / Delivery Income / Other Income | income |
| 5000 / 5100 | COGS / Inventory Shrinkage & Adjustments | expense |
| 6000–6900 | Salaries, Rent, Utilities, Transport, Loading, Vehicle, Marketing, Bank Charges, General Opex | expense |

## 3. Automatic posting map (every event → journal)

| Business event | Debit | Credit |
|---|---|---|
| Cash sale | Cash on Hand | Sales Revenue (+ Delivery Income, Tax Payable) |
| COGS per sale | COGS | Inventory |
| Credit sale | Accounts Receivable | Sales Revenue (+ …) |
| Sale void | reversal of the original entry | (linked, source `sale_void`) |
| Sales return (restock) | Sales Returns + Inventory | Cash/AR, COGS |
| GRN (goods received) | Inventory | GRN Clearing |
| Supplier invoice | GRN Clearing (or Inventory) + Tax Payable | Accounts Payable |
| Supplier payment | Accounts Payable | Cash / Bank / PDC Payable |
| Customer receipt (FIFO/explicit) | Cash / Bank / PDC Receivable | Accounts Receivable |
| Cheque clear | Bank | PDC Receivable (received) / PDC Payable (issued) |
| Cheque bounce | AR (customer) / AP (supplier) reversal | PDC Reopen + reversal entries |
| Expense approve & pay | Category expense account | Cash / Bank / PDC Payable |
| Bank transfer | Bank (to) | Cash/Bank (from) |
| Stock adjustment / count variance | Inventory Adjustment | Inventory (or inverse) |
| Stock surplus / shrinkage (count) | Inventory / Shrinkage | Count Correction |

## 4. Where the money is enforced correct (try to break these)

1. **Deferred constraint trigger** on `journal_entries` at COMMIT: any entry
   whose lines do not sum debits = credits is rejected by the database —
   not just the app.
2. **Money as strings** end-to-end (NUMERIC(15,2); 4-dp costs for weighted
   average) — no floating-point money anywhere.
3. **Completed invoices are immutable**: corrections are voids/returns that
   post reversal entries; the original row never changes.
4. **Period close**: `financial_periods` lock posting into closed months.
5. Reports derive live from the GL: Trial Balance (`is_balanced`), P&L
   (gross/net margins), Balance Sheet (assets = liabilities + equity + current
   earnings, `is_balanced`), Cash Flow, AR/AP Ageing (5 buckets each).

## 5. Review procedure (suggested 2–3 hours, on-site at Panadura)

1. Open **Accounting → Chart of Accounts**; confirm the CoA above matches how
   the shop actually trades (rename/add categories as needed — additions are
   org-local, the system keys stay).
2. **Accounting → Journal**: pick 3 recent sales, 1 GRN + supplier bill, 1
   cheque issue, 1 expense; verify each entry against the posting map above.
3. **Reports → Trial Balance**: confirm `is_balanced: true` and that the net
   is exactly 0.00.
4. **Reports → Profit & Loss (this month)**: reconcile one day's revenue to
   the till count and one day's COGS to a manual calc on 3 products.
5. **Reports → Balance Sheet**: confirm assets = liabilities + equity + current
   earnings.
6. **Reports → AR Ageing**: spot-check one bucket against a customer statement.
7. Attempt a back-dated posting into a closed period (expect rejection).
8. Sign-off below.

## 6. Sign-off

| Field | Value |
|---|---|
| Reviewer name | ____________ |
| Qualification / membership no. | ____________ |
| Date | ____________ |
| Books fit for production use | ☐ Yes  ☐ With changes: ____________ |
| SVAT / VAT configuration notes (if applicable) | ____________ |

### Sri Lanka-specific notes flagged for the reviewer (not yet implemented)

- **SVAT / VAT18**: the current tax engine applies product-level tax rates to
  a `tax_payable` account. If W L Perera registers for SVAT, the reviewer
  should specify: which products carry which rate, suspended-period treatment,
  and return filing dates — we will then parameterize the rates accordingly.
- **Withholding** on services (if any) is not auto-computed; record manually via
  a journal entry until specified.
