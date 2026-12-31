/**
 * Typed application errors → mapped to the API error envelope by the
 * centralized error handler. Services throw these; controllers never
 * construct HTTP responses for failures directly.
 */

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Array<object>} [details]
   */
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const unauthenticated = (message = 'Authentication required') =>
  new ApiError(401, 'UNAUTHENTICATED', message);

export const forbidden = (message = 'You do not have permission to do that') =>
  new ApiError(403, 'FORBIDDEN', message);

export const notFound = (message = 'Resource not found') =>
  new ApiError(404, 'NOT_FOUND', message);

export const conflict = (message) => new ApiError(409, 'CONFLICT', message);

export const accountLocked = (retryAfterMinutes, message = 'Account temporarily locked') =>
  new ApiError(423, 'ACCOUNT_LOCKED', message, [{ retryAfterMinutes }]);

export const validationFailed = (details, message = 'Validation failed') =>
  new ApiError(422, 'VALIDATION_ERROR', message, details);

/** Postgres error code → ApiError mapping for common integrity violations. */
export function fromPgError(err) {
  if (err && typeof err === 'object' && 'code' in err) {
    if (err.code === '23505') return conflict('Duplicate value conflicts with existing data');
    if (err.code === '23503') return conflict('Referenced record does not exist');
    if (err.code === '23514')
      return new ApiError(422, 'VALIDATION_ERROR', 'Data violates a business rule');
  }
  return null;
}
