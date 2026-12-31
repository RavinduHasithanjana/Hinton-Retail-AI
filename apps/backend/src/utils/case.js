/**
 * Response serialization: database rows are snake_case; the API contract and
 * the shared TypeScript types are camelCase. `deepCamel` converts plain
 * objects/arrays recursively and leaves everything else untouched.
 */

const CAMEL_RE = /_([a-z])/g;

function camelKey(key) {
  return key.replace(CAMEL_RE, (_, c) => c.toUpperCase());
}

export function deepCamel(value) {
  if (Array.isArray(value)) return value.map(deepCamel);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[camelKey(k)] = deepCamel(v);
    }
    return out;
  }
  return value;
}
