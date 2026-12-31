# Hinton Retail — Prioritized Implementation Backlog

Execution rule: a phase is complete only when its acceptance criteria pass, `pnpm typecheck && pnpm lint && pnpm test && pnpm build` are green, and the app boots with real seeded data. Nothing from a later phase starts early except its migration design.

## Phase 1 — Foundation ✅ (this session)

| # | Item | Status |
|---|---|---|
| 1.1 | pnpm monorepo, strict TS (shared packages + desktop), lint/format, env template, README | ✅ |
| 1.2 | Shared packages: types + permission catalog, Zod validation, decimal-safe money utils (backend consumes them as compiled JS) | ✅ |
| 1.3 | Migration runner + Phase 1 migrations (12 tables, RLS, indexes) | ✅ |
| 1.4 | Auth: Argon2id passwords, PIN login, access/refresh JWT rotation + revocation, sessions, devices, lockout, password reset/change | ✅ |
| 1.5 | Tenancy: organization registration/settings, branches, warehouses | ✅ |
| 1.6 | RBAC: permission catalog seed, 8 default roles, branch-scoped grants, enforcement middleware | ✅ |
| 1.7 | Audit logging of auth/admin events + query API | ✅ |
| 1.8 | Backend hardening: request IDs, rate limiting, centralized errors, Swagger, health, pino logging | ✅ |
| 1.9 | Electron shell: secure main/preload/renderer, safeStorage token persistence | ✅ |
| 1.10 | Desktop UI: login, dashboard layout, sidebar (19 sections), themes, session management, honest empty states | ✅ |
| 1.11 | Tests: auth flows, rotation/revocation, lockout, RBAC denials, tenant isolation | ✅ |
| 1.12 | Infra: docker-compose (Postgres 16 + Redis 7), CI workflow | ✅ |

## Phase 2 — Core POS & inventory ✅ (Complete)

| # | Item | Status |
|---|---|---|
| 2.1 | Catalog: categories, brands, units + unit conversions, products CRUD (create/edit + 54 hardware items seeded), bulk CSV import/export | ✅ |
| 2.2 | Suppliers (create/edit + credit terms/outstanding) + customers (create/edit + credit limits + Contractors view) | ✅ |
| 2.3 | Inventory balances + immutable stock_movements ledger; GRNs; GL-hooked adjustments; inter-branch stock transfers; physical stock counts; low-stock queries | ✅ |
| 2.4 | Purchasing: POs → approvals → partial receiving → landed-cost allocation (by value / by qty) → supplier bills with credit periods → supplier payments (FIFO/explicit + issued PDC link) | ✅ |
| 2.5 | POS billing: live letter-by-letter search + barcode scan, cart, retail/wholesale/contractor pricing, discounts + margin protection + manager PIN approval, hold/resume bills, cashier shift open/close & drawer reconciliation | ✅ |
| 2.6 | Payments: cash/card/bank/cheque/credit, split payments, idempotency keys | ✅ |
| 2.7 | 80mm thermal receipt & A4 formal tax invoice printing; multi-item sales returns/refunds & invoice voiding | ✅ |
| 2.8 | Global quick search (`Ctrl+K`) across products, customers, suppliers & invoices *(Redis/BullMQ async workers arrive with Phase 4 email/WhatsApp jobs)* | ✅ |

## Phase 3 — Financial management ✅ (Implemented — awaiting DB migration/integration run on live host)

| # | Item | Status |
|---|---|---|
| 3.1 | Chart of accounts (27 system accounts auto-provisioned) + double-entry journal posting engine + DB deferred balance trigger; Sales, Voids, Returns, GRNs, Supplier Bills, Supplier & Customer Payments, Cheques, Expenses, Transfers all post balanced entries atomically | ✅ |
| 3.2 | Customer credit collections (`/customer-payments`, FIFO/explicit allocation, cheque PDC auto-link) + AR/AP ageing + Contractors view | ✅ |
| 3.3 | Cheque module: received/issued/PDC register, duplicate guards, deposit → clear / bounce (reopens AR/AP) → replace / cancel, maturity projections (`/cheques`) | ✅ |
| 3.4 | Expenses: categories linked to GL, recurring schedules, pending → approve → pay / reject workflow (`/expenses`) | ✅ |
| 3.5 | Bank accounts (live computed balances), bank transaction ledger, statement reconciliation, cash↔bank & bank↔bank transfers (`/banking`) | ✅ |
| 3.6 | Financial periods + period-close posting lock; live Trial Balance, Profit & Loss, Balance Sheet, Cash Flow, AR & AP Ageing reports (`/reports`) | ✅ |
| 3.7 | Real Owner Dashboard financial KPIs via single-RTT `/reports/dashboard` (strict RBAC trimming) | ✅ |

## Phase 4 — Business operations ✅ (Complete)

| # | Item | Status |
|---|---|---|
| 4.1 | Quotations: draft → sent → accepted/rejected/expired lifecycle, alternative lines, immutable revision snapshots, tier pricing from DB (never client), validity windows with lazy expiry, quote→POS invoice conversion (cash with credit fallback, idempotent per quote) (`/quotations`) | ✅ |
| 4.2 | Deliveries: vehicle & driver fleet registry, delivery notes with zones/charges, pending → scheduled → dispatched → delivered/failed, stock reservation at dispatch, partial POD with per-line quantities, proof-of-delivery capture (receiver + NIC), failure releases reservations, failed runs rebookable (`/deliveries`) | ✅ |
| 4.3 | Promotions: percent/fixed/bulk/bundle/package types, per-product selection with anchor product, margin floors, customer-scope, schedule windows with lazy auto-end, pause/activate (`/promotions`) | ✅ |
| 4.4 | CRM: lead pipeline (new → contacted → qualified → converted/lost) with follow-up scheduling, customer follow-up log by channel, inactive-customer win-back list by recency & lifetime value (`/crm`) | ✅ |
| 4.5 | Notifications engine: scans live data for low stock, cheque maturity (≤3d + overdue), credit overdue and offline sync conflicts; per-day dedup, unread badge polling, mark-read (`/notifications`) | ✅ |
| 4.6 | WhatsApp Business API fan-out with consent/opt-out (approved templates only) | ⏸ deferred to Phase 6+ (job queue & provider account required) |

*Deferred to Phase 6+: WhatsApp/email fan-out needs the job queue (Redis/BullMQ) and a Meta-approved template set; the in-app notification store is the source of truth until then.*

## Phase 5 — Offline POS ✅ (Complete)

SQLite WAL catalog/pricing/stock snapshot sync (`node:sqlite` in Electron main process) · offline cash sales with device-scoped idempotency keys & sequential `OFF-<BRANCH>-xxxxxx` receipts · persistent outbox + automatic reconnect flush · conflict detection (`PRICE_DRIFT`, `INSUFFICIENT_STOCK`) · administrative reconciliation queue (`/sync`, `sync.manage`) · live top-bar connectivity & sync status pill + offline simulation toggle.

## Phase 6 — Hinton AI ✅ (Complete)

| # | Item | Status |
|---|---|---|
| 6.1 | 17 deterministic AI tools (sales summary, top products, stock status, low stock, reorder proposals, demand forecast, receivables, payables, cash position, cash-flow projection, profit, expenses, customer/supplier insights, promotion effectiveness, business simulation, risk alerts) — permission-gated per tool, bounded rows, every call logged to `ai_tool_logs` with rows + latency | ✅ |
| 6.2 | Hinton chat panel (SSE streaming) with a deterministic question planner; optional LLM **narration-only** layer (fails closed to the deterministic answer; never invents figures) | ✅ |
| 6.3 | Reorder recommendations filed as PENDING proposals — nothing mutates business state without human approval (`ai.actions.approve`) | ✅ |
| 6.4 | Daily / weekly / monthly automated business reports (RBAC-trimmed sections) stored as system conversations | ✅ |
| 6.5 | Desktop `/ai` page: chat with conversations + tool badges + answer-kind labels, recommendations queue with approve/reject, reports viewer | ✅ |
| 6.6 | RBAC: counter role has no AI access at all; manager chat yes / approvals no | ✅ |

## Phase 7 — Production readiness ✅ (engineering complete; on-site items pending)

| # | Item | Status |
|---|---|---|
| 7.1 | Security review: `pnpm audit:prod` = 0; tinypool override (RCE advisories), Electron 39→42.11.6 (Chromium advisories + support window), native-build allow-list; threat model + release-gate checklist in `docs/security-review.md` | ✅ |
| 7.2 | Performance: concurrent-billing integration test (10 parallel cash sales → unique invoices, zero lost stock updates, balanced journals, idempotent replay) + 1366×768 layout requirements in the bench-test doc | ✅ |
| 7.3 | Backup/restore: `infrastructure/backup.sh` (custom-format dump + SHA-256 + retention) and `infrastructure/restore-drill.sh` (checksum → throwaway DB restore → balance/RLS/row-count verification) | ✅ |
| 7.4 | Installers + signed auto-update: electron-builder dmg (arm64+x64) + NSIS targets, electron-updater wired (packaged builds only, generic feed via `HINTON_UPDATE_URL`, 6-hour checks, install-on-restart) — `docs/packaging.md`; **signing certs pending WSP** | ✅ code, ☐ certs |
| 7.5 | Accounting review packet (`docs/accounting-review.md`): posting map, enforcement points, 2–3h on-site procedure, sign-off sheet — **accountant session pending** | ✅ packet, ☐ session |
| 7.6 | Hardware bench test (`docs/hardware-bench-test.md`): scanners, 80mm ESC/POS, drawers, customer display, 1366×768, WAN/offline reality — **run on pilot hardware pending** | ✅ checklist, ☐ execution |
| 7.7 | Pilot runbook (`docs/pilot-runbook.md`): 2-week parallel run, cutover criteria, feedback loop, escalation — **execution pending** | ✅ runbook, ☐ execution |
| 7.8 | External penetration test + production DB CA pinning — required before multi-tenant SaaS onboarding | ☐ |

## Definition of done (every backlog item)

1. Migration(s) + seed updates written as explicit SQL.
2. Module follows routes→controller→service→repository layering; tenant context required.
3. Zod schemas shared with desktop; API contract updated (`docs/api-contracts.md`, `openapi.yaml`).
4. Tests: unit (service logic), integration (API + DB), tenant isolation case.
5. UI respects RBAC (hide + API enforce) and shows real data or honest empty states.
6. `typecheck`, `lint`, `test`, `build` green; audit events written.
