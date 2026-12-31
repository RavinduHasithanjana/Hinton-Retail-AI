# Hinton Retail

AI-powered hardware POS and ERP for **W L PERERA HARDWARE STORES** (Sri Lanka), built for production piloting and future commercialization as a multi-tenant SaaS product by WSP.

## Status

**Phase 1 — Foundation** (see [docs/backlog.md](docs/backlog.md) for the full roadmap):

- [x] pnpm monorepo (apps + shared packages)
- [x] Backend modular monolith (Express + plain JavaScript ESM + raw parameterized SQL on PostgreSQL)
- [x] Authentication: Argon2id passwords, cashier PIN login, access/refresh JWT with rotation + revocation, sessions, devices, account lockout
- [x] Multi-tenancy: organizations, branches, warehouses, strict tenant scoping + PostgreSQL row-level security (defense in depth)
- [x] RBAC: 8 default roles, granular permission catalog, branch-level grants
- [x] Audit logging of auth and administration events
- [x] Electron desktop shell (React + TypeScript + Tailwind + shadcn/ui style), login, dashboard layout, session management
- [ ] Phases 2–7: POS billing, inventory, purchasing, financials, quotations, deliveries, CRM, offline mode, Hinton AI (see backlog)

## Repository layout

```
hinton-retail/
  apps/
    backend/     Express + JavaScript (ESM) API, PostgreSQL migrations/seeds, tests
    desktop/     Electron + React + TypeScript (electron-vite)
  packages/      TypeScript source, compiled to dist/ and consumed by BOTH apps
    shared-types/   Domain types, API envelopes, permission catalog (single source of truth)
    validation/     Zod schemas shared by backend and desktop
    shared-utils/   Decimal-safe money helpers, Asia/Colombo date utils
  docs/           Architecture, ERD, API contracts, backlog, risks, acceptance criteria
  infrastructure/ docker-compose.yml (PostgreSQL 16 + Redis 7)
```

**Language decision:** the backend is plain modern JavaScript (ESM, Node ≥ 20)
per the owner's direction; the shared packages and the desktop app remain
TypeScript, and the backend consumes the compiled package output — so the
permission catalog and validation rules still have exactly one source of truth.

## Getting started

Requires Node ≥ 20 and pnpm ≥ 10.

```bash
# 1. Install dependencies
pnpm install

# 2. Start PostgreSQL + Redis
#    With Docker:
docker compose -f infrastructure/docker-compose.yml up -d
#    Without Docker (Homebrew):
brew install postgresql@16 redis
brew services start postgresql@16
psql postgres -c "CREATE ROLE hinton LOGIN PASSWORD 'hinton_dev_password' CREATEDB;"
psql postgres -c "CREATE DATABASE hinton_dev OWNER hinton;"

# 3. Configure environment
cp .env.example apps/backend/.env

# 4. Run migrations + development seed data
pnpm db:migrate
pnpm db:seed

# 5. Run the API and the desktop app (two terminals)
pnpm dev:backend
pnpm dev:desktop
```

The backend serves at `http://localhost:4000/api/v1` with Swagger UI at
`http://localhost:4000/api/docs`. Default seeded logins are printed by the seed
script (owner / branch manager / cashier — see `apps/backend/src/seeds`).

## Quality gates

```bash
pnpm typecheck   # tsc for the TypeScript workspaces (shared packages + desktop)
pnpm lint        # oxlint across apps and packages
pnpm test        # backend unit + integration tests (integration auto-skips without a DB)
pnpm build       # build every workspace (shared packages compile; backend smoke-imports; desktop bundles)
```

## Principles

1. **Data integrity and financial accuracy first** — parameterized SQL only, `NUMERIC` for money (never floats), immutable ledgers, idempotency keys.
2. **Tenant isolation is non-negotiable** — every business record is organization-scoped, backed by RLS.
3. **No fake data** — the UI never presents mock or AI-invented numbers as business records.
4. **Incremental delivery** — each phase is complete and tested before the next begins.
# Hinton-Retail-AI
