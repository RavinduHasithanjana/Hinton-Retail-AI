# Hinton Retail — Technical Risks & Dependencies

| # | Risk / dependency | Impact | Mitigation |
|---|---|---|---|
| 1 | **Financial correctness bugs** (wrong totals, rounding, COGS drift) destroy trust and are hard to detect once live | Critical | `NUMERIC`-only money, decimal-safe helpers, per-line historical COGS, balanced-entry constraint, extensive calculation tests, accountant review gate in Phase 7 |
| 2 | **Tenant data leak** across organizations in a multi-tenant SaaS | Critical | Dual enforcement: explicit `organization_id` scoping in every repository **plus** RLS; tenant-isolation integration tests in every phase; 404-not-403 on foreign resources to prevent probing |
| 3 | **Offline sync conflicts** corrupt sales or stock | Critical (Phase 5) | PostgreSQL is sole source of truth; device-scoped idempotency keys; per-item sync results; conflicts land in a reconciliation queue — never auto-overwritten; offline sales restricted to safe cash-only rules |
| 4 | **Electron security regression** (renderer escaping sandbox, IPC misuse) | Critical for a desktop product shipping to customers | Locked browser-window config (contextIsolation, sandbox, no node integration, strict CSP), typed minimal IPC surface, no remote content; add pen-testing checklist to Phase 7 |
| 5 | **Auth token theft / refresh replay** | High | Short access TTL, refresh rotation with family revocation on reuse, Argon2id, DB-backed lockout, secure OS-keychain storage in desktop, rate limits on auth endpoints |
| 6 | **Sri Lankan tax rules (SVAT/VAT) misconfigured** | High (legal/financial) | Tax is configuration, not code; flagged for sign-off by a qualified SL accountant before production; explicit disclaimer in UI until validated |
| 7 | **Native dependency builds** (`@node-rs/argon2`, Electron, printer drivers) on Windows shop PCs | High for installer reliability | Prebuilt-binary packages chosen; only `electron`, `esbuild`, `@node-rs/argon2` allow postinstall scripts (pnpm allowlist); hardware bench test in Phase 7 |
| 8 | **POS latency** (scan → line item must feel instant) | High | Keyboard-first UI, indexed barcode/SKU lookup, no joins on the hot path, pool sizing tuned, load test in Phase 7 (concurrent sales test mandated by spec) |
| 9 | **AI producing wrong financial figures or leaking data** | High (Phase 6) | No raw DB access / no generated SQL — typed tools with fixed parameterized SQL, permission + tenant checks per call, deterministic service-side math, bounded rows, tool-call audit log, human approval for all mutations |
| 10 | **WhatsApp Business API compliance** (consent, opt-out, template approval) | Medium-High (Phase 4) | Consent + opt-out records, pre-approved templates only, campaign history, no promotional sends without explicit authorization (spec-mandated) |
| 11 | **PostgreSQL as single point of failure** for POS uptime | High | Offline mode (Phase 5) keeps cash sales working; automated nightly encrypted `pg_dump` + tested restore; health checks |
| 12 | **Schema churn** as Phase 2–6 tables land | Medium | Forward-only explicit migrations; ERD is the design contract; migrations reviewed per phase; no ORM-generated schema drift |
| 13 | **Redis dependency creep** before jobs exist | Low | Redis provisioned in compose from day one but only consumed from Phase 2+ (BullMQ), so backend runs fine without it in Phase 1 |
| 14 | **Multi-branch data volume growth** (stock_movements, audit_logs, journal lines) | Medium | Composite indexes leading with org/branch/date; monthly partitioning of `stock_movements`/`audit_logs` planned when pilot volumes are known; archive policy documented |
| 15 | **Pilot staff bypassing workflows** (discount approvals, credit limits) | Medium | Permissioned workflows are server-enforced; audit trail surfaces violations; training + simple UX to reduce temptation |
| 16 | **Dev-environment divergence** (this machine has no Docker) | Low | docker-compose.yml is the canonical infra; Homebrew Postgres path documented in README; CI runs the same migration + test suite |

## Key external dependencies

- PostgreSQL 16 (source of truth; RLS + `NUMERIC` + `gen_random_uuid` required)
- Redis 7 (Phase 2+: BullMQ, rate limiting at scale, Socket.IO adapter)
- OpenAI API (Phase 6+; key server-side only)
- WhatsApp Business API (Phase 4+; requires approved templates + consent registry)
- Electron + Chrome runtime (desktop shipping vehicle; OS keychain via `safeStorage`)
