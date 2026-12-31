-- Hinton Retail — Phase 1 foundation: tenancy, identity, RBAC, sessions, audit.
-- Compatible with PostgreSQL >= 12 (gen_random_uuid via pgcrypto fallback;
-- UNIQUE NULLS NOT DISTINCT replaced by equivalent partial unique indexes).

BEGIN;

-- gen_random_uuid(): built in from PG13; on PG12 it needs pgcrypto. Try the
-- extension (works when the role may create it); if not permitted, fall back
-- to an insecure-random UUID ONLY for dev/pilot use and warn loudly.
-- (For production on PG12, an admin should run: CREATE EXTENSION pgcrypto;)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION 'pgcrypto unavailable: run CREATE EXTENSION pgcrypto AS a superuser, or upgrade to PostgreSQL 13+';
END $$;

-- ============ organizations ============
CREATE TABLE organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  legal_name text,
  slug text NOT NULL,
  registration_no text,
  tax_number text,
  default_currency text NOT NULL DEFAULT 'LKR',
  default_timezone text NOT NULL DEFAULT 'Asia/Colombo',
  phone text,
  email text,
  address text,
  logo_url text,
  subscription_plan text NOT NULL DEFAULT 'trial',
  subscription_status text NOT NULL DEFAULT 'trialing',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Slug is the tenant login key: globally unique, case-insensitive.
CREATE UNIQUE INDEX organizations_slug_key ON organizations (lower(slug));

-- ============ branches ============
CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  code text NOT NULL,
  name text NOT NULL,
  phone text,
  address text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

-- ============ warehouses ============
CREATE TABLE warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id), -- NULL = shared across branches
  code text NOT NULL,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

-- ============ users ============
-- Exempt from RLS: login resolves the user from (org slug, email) before a
-- tenant context exists. All application queries scope by organization_id.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  email text NOT NULL,
  full_name text NOT NULL,
  phone text,
  password_hash text, -- argon2id; NULL only for PIN-only users
  pin_hash text,      -- argon2id; cashier quick login
  is_active boolean NOT NULL DEFAULT true,
  is_super_admin boolean NOT NULL DEFAULT false,
  must_change_password boolean NOT NULL DEFAULT false,
  failed_login_count int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  password_changed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Email is unique per organization, case-insensitive.
CREATE UNIQUE INDEX users_org_email_key ON users (organization_id, lower(email));
CREATE INDEX users_active_idx ON users (organization_id, is_active) WHERE is_active;

-- ============ password resets ============
-- Exempt from RLS: resolved by high-entropy token before tenant context.
CREATE TABLE password_resets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id),
  token_hash text NOT NULL, -- sha256 of a 256-bit random token
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_resets_token_idx ON password_resets (token_hash);

-- ============ RBAC ============
CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations (id), -- NULL = system default template
  key text NOT NULL,
  name text NOT NULL,
  description text,
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Partial unique indexes replace UNIQUE NULLS NOT DISTINCT (PG<15):
  -- exactly one system role per key, and one org-scoped role per (org, key).
  UNIQUE (organization_id, key)
);
-- system roles: organization_id IS NULL
CREATE UNIQUE INDEX roles_system_key_unique
  ON roles (key) WHERE organization_id IS NULL;
-- tenant roles: standard composite uniqueness already covers non-NULL orgs

CREATE TABLE permissions (
  key text PRIMARY KEY,
  description text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE role_permissions (
  role_id uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  permission_key text NOT NULL REFERENCES permissions (key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

-- user_role_branches: role grants, optionally scoped to one branch.
-- (NULL branch_id = grant applies in every branch of the organization.)
CREATE TABLE user_role_branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_id uuid NOT NULL REFERENCES roles (id),
  branch_id uuid REFERENCES branches (id) ON DELETE CASCADE,
  granted_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Partial unique indexes replace UNIQUE NULLS NOT DISTINCT (PG<15):
  -- a (user, role) pair can be granted for the whole org (branch IS NULL)
  -- exactly once, and once per specific branch — never duplicated.
  UNIQUE (user_id, role_id, branch_id)
);
CREATE UNIQUE INDEX user_role_branches_global_unique
  ON user_role_branches (user_id, role_id) WHERE branch_id IS NULL;
CREATE INDEX user_role_branches_user_idx ON user_role_branches (user_id);

-- ============ devices ============
-- Exempt from RLS: POS terminals identify themselves by device_key before
-- any user/tenant is authenticated.
CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  branch_id uuid REFERENCES branches (id),
  device_key text NOT NULL,
  name text NOT NULL,
  device_kind text NOT NULL DEFAULT 'desktop'
    CHECK (device_kind IN ('pos_terminal', 'desktop')),
  app_version text,
  registered_by_user_id uuid REFERENCES users (id),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX devices_org_key ON devices (organization_id, device_key);

-- ============ sessions ============
-- Exempt from RLS: refresh tokens are resolved by hash before tenant context.
-- One row per login; refresh rotation rewrites refresh_token_hash and keeps
-- the previous hash for reuse detection.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations (id),
  user_id uuid NOT NULL REFERENCES users (id),
  device_id uuid REFERENCES devices (id),
  branch_id uuid REFERENCES branches (id), -- set for PIN logins (terminal branch)
  login_method text NOT NULL CHECK (login_method IN ('password', 'pin')),
  refresh_token_hash text NOT NULL,
  previous_refresh_hash text,
  rotation_count int NOT NULL DEFAULT 0,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  UNIQUE (refresh_token_hash)
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);

-- ============ audit logs (append-only) ============
-- organization_id NULL allows platform-level events; RLS admits those rows.
CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations (id),
  user_id uuid REFERENCES users (id),
  branch_id uuid REFERENCES branches (id),
  action text NOT NULL,
  entity_type text,
  entity_id text,
  request_id text,
  ip text,
  before jsonb,
  after jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_time_idx ON audit_logs (organization_id, created_at DESC);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id);
-- Append-only: no UPDATEs or DELETEs are ever issued by the application.

-- ============ application settings (per org) ============
CREATE TABLE application_settings (
  organization_id uuid NOT NULL REFERENCES organizations (id),
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_by uuid REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, key)
);

-- ============ Row-level security (defense in depth) ============
-- Tenant tables enforce organization_id against the transaction-local GUC.
-- The API role is NOT BYPASSRLS; FORCE makes even the table owner obey.

ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE branches FORCE ROW LEVEL SECURITY;
CREATE POLICY branches_tenant ON branches
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE warehouses FORCE ROW LEVEL SECURITY;
CREATE POLICY warehouses_tenant ON warehouses
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE user_role_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_role_branches FORCE ROW LEVEL SECURITY;
CREATE POLICY user_role_branches_tenant ON user_role_branches
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

ALTER TABLE application_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY application_settings_tenant ON application_settings
  USING (organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);

-- audit_logs keeps RLS but admits platform rows (organization_id IS NULL);
-- normal listings still require an active tenant GUC to see tenant rows.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_logs_tenant ON audit_logs
  USING (
    organization_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
    OR organization_id IS NULL
  );

COMMIT;

-- +migrate down
BEGIN;
DROP TABLE IF EXISTS application_settings, audit_logs, sessions, devices,
  user_role_branches, role_permissions, permissions, roles,
  password_resets, users, warehouses, branches, organizations CASCADE;
COMMIT;
