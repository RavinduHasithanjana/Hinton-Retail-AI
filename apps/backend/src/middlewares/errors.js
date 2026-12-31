import { z } from 'zod';
import { ApiError, fromPgError } from '../utils/errors.js';

/**
 * Centralized error handler: everything thrown downstream maps to the API
 * error envelope (docs/api-contracts.md §1). Unknown errors are logged
 * with the request id and reported as opaque 500s — internals never leak.
 */
export function errorHandler(logger) {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    let apiErr = err;
    if (err instanceof z.ZodError) {
      apiErr = new ApiError(
        422,
        'VALIDATION_ERROR',
        'Validation failed',
        err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    } else if (!(err instanceof ApiError)) {
      const pgMapped = fromPgError(err);
      if (pgMapped) {
        apiErr = pgMapped;
      } else if (err && typeof err === 'object' && 'status' in err && 'code' in err) {
        // Plain objects thrown by guards ({status, code, message}).
        apiErr = new ApiError(err.status, err.code, err.message ?? 'Request failed');
      } else {
        logger.error(
          { err, requestId: req.requestId },
          'unhandled error',
        );
        apiErr = new ApiError(500, 'INTERNAL', 'Something went wrong');
      }
    }

    const body = {
      error: {
        code: apiErr.code ?? 'INTERNAL',
        message: apiErr.message ?? 'Something went wrong',
        requestId: req.requestId ?? 'unknown',
        ...(apiErr.details ? { details: apiErr.details } : {}),
      },
    };
    res.status(apiErr.status ?? 500).json(body);
  };
}
