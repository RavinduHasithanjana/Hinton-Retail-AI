# Hinton Retail — Database Design & ERD

Version 1.0 · PostgreSQL 16 · full schema designed; **Phase 1 tables implemented** in `apps/backend/src/database/migrations/`.

## Conventions (all tables)

- UUID primary keys (`gen_random_uuid()`), `created_at`/`updated_at timestamptz NOT NULL DEFAULT now()`.
- Every business table carries `organization_id UUID NOT NULL REFERENCES organizations` (most also `branch_id`). Composite indexes lead with `organization_id`.
- Money: `NUMERIC(15,2)`. Quantities: `NUMERIC(15,4)`. **No floats for business data.** Node receives money as strings.
- Multi-tenant tables enable **row-level security**: `USING (organization_id = current_setting('app.current_tenant')::uuid)`; the transaction helper sets the GUC on every unit of work.
- Soft deletion only where history is not required; financial and stock records are **never edited or deleted** — corrections are reversing entries.
- Statuses are `TEXT` with `CHECK` constraints (readable in logs, extensible per tenant where noted).

## Phase 1 tables (implemented) — tenancy & identity domain

### organizations
| column | type | notes |
|---|---|---|
| id | uuid PK | |
| name, legal_name | text | display + legal name |
| registration_no | text | Sri Lankan business registration |
| slug | text + UNIQUE INDEX ON lower(slug) | tenant login key (case-insensitive; `citext` avoided for provider portability) |
| default_currency | text | default `LKR`, CHECK currency in configured list |
| default_timezone | text | default `Asia/Colombo` |
| tax_number | text | SVAT/VAT number |
| phone, email, address | text | |
| logo_url | text | |
| subscription_plan, subscription_status | text | SaaS billing (freetrial/standard/professional) |
| status | text CHECK | active, suspended |
| settings | jsonb | per-org settings incl. invoice number format, tax defaults |

### branches
`id, organization_id→organizations, code, name, phone, address, is_active`. UNIQUE `(organization_id, code)` — per-tenant branch codes.

### warehouses
`id, organization_id, branch_id→branches (nullable = shared), code, name, is_active`. UNIQUE `(organization_id, code)`.

### users
`id, organization_id→organizations, email (text; UNIQUE INDEX per org ON lower(email)), full_name, phone, password_hash (argon2id, nullable for PIN-only), pin_hash (nullable), is_active, is_super_admin, failed_login_count, locked_until, last_login_at, password_changed_at, must_change_password`. Index `(organization_id, is_active)`.

### password_resets
`id, organization_id, user_id→users, token_hash, expires_at, used_at, created_by`. Single-use, 30-minute expiry, Argon2-hashed token.

### roles
`id, organization_id (NULL = system default role template), key, name, description, is_system`. `UNIQUE NULLS NOT DISTINCT (organization_id, key)` (PG ≥ 15) so exactly one system role exists per key and `ON CONFLICT` deduplication works for seed idempotency.

### permissions
`id, key TEXT PK` (e.g. `products.cost.view`) — synced from the code catalog on seed.

### role_permissions
`role_id, permission_key` composite PK.

### user_role_branches *(the spec's `user_roles`, extended with branch scope)*
`id, organization_id, user_id→users, role_id→roles, branch_id→branches NULLABLE (NULL = all branches)`, `UNIQUE NULLS NOT DISTINCT (user_id, role_id, branch_id)` — branch-scoped role grants; re-granting the same combination collides instead of duplicating.

### devices
`id, organization_id, branch_id NULL, name, device_kind (pos_terminal/desktop), app_version, last_seen_at, registered_by_user_id`. UNIQUE `(organization_id, device_key)`.

### sessions
`id, organization_id, user_id, device_id NULL, refresh_token_hash (SHA-256, UNIQUE), family_id uuid (rotation family), branch_id NULL (PIN sessions are branch-bound), login_method (password/pin), expires_at, revoked_at, revoked_reason, last_used_at, replaced_by_session_id, ip, user_agent`. Index `(user_id)`, `(expires_at)` for cleanup.

### audit_logs
`id, organization_id NULL, user_id NULL, branch_id NULL, action (auth.login etc.), entity_type, entity_id, request_id, ip, before jsonb, after jsonb, created_at`. Append-only; index `(organization_id, created_at DESC)`, `(entity_type, entity_id)`.

### application_settings
Per-org typed settings: `(organization_id, key) PK`, `value jsonb`. Includes `invoice_number_format`, `tax_enabled`, `quote_validity_days`.

### migrations (runner metadata)
`id, name UNIQUE, applied_at, checksum` — managed by the migration runner.

## Phase 1 ERD

```mermaid
erDiagram
  organizations ||--o{ branches : has
  organizations ||--o{ warehouses : has
  organizations ||--o{ users : has
  organizations ||--o{ roles : defines
  branches ||--o{ warehouses : hosts
  branches ||--o{ user_role_branches : scopes
  users ||--o{ user_role_branches : granted
  roles ||--o{ user_role_branches : granted
  roles ||--o{ role_permissions : maps
  permissions ||--o{ role_permissions : maps
  users ||--o{ sessions : opens
  users ||--o{ password_resets : requests
  devices ||--o{ sessions : hosts
  organizations ||--o{ audit_logs : records
  users ||--o{ audit_logs : acts
  organizations ||--o{ application_settings : configures
  organizations ||--o{ devices : registers
```

## Full target schema — remaining domains (Phase 2+)

Column details ship with each phase's migration; keys and integrity rules are fixed here. Phases 2–5 and Phase 4 operations/CRM/notifications are implemented (migrations 0002–0007); still-future tables keep their target shape.

### Catalog domain
- **categories** `(org, id, name, parent_id NULL→categories, is_active)` — hardware hierarchy (Cement, Sand, PVC, Paints, Electrical…).
- **brands** `(org, id, name)`.
- **units** `(org, id, name, abbreviation, kind: piece/mass/volume/length/area/count, decimals)` — Piece, Bag, Kg, Tonne, Foot, Metre, Litre, Cube, Roll, Box, Bundle.
- **unit_conversions** `(org, from_unit, to_unit, factor NUMERIC(18,6), product_id NULL)` — global or per-product conversions.
- **products** `(org, id, sku UNIQUE per org, barcode UNIQUE per org, name, description, brand_id, category_id, base_unit_id, purchase_price, landed_cost, retail_price, wholesale_price, contractor_price, min_sell_price, tax_code, min_stock_level, reorder_qty, warranty_months, images jsonb, is_active, status)`. Index `(org, name)`, `(org, category)`, barcode lookup for POS scans.
- **product_variants** `(org, product_id, id, sku, attributes jsonb, own prices NULL → inherit)`.
- **product_prices** — append-only **price/cost history**: `(org, product_id, variant_id NULL, price_kind, price, effective_from)`.
- **product_suppliers** `(org, product_id, supplier_id, supplier_sku, supplier_price, lead_time_days, is_preferred)`.

### Inventory domain
- **inventory_balances** `(org, branch/warehouse, product_id, variant_id, qty_on_hand, qty_reserved, qty_incoming, avg_cost NUMERIC(15,4), last_counted_at)` UNIQUE `(org, warehouse_id, product_id, variant_id)`.
- **stock_movements** — **immutable ledger**: `(org, id, product_id, variant_id, warehouse_id, movement_type CHECK IN (grn, sale, return_in, return_out, adjustment, transfer_in, transfer_out, damage, supplier_return, count_correct), qty_delta, unit_cost, ref_type, ref_id, balance_after, performed_by, performed_at, note)`. Index `(org, product_id, performed_at DESC)`. Nothing updates rows here, ever.
- **stock_transfers** + items `(org, from_warehouse, to_warehouse, status draft/approved/in_transit/received/cancelled, approved_by)`.
- **stock_counts** + `stock_count_items`: physical counts (draft → in_progress → completed → reconciled), each line records system_qty vs counted_qty; completion posts `count_correct` movements.

### Purchasing domain
- **suppliers** `(org, id, name, contact, phone, email, address, payment_terms, credit_limit, credit_days, outstanding computed, is_active)`.
- **purchase_orders** + `purchase_order_items` `(org, branch, supplier, order_no per-tenant sequence, order_date, expected_date, status draft/pending_approval/approved/partially_received/received/closed/cancelled, requested_by, approved_by, subtotal, discount, tax_total, total)`; approval workflow enforced (Inventory Manager → Branch Manager thresholds).
- **goods_received_notes** + `goods_received_items` `(org, po NULL, supplier, warehouse, received_by, received_at, item lines with qty_received, unit_cost, landed cost share)` — GRN updates `inventory_balances` and posts `grn` movements in one transaction.
- **purchase_invoices** + items `(org, supplier, supplier_invoice_no UNIQUE per supplier (duplicate-entry guard), grn refs, due_date, status unpaid/partial/paid/overdue/void)`.
- **purchase_returns** + items — posts `supplier_return` movements + supplier credit notes.

### Sales domain
- **customer_groups** `(org, name, discount_pct, credit_days)`; `customer_group_members`.
- **customers** `(org, id, code, customer_type CHECK (walk_in/retail/contractor/plumber/electrician/painter/company), name, phone, email, addresses jsonb, group_id, price_kind (retail/wholesale/contractor), credit_limit, credit_days, loyalty_points, is_active, notes)`. Index `(org, phone)` for POS lookup.
- **customer_projects** `(org, customer_id, name, site_address, status, budget)` — purchases may be tagged to projects.
- **sales_orders** + items: committed orders awaiting delivery/invoice.
- **sales_invoices** `(org, branch, id, invoice_no per-tenant-per-branch sequence, customer NULL (walk-in), cashier_id, status completed/held/voided, price_kind, subtotal, item_discount_total, invoice_discount, delivery_charge, tax_total, total, paid_amount, due_amount, delivered_at, void_reason, voided_by)`. **Completed rows are immutable**; voids/returns are new linked records.
- **sales_invoice_items** `(invoice, product/variant, qty, unit, unit_price, discount, tax, line_total, unit_cost, cost_amount)` — historical COGS preserved per line.
- **sales_returns** + items `(invoice ref, reason, restock bool, approved_by, refund method)` — posts `return_in` movements, refunds and reversing journal entries.
- **quotations** + items `(org, branch, quote_no, customer, status draft/sent/accepted/rejected/expired/converted, valid_until, revisions INT, alt items flagged is_alternative, converted_to sales_order/invoice)`; **quotation_revisions** keeps each revision immutable.

### Payments & banking domain
- **payments** `(org, id, direction (in/out), method CHECK (cash/card/bank_transfer/cheque/credit), amount, received_at, recorded_by, ref)` — the atomic payment record.
- **payment_allocations** `(payment_id, invoice_type (sales/purchase), invoice_id, allocated_amount)` — many-to-many payment↔invoice with partial support.
- **bank_accounts** `(org, bank_name, account_no, account_name, currency, opening_balance, is_active)`.
- **bank_transactions** `(account, occurred_at, direction, amount, description, source_type (cheque/payment/expense/transfer), source_id, reconciled bool)` — ledger per bank account.
- **cheques** `(org, id, direction (issued/received), bank_account, cheque_no, cheque_date, due_date, payee/payer, amount, status CHECK (draft/issued/received/deposited/cleared/returned/cancelled/replaced), linked invoices via payment_allocations, image_path, returned_reason, replaced_by)`. UNIQUE `(org, bank_account_id, cheque_no, direction)` — duplicate-number guard. Calendar/alerts query `(org, status, due_date)`.

### Accounting domain
- **accounts** — chart of accounts: `(org, id, code UNIQUE per org, name, type CHECK (asset/liability/equity/income/expense), subtype (ar/ap/cash/bank/inventory/cogs/tax/…), parent_id NULL, is_active, opening_balance)`.
- **journal_entries** `(org, id, entry_no, entry_date, memo, source_type/source_id (sale/GRN/payment/expense…), posted_by, reversal_of NULL→journal_entries, status posted/reversed)` — **CHECK total debits = total credits enforced by the posting service + deferred constraint**.
- **journal_entry_lines** `(entry_id, account_id, debit NUMERIC(15,2) CHECK (debit >= 0), credit CHECK (credit >= 0), branch_id NULL, memo, customer_id NULL, supplier_id NULL)` with `CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))`.
- **financial_periods** `(org, name, starts, ends, status open/closed)` — postings reject closed periods.

### Operations domain ✅ (implemented — migration 0007)
- **expense_categories** (salaries, electricity, water, rent, transport, fuel, vehicle, loading, marketing, bank_charges, other); **expenses** `(org, branch, category, amount, payment_method, paid_at, receipt jsonb/path, recurrence (none/monthly/…), next_due, status pending/approved/paid, approved_by)`.
- **vehicles** `(org, reg_no UNIQUE per org, model, capacity, is_active)`; **drivers** `(org, name, phone UNIQUE per org, license_no, is_active)`.
- **deliveries** + `delivery_items` `(org, branch, delivery_no DLV-xxxxxx, customer NULL+snapshot name, sales_invoice/quotation ref, address, zone, phone, scheduled_date, delivery_charge, status pending/scheduled/dispatched/delivered/failed/cancelled, attempts, delivered_at, proof jsonb {receiverName, nicNo, note, signedAt}, failure_reason)` — dispatch reserves stock (`inventory_balances.qty_reserved`), POD posts negative `sale` movements (ref_type `delivery`) per delivered line and releases reservations; failure releases reservations and allows re-scheduling.
- **promotions** `(org, name UNIQUE, promo_type (percent/fixed/bulk/bundle/package), value, min_qty, bundle_price, starts_on, ends_on, customer_scope (all/retail/wholesale/contractor), margin_floor_pct, status active/paused/ended, lazy auto-end by ends_on)` + `promotion_products` `(promotion, product, is_anchor)`.
- **quotations** + `quotation_items` + **quotation_revisions** (immutable snapshots per state change) — see Sales domain; conversion links `converted_invoice_id → sales_invoices`.

### CRM domain ✅ (implemented — migration 0007)
- **crm_leads** `(org, name, phone UNIQUE per org, email, source (walk_in/referral/facebook/whatsapp/site_visit/other), status new/contacted/qualified/converted/lost, interest, assigned_to, next_followup_at, converted_customer_id, notes)`.
- **customer_followups** `(org, customer_id, channel (call/visit/whatsapp/email), summary, next_followup_at, done_by)`.

### AI domain ✅ (implemented — migration 0008)
- **ai_conversations** `(org, user, title, is_system, timestamps)` — per-user chats plus system threads for automated reports.
- **ai_messages** `(org, conversation, role user/assistant, content, answer_kind CHECK (actuals/forecast/recommendation/explanation), tool_calls jsonb [{tool, arguments, rowCount, latencyMs}], created_at)`.
- **ai_tool_logs** — full audit of every tool execution: `(org, user, conversation, message, tool_name, arguments jsonb, row_count, latency_ms, created_at)`. Indexes: per-org recency + per-tool.
- **ai_recommendations** — the human-approval queue: `(org, kind CHECK (reorder/price_change/followup/cash_alert/stock_alert), payload jsonb evidence, status pending/approved/rejected, acted_by, acted_at, acted_note)`. Tools only file PENDING rows; approve/reject is the sole mutation path.

### Platform domain
- **notifications** ✅ (implemented — migration 0007) `(org, user NULL (broadcast), kind (low_stock/cheque_due/credit_overdue/sync_conflict/general), title, body, data jsonb {refId…}, read_at, created_at)` — generated from live scans with per-day dedup on (kind, refId); in-app + desktop bell badge; email/WhatsApp fan-out arrives with the Phase 6+ job queue.
- **sync_events** (Phase 5): `(org, device_id, batch_id, event kind, payload jsonb, status pending/applied/conflict, idempotency_key UNIQUE)` — offline outbox target + reconciliation queue.
- **idempotency_keys** `(id, org, device NULL, key, endpoint, request_hash, response_status, response_body, created_at)` with TTL cleanup.
- **migrations**, **application_settings** — as in Phase 1 above.

## Cross-domain integrity rules (database-enforced)

1. `CHECK` constraints on every status enum; FKs with `ON DELETE RESTRICT` for financial records (no cascade deletes of anything with money).
2. Invoice/cheque/document numbers: per-tenant (and per-branch where required) sequences — `UNIQUE (organization_id, branch_id, document_no)`.
3. Journal balance: entry-level `CHECK` via constraint trigger; posting service also verifies in-transaction.
4. Stock ledger can only INSERT; balances updated only by the movement-posting function inside the same transaction.
5. Money columns reject NULLs; totals computed server-side only, never trusted from clients.
6. Every tenant table has RLS enabled with the `app.current_tenant` policy — enforced for the API role, bypassed only for migrations/seeds run as the migration role.
