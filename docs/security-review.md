# Security Review — Hinton Retail (Phase 7)

Last reviewed: 2026-12-17 · Reviewer: engineering (automated checks below) — **external penetration test pending before public SaaS launch.**

## 1. Dependency audit (automated)

| Command | Scope | Result |
|---|---|---|
| `pnpm audit:prod` | Production dependency tree (backend + desktop runtime) | **0 known vulnerabilities** |
| `pnpm audit` | Full tree incl. dev tooling | 3 moderate (vitest < 4.1.11 dev-only, test-runner chain — never shipped) |

Hardening already applied:

- `pnpm-workspace.yaml` **override** forces `tinypool >= 2.1.2` (GHSA-5gmw-xhrv-c9v3 / GHSA-85c8-ppgw-ccpr — worker-pool RCE) regardless of what vitest resolves.
- **Electron upgraded 39 → 42.11.6** (GHSA-h3v5-h239-pg29 Chromium GPU frame-geometry and all majors-past-EOL advisories). Electron 42 is inside the vendor support window; the upgrade policy below keeps it there.
- `allowBuilds` allow-list in `pnpm-workspace.yaml`: only signed native modules (`electron`, `esbuild`, `@node-rs/argon2`, `@tailwindcss/oxide`) may run postinstall scripts — supply-chain script execution is denied by default.

Upgrade policy: `pnpm audit:prod` must report **0** on every release branch. Dev-only advisories are batched into scheduled tooling upgrades unless a critical RCE lands (then immediate).

## 2. Threat model (STRIDE summary)

| # | Threat | Vector | Mitigation (implemented + verified by tests) |
|---|---|---|---|
| T1 | Cross-tenant data leak | Any tenant-scoped query | `organization_id` on every table + **FORCE RLS** with `app.current_tenant` GUC; pool contract re-arms the GUC per statement; `systemQuery` allowed only on the RLS-exempt list (users/sessions/devices/organizations/roles/permissions/migrations/password_resets). Tenant-isolation integration tests in `auth-rbac.test.js`. |
| T2 | Privilege escalation via API | Missing permission check | 57-permission catalog enforced by `requirePermission` on **every** route; desktop `RequirePerm` mirrors it (UX only). Counter role proven blocked from financial/accounting/purchasing/AI endpoints (`auth-rbac`, `phase4-ops`, `ai-ops` suites). |
| T3 | Credential attacks | Brute force / weak hashing | Argon2id (`@node-rs/argon2`); DB-backed lockout (5 attempts / 15 min, survives restarts) + in-process rate limiting; refresh-token **rotation with hashing and revocation**; PIN login device-bound + branch-bound. |
| T4 | Token theft | XSS / storage | Access token **memory-only**; refresh token in Electron `safeStorage` (OS keychain); strict CSP in the renderer; `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`. |
| T5 | Financial falsification | Client-side price tampering | POS **never trusts client prices** — every sale/quote re-prices from DB tier prices; double-entry journal balance enforced by deferred constraint trigger at COMMIT; completed invoices immutable (void/return only). |
| T6 | Offline abuse | Duplicate/conflicting offline sales | Device-scoped idempotency keys + `UNIQUE(organization_id, idempotency_key)`; conflicts (price drift, insufficient stock) land in an admin-only reconciliation queue; stock can't go silently negative. |
| T7 | AI over-reach | Model inventing figures / mutating state | Every figure computed by deterministic tenant-scoped SQL tools; every tool call permission-gated and logged (`ai_tool_logs` with rows + latency); optional LLM is a **narrator only** (fails closed to the deterministic answer); state changes require human approval via `ai.actions.approve`. |
| T8 | Secrets leakage | Config/logs/chat | Secrets only in git-ignored `.env`; pino redaction for authorization/password/PIN/token fields; seed refuses `NODE_ENV=production`; this repo's DB password was rotated after exposure during development. |
| T9 | Transport attacks | MITM on WAN DB / API | `sslmode=require` to PostgreSQL (pin CA for production — see open items); HTTPS terminates at the deployment edge (HSTS + `trust proxy=1` in production only). |
| T10 | Supply chain | Malicious package/postinstall | pnpm lockfile + allow-listed native builds (above); production image installs with `--frozen-lockfile`. |

## 3. Security checklist (release gate)

- [x] `pnpm audit:prod` = 0
- [x] RLS enabled + FORCE on every tenant table (migrations 0001–0009)
- [x] Permission guard on 100% of routes (grep audit: every `router.*` has `requirePermission` or is an exempt health/auth route)
- [x] Lockout, rate limiting, refresh rotation, session revocation — covered by `auth-rbac.test.js`
- [x] Electron: contextIsolation, sandbox, no nodeIntegration, strict CSP, safeStorage tokens
- [x] Money: string decimal math end-to-end (no float arithmetic on money)
- [x] Immutability: stock ledger INSERT-only; completed invoices immutable; voids/returns are linked new records
- [x] Audit log for every financial/ops/AI mutation (`recordAudit`)
- [x] Offline idempotency + conflict queue (`offline-sync.test.js`)
- [ ] External penetration test (pre-SaaS, third party)
- [ ] PostgreSQL server CA pinned in production connection string
- [ ] Installer code-signing certificates issued (see packaging.md)

## 4. Open items → owners

1. **Pen test** (external, before multi-tenant SaaS onboarding) — WSP security partner.
2. **CA pinning** for the managed Postgres provider — ops, one line in `DATABASE_URL`.
3. **Code-signing certs** (Apple Developer ID + Windows EV/OV) for signed installers + auto-update trust — WSP.
4. Rotate the development DB password on a calendar schedule (it was shared in chat once during development and rotated then; treat chat as compromised by default).
