# Hinton Retail — Technical Architecture

Version 1.0 · Status: Phase 1 implemented, later sections are the committed design
Companion documents: [database-erd.md](database-erd.md) · [api-contracts.md](api-contracts.md) · [backlog.md](backlog.md) · [technical-risks.md](technical-risks.md) · [acceptance-criteria.md](acceptance-criteria.md)

## 1. System overview

Hinton Retail is a desktop-first, multi-tenant retail ERP for hardware and
construction-material businesses, piloted at W L PERERA HARDWARE STORES
(Sri Lanka) and intended for commercialization as SaaS.

```
┌────────────────────────────┐        ┌─────────────────────────────────────┐
│  Electron Desktop (apps/desktop)      │  Backend API (apps/backend)                     │
│  ┌───────────┐  ┌──────────┐ │ HTTPS  │  Express 5 / JavaScript (ESM)                  │
│  │ React 19  │  │ SQLite   │ │──────▶ │  ┌──────────────────────────────────────────┐  │
│  │ TanStack  │◀─┤ offline  │ │  REST  │  │ middlewares: req-id → rate-limit → auth    │  │
│  │ Query     │  │ outbox   │ │ ◀───── │  │   → RBAC → zod-validate → controller      │  │
│  │ Zustand    │  │ queue    │ │Socket.IO│ │ services (business logic, tx orchestration)│ │
│  └───────────┘  └──────────┘ │ (Ph.2+) │ │ repositories (parameterized SQL, RLS GUCs) │  │
│  main process: hardware,     │        │  └──────────────────────────────────────────┘  │
│  safeStorage, printing       │        │  PostgreSQL 16 (source of truth) · Redis        │
└────────────────────────────┘        │  BullMQ workers · OpenAI SDK (Phase 6+)          │
                                       └─────────────────────────────────────────────┘
```

**PostgreSQL is the single source of truth.** SQLite exists only as a
terminal-side offline cache/outbox and is never authoritative.

## 2. Monorepo

pnpm workspaces, Node ≥ 20. TypeScript strict mode for the shared packages
and the desktop app; the backend is plain modern JavaScript (ESM) per the
owner's explicit direction (see ADR below) — it consumes the compiled
output of the TS packages, so shared contracts still have one source.

| Workspace | Package | Role |
|---|---|---|
| `apps/backend` | `@hinton/backend` | REST API (JavaScript ESM), migrations, seeds, jobs, AI tools |
| `apps/desktop` | `@hinton/desktop` | Electron + React renderer (TypeScript) |
| `packages/shared-types` | `@hinton/shared-types` | Domain interfaces, API envelopes, **permission catalog** |
| `packages/validation` | `@hinton/validation` | Zod schemas reused by backend (request validation) and desktop (forms) |
| `packages/shared-utils` | `@hinton/shared-utils` | Decimal-safe money, Colombo-time dates, formatting |

Shared packages are **built artifacts** (`tsc` → `dist/`), so both the Node
backend (NodeNext resolution) and the Vite renderer (bundler resolution)
consume identical compiled code. The permission catalog lives in code and is
seeded to the database — code and DB can never silently diverge.

## 3. Backend — modular monolith

Layering (per module, no cross-module repository access):

```
routes      → endpoint wiring + middleware chain per module
controller  → HTTP only: parse request, call service, shape response
service     → business rules, authorization checks, transaction orchestration
repository  → parameterized SQL via pg, always tenant- and branch-scoped
model       → domain entity + row-mapping types
```

Cross-cutting concerns are middlewares (`apps/backend/src/middlewares`):
`request-id → access-log (pino) → rate-limit → helmet-adjacent headers →
authenticate (JWT) → requirePermission → validate (Zod) → controller`.
Centralized error handler maps service errors to the response envelope.

Dependencies flow strictly downward; DI is constructor-based on service
classes (`new AuthService({ repo, tokens, audit })`), keeping modules
testable with fake repositories without a DI framework.

### 3.1 Modules

Phase 1 modules: `auth`, `organizations`, `branches`, `users`, `audit`.
Later phases append modules (`products`, `inventory`, `sales`, `purchases`,
`suppliers`, `customers`, `quotations`, `payments`, `cheques`, `accounting`,
`expenses`, `deliveries`, `reports`, `promotions`, `crm`, `ai`,
`notifications`, `sync`). A module may call another module's **service**
(never its repository) — e.g. `sales` orchestrates `inventory` and
`accounting` services inside one transaction.

### 3.2 Transactions and idempotency

`withTransaction(client, fn)` provides the unit of work; every write path
that spans more than one row (invoices + payments + stock ledger + journal
entries) runs inside it. Financial mutations require an `Idempotency-Key`
header: the `idempotency_keys` table stores request hash → response, keyed
per device, so retries after network failure return the original result
instead of duplicating money movement.

### 3.3 Migrations

Explicit, ordered, forward-only-by-default SQL files in
`src/database/migrations/NNNN_name.sql`, tracked in a `migrations` table,
applied by a minimal runner (`src/database/migrate.ts`). No ORM-generated
SQL ever ships. Rollback support exists for the last migration only, as a
developer convenience; production rollback is forward-fix.

## 4. Multi-tenancy

- **Model**: shared database, shared schema. Every business table carries
  `organization_id` (and most also `branch_id`), indexed first in composite
  indexes.
- **Application layer**: every repository query is written with an explicit
  `WHERE organization_id = $1` from the authenticated context. There is no
  "tenant-optional" query path — repositories require the context object.
- **Defense in depth — RLS**: tenant tables enable PostgreSQL row-level
  security; the DB role used by the API grants only to
  `app.current_tenant`-aware policies. On every transaction the pool helper
  executes `SET LOCAL app.current_tenant = <org uuid>` and
  `app.current_user = <user uuid>`; policies compare `organization_id` to
  that setting. An application bug that forgets a WHERE clause cannot leak
  another tenant's rows.
- **Tenant bootstrapping**: organization registration creates the org, its
  first branch, warehouse, and owner user in one transaction. Invoice
  numbering, tax and currency are per-organization settings
  (`application_settings`), defaults LKR / Asia/Colombo.

Isolation is enforced and **tested** per release: integration tests log in
as tenant A and assert 404/empty for tenant B resources (see acceptance
criteria).

## 5. Authentication and sessions

- **Password hashing**: Argon2id (`@node-rs/argon2`, prebuilt binaries;
  memory 19 MiB, iterations 2, parallelism 1 — OWASP 2024 baseline).
- **Cashier PIN**: separate Argon2id hash of a 4–6 digit PIN; a
  dedicated `POST /auth/pin/login` grants a POS session bound to a
  branch/device. PINs never unlock administrative endpoints (RBAC).
- **Tokens**: access JWT (15 min, org + user + branch claims, `jose`) and
  refresh token (14 d, 256-bit random, **stored only as SHA-256 hash** in
  `sessions`). Refresh rotation on every use; reuse of a rotated token
  revokes the whole session family (theft detection).
- **Sessions & devices**: each refresh token maps to a `sessions` row
  (device, IP, last seen). Users can list and revoke sessions; logout
  revokes one, "logout all" revokes all. Device registration binds a
  hardware/app UUID to the session for POS terminals.
- **Lockout & throttling**: failed password attempts increment a counter on
  `users` (DB-backed, survives restarts); 5 failures lock the account for
  15 minutes. A per-process rate limiter throttles auth endpoints by IP
  (Redis-backed limiter when the API scales beyond one process — Phase 7).
- **Password reset**: single-use, short-lived, Argon2-hashed reset token in
  the `password_resets` table (no email transport is wired in Phase 1 —
  tokens are returned by an admin-facing flow; SMTP/WhatsApp transport is a
  Phase 4+ `notifications` concern).

## 6. Authorization (RBAC)

- **Permission catalog** (`@hinton/shared-types`): fine-grained
  `resource.action` strings (e.g. `products.read`, `products.cost.view`,
  `sales.void`, `reports.financial.view`). Roles map to permission sets
  (`role_permissions`), and users get roles **optionally scoped to a branch**
  (`user_role_branches`) — a manager of Branch A has no power in Branch B.
- **8 default roles** seeded: Super Admin, Business Owner, Branch Manager,
  Accountant, Cashier, Inventory Manager, Sales Representative, Delivery
  Coordinator. Permission sets are fully editable per organization;
  defaults encode the spec's rules (cashier: no cost/profit visibility
  unless granted `products.cost.view` / `reports.financial.view`).
- **Enforcement**: `requirePermission('sales.void')` guards routes; services
  re-check sensitive invariants (margin floors, credit limits) so a stolen
  token + forged request still cannot cross business rules.
- **Menu-level hiding is UX, not security** — the desktop hides what the
  token's permission set lacks, but the API enforces everything.

## 7. Money, pricing, accounting

- **Representation**: PostgreSQL `NUMERIC(15,2)` for money,
  `NUMERIC(15,4)` for quantities. Node serializes to **strings**; all
  arithmetic goes through `@hinton/shared-utils` decimal helpers (integer
  minor units / string math). Floating point never touches a monetary
  value.
- **Costing**: weighted-average cost maintained on `inventory_balances`,
  with every completed sale storing its own COGS (`cost_amount` on the
  line item) so historical profit is immutable.
- **Double-entry**: `journal_entries` + `journal_entry_lines` with
  `CHECK (debits = credits)` enforced per entry and per period; every
  business event that moves money or value posts balanced entries through
  the `accounting` service. Reversals are new entries, never edits.
- **Tax**: SVAT/VAT rules are configuration (per-org tax codes on
  products/lines), and the spec's caveat applies: a qualified Sri Lankan
  accountant must review tax configuration before production use.

## 8. Offline POS strategy (Phase 5 — design committed)

- Terminal keeps an SQLite snapshot of catalog/pricing/stock and a
  durable **transactional outbox**; offline sales are cash-only and capped.
- Each offline transaction has a UUID `Idempotency-Key`; sync workers push
  with `POST /sync/batch`, the server replies per-item
  applied/duplicate/conflict.
- PostgreSQL remains authoritative; conflicts (e.g. stock oversold
  because another terminal sold meanwhile) are surfaced to an
  administrative reconciliation queue — never silently overwritten.

## 9. AI guardrails (Phase 6 — design committed)

The Hinton assistant (OpenAI SDK, server-side only) gets **no SQL access
and no raw credentials**. It may call only an allow-list of typed tools
(`get_sales_summary`, `get_reorder_recommendations`, …) that:

1. run fixed parameterized SQL with tenant + permission checks and bounded
   row limits,
2. compute all financial figures deterministically in services (the model
   narrates, never calculates),
3. tag answers with source date ranges, and clearly separate actuals,
   estimates and forecasts.

AI actions with financial effect (price changes, POs, messages) are
proposals requiring explicit human approval through normal, permissioned
endpoints. The OpenAI key never leaves the backend.

## 10. Desktop security model

- Electron: `contextIsolation: true`, `sandbox: true`,
  `nodeIntegration: false`, strict CSP, no remote content, navigation
  locked to app + API origins.
- Renderer ↔ main: typed IPC via a minimal `contextBridge` surface only
  (`window.hinton.*`). Renderer has no filesystem, shell, or printer
  access — printing/hardware run in main behind explicit channel names.
- Tokens: refresh token persists **only** via Electron `safeStorage`
  (OS keychain-encrypted) written by the main process; the renderer holds
  the short-lived access token in memory.
- All database access goes through the backend API — the desktop never
  connects to PostgreSQL.

## 11. Observability & operations

- pino structured JSON logs with request IDs, tenant/user IDs, and
  sensitive-field redaction; every audit-worthy event also goes to
  `audit_logs`.
- `GET /health` reports DB connectivity; deeper probes (queue lag, sync
  status) arrive with their phases.
- Backups: `pg_dump` nightly cron (documented in Phase 7 ops runbook),
  encrypted at rest; restore tested before pilot.

## 12. Decisions and rationale (ADR summary)

| Decision | Rationale |
|---|---|
| **Backend in plain JavaScript (ESM), not TypeScript** | Owner's explicit direction. Discipline substitutes for the compiler: JSDoc types on service boundaries, shared TS packages keep contracts typed, oxlint + smoke-import build check + full integration suite |
| Raw SQL via `pg`, no ORM | Spec-mandated; ERP needs exact control over locking, joins, and window queries; parameterized SQL only |
| RLS + explicit WHERE (dual) | Bugs shouldn't leak tenant data even if a WHERE is forgotten |
| Custom minimal migration runner | Explicit SQL files only; runner is ~100 lines, auditable, no framework lock-in |
| `@node-rs/argon2` | Argon2id with prebuilt native binaries — no node-gyp on customer Windows machines |
| `jose` for JWT | Maintained, TS-native, no crypto footguns |
| Refresh rotation with family revocation | Standard theft detection for token-revocation-required systems |
| Built shared packages (not TS-source imports) | One resolution strategy for NodeNext + Vite; no dual-emit edge cases |
| SQLite outbox (not direct writes) | Offline correctness: replayable, idempotent, conflict-surfacing |
| AI tools with fixed SQL | Spec: never unrestricted DB access or generated SQL |
