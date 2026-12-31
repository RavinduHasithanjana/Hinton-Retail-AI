/** API envelope + pagination types (see docs/api-contracts.md). */

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ApiSuccess<T> {
  data: T;
  meta?: { pagination?: PaginationMeta };
}

export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'ACCOUNT_LOCKED'
  | 'RATE_LIMITED'
  | 'IDEMPOTENCY_REPLAY'
  | 'INTERNAL';

export interface ApiErrorDetail {
  path?: string;
  message: string;
  retryAfterMinutes?: number;
}

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string;
    requestId: string;
    details?: ApiErrorDetail[];
  };
}

/** Sortable/list query parameters parsed by validation schemas. */
export interface ListQuery {
  page: number;
  pageSize: number;
  sortBy?: string;
  search?: string;
}
