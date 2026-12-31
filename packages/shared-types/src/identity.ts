/** Identity, tenancy and auth DTOs shared by backend and desktop. */

export interface Organization {
  id: string;
  name: string;
  legalName: string | null;
  slug: string;
  registrationNo: string | null;
  taxNumber: string | null;
  defaultCurrency: string;
  defaultTimezone: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  logoUrl: string | null;
  subscriptionPlan: string;
  subscriptionStatus: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface Branch {
  id: string;
  organizationId: string;
  code: string;
  name: string;
  phone: string | null;
  address: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface Warehouse {
  id: string;
  organizationId: string;
  branchId: string | null;
  code: string;
  name: string;
  isActive: boolean;
  createdAt: string;
}

export interface UserSummary {
  id: string;
  organizationId: string;
  email: string;
  fullName: string;
  phone: string | null;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  roles: Array<{ id: string; key: string; name: string; branchId: string | null }>;
}

export interface SessionInfo {
  id: string;
  userId: string;
  deviceId: string | null;
  deviceName: string | null;
  branchId: string | null;
  loginMethod: 'password' | 'pin';
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  isCurrent?: boolean;
}

export interface DeviceInfo {
  id: string;
  organizationId: string;
  branchId: string | null;
  name: string;
  deviceKind: 'pos_terminal' | 'desktop';
  deviceKey: string;
  appVersion: string | null;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface Role {
  id: string;
  organizationId: string | null;
  key: string;
  name: string;
  description: string;
  isSystem: boolean;
}

export interface RoleWithPermissions extends Role {
  permissions: string[];
}

/** Authenticated context embedded in the access token. */
export interface TokenClaims {
  sub: string; // user id
  org: string; // organization id
  branch: string | null; // branch bound to this session (PIN logins)
  session: string; // session id
  method: 'password' | 'pin';
  isSuperAdmin: boolean;
}

/** Response of GET /auth/me. */
export interface AuthMe {
  user: UserSummary;
  organization: Organization;
  branch: Branch | null;
  permissions: string[];
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  mustChangePassword: boolean;
  user: Pick<UserSummary, 'id' | 'organizationId' | 'email' | 'fullName'>;
}

export interface AuditLogEntry {
  id: string;
  organizationId: string | null;
  userId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  requestId: string | null;
  ip: string | null;
  before: unknown;
  after: unknown;
  createdAt: string;
}

/** Branch code + name pairs for pickers. */
export interface BranchOption {
  id: string;
  code: string;
  name: string;
}
