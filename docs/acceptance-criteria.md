# Hinton Retail — Acceptance Criteria

Criteria are binary and test-backed. "AC-Px.y" ids are referenced by the backlog and test suites.

## Phase 1 (implemented this session)

### Authentication & sessions
- **AC-P1.1** Login with correct credentials returns access + refresh tokens; wrong password returns 401 with a generic message (no user enumeration).
- **AC-P1.2** Refresh rotation: each `/auth/refresh` issues a new refresh token and invalidates the previous one; replaying a used refresh token returns 401 **and revokes the entire session family**.
- **AC-P1.3** Logout revokes the session; its refresh token fails afterwards. `logout-all` revokes every session of the user.
- **AC-P1.4** 5 consecutive failed logins lock the account for the configured window; a locked account returns 423 with `retryAfterMinutes` even with the correct password; correct login after expiry succeeds.
- **AC-P1.5** Passwords and PINs are stored as Argon2id hashes (verifiable in DB — no plaintext or reversible encoding anywhere).
- **AC-P1.6** Cashier PIN login on a registered POS device returns a session bound to the device's branch; the same session cannot invoke admin endpoints (403).
- **AC-P1.7** Password change/reset revokes other sessions and invalidates outstanding reset tokens (single use, 30-min expiry).
- **AC-P1.8** Every login/logout/refresh-revocation/lockout event lands in `audit_logs`.

### Tenancy
- **AC-P1.9** Organization registration creates org + first branch + warehouse + owner in one transaction (partial failure leaves nothing).
- **AC-P1.10** A user of org A receives 404 (not 403, no data) when addressing org B's branch/user/session by id; list queries never return other-org rows. Covered by automated tests.
- **AC-P1.11** Row-level security: with the tenant GUC unset (or set to another org), direct queries through the API role return zero foreign rows (defense in depth verified in tests).
- **AC-P1.12** Branch-scoped roles: a role granted for Branch A grants no authorization for Branch B resources.

### RBAC
- **AC-P1.13** The 8 default roles exist with the permission matrix from the spec; e.g. a plain Cashier role lacks `products.cost.view` and `reports.financial.view` by default.
- **AC-P1.14** Every guarded endpoint enforces a permission; a permission-less token gets 403 even when the route exists.
- **AC-P1.15** Permission catalog in code matches the seeded DB exactly (seed is idempotent and reports drift).

### Desktop
- **AC-P1.16** Electron starts with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and a strict CSP; renderer has no `require`/Node globals (verified by smoke check).
- **AC-P1.17** Refresh token persists only via `safeStorage` (OS keychain-encrypted blob), survives app restart, and is revoked server-side on logout.
- **AC-P1.18** Login screen → dashboard with collapsible sidebar (19 spec sections), light/dark theme persists across restarts.
- **AC-P1.19** Sidebar shows only sections the token's permissions allow; hidden sections are still 403 at the API level.
- **AC-P1.20** Dashboard shows only real Phase 1 data (org/branch/user/session stats); unavailable KPIs render explicit "available after Phase N" empty states — **no fabricated numbers**.
- **AC-P1.21** Session management page lists active sessions and can revoke each.

### Platform
- **AC-P1.22** `pnpm lint`, `pnpm test`, `pnpm build` all green on a clean install (`pnpm typecheck` covers the TypeScript workspaces: shared packages + desktop; the backend is JavaScript and is smoke-import-checked by its build).
- **AC-P1.23** Backend tests run against an isolated scratch database (created/dropped by the suite, never the dev DB); when no database is configured they self-skip with guidance instead of failing; migrations apply cleanly from zero.
- **AC-P1.24** All API responses follow the envelope; errors carry requestId; 401/403/404 shapes match `docs/api-contracts.md`.
- **AC-P1.25** `/health` reflects real DB connectivity; Swagger UI renders at `/api/docs`.
- **AC-P1.26** Seeded data represents W L PERERA HARDWARE STORES realistically (2 branches, owner/manager/cashier) and is separate from production migrations.

## Phase 2 — Core POS (entry gate for next session)
- Catalog CRUD + bulk import/export with validation errors reported per row.
- Immutable stock ledger: every balance change has exactly one movement row; balance_after is consistent; unauthorized negative stock is rejected (unless explicitly permitted per setting).
- Invoice creation is atomic: invoice + items + payments + movements + (Phase 3: journal) succeed or fail together; duplicate `Idempotency-Key` returns the original invoice, no double charge.
- Discounts below margin floor require manager approval (server-enforced); voids/returns never edit a completed invoice.
- Receipt prints on ESC/POS thermal and A4 with correct totals.

## Phase 3 — Financials
- Every business event posts balanced journal entries (sum of debits = sum of credits per entry, enforced in DB).
- P&L, trial balance, balance sheet, cash-flow tie out against a seeded scenario with known-correct figures.
- Credit sale over the approved limit is rejected without a permissioned override.
- Cheque duplicate numbers rejected per bank account + direction; PDC amounts excluded from available bank funds until cleared.

## Phase 4 — Business operations
- Quotations: full lifecycle (draft → sent → accepted/rejected/expired → converted) with immutable revision snapshots; prices always recomputed from DB tier prices (client prices never trusted); conversion creates a real POS sale and links `convertedInvoiceId`; converting twice returns 409.
- Quotation revise preserves the original customer, price tier, delivery charge and validity window when the client omits them.
- Deliveries: dispatch reserves outstanding stock; partial POD posts `sale` movements per delivered line and releases reservations; failed runs release reservations and can be rebooked; POD capture records receiver + NIC.
- Promotions: bundle/package types require a bundle price; anchor product must be among the selected products; margin floors recorded; past `endsOn` promotions auto-end lazily on list.
- CRM: duplicate lead phones rejected per org; lead pipeline advances only through defined statuses; follow-ups log channel + summary + next date; inactive customer list computes recency + lifetime value.
- Notifications: generation scans low stock, cheque maturity, credit overdue and sync conflicts; duplicate alerts suppressed per (kind, refId, day); unread count served for the desktop bell; counter role can read but not write Phase 4 operations.

## Phase 5 — Offline-First POS
- Offline: sales created offline sync exactly once (idempotent), conflicts surface in reconciliation UI, stock can't go silently negative.

## Phase 6 — Hinton AI
- Every financial/business figure in any AI answer is computed by deterministic tenant-scoped SQL tools — the optional LLM layer is narration-only and fails closed to the deterministic answer.
- Every tool call is permission-gated at execution time and logged to `ai_tool_logs` with arguments, row count and latency.
- State-changing proposals (reorder etc.) only create PENDING recommendations; approve/reject requires `ai.actions.approve` and is the sole mutation path; deciding twice returns 409.
- Chat answers are labelled with an answer kind (actuals / forecast / recommendation / explanation); forecasts disclose their statistical nature.
- Counter/cashier role has no access to any `/ai` route (403 across conversations, tools, recommendations, reports).
- Automated reports are RBAC-trimmed per section and stored as immutable system conversations.

## Phase 7 — Production readiness
- `pnpm audit:prod` reports 0 known vulnerabilities on the release branch; dev-only advisories are tracked and batched.
- 10 concurrent cash sales produce 10 unique invoices, exactly 10× qty of stock decrements, and 10 balanced journal entries; idempotent replays return the original invoice without re-billing or re-decrementing.
- Backups are custom-format dumps with checksums; the restore drill verifies checksum → restore → balanced journals, zero trial-balance net, FORCE RLS on all tenant tables, and core row counts.
- Installers build for macOS (dmg arm64+x64) and Windows (NSIS) with electron-updater wired to a configurable feed; signing certificates are required before customer distribution.
- Accounting sign-off, hardware bench test and the two-week pilot are recorded before declaring production cutover (docs: accounting-review, hardware-bench-test, pilot-runbook).
