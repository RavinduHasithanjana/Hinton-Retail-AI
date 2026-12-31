import { validationFailed } from '../utils/errors.js';

/**
 * Zod validation middleware factory. Validates and REPLACES the request
 * part (body/query/params) with the parsed result (defaults applied,
 * transforms run). Failures become 422 VALIDATION_ERROR with field details.
 *
 * @param {'body'|'query'|'params'} part
 * @param {z.ZodType} schema
 */
export function validate(part, schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req[part]);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      return next(validationFailed(details));
    }
    if (part === 'query') {
      // Express 5 exposes req.query as a prototype getter that re-parses on
      // every access — mutating the returned object is silently discarded.
      // Shadow it with an own value property holding the parsed result.
      const original = req.query;
      const parsed = result.data;
      // Preserve any query keys the schema did not touch (additive, safe).
      const merged = { ...original, ...parsed };
      Object.defineProperty(req, 'query', { value: merged, configurable: true });
    } else {
      req[part] = result.data;
    }
    next();
  };
}
