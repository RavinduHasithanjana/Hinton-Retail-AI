/**
 * Exact 4-decimal-place arithmetic on decimal strings (quantities, unit
 * costs, weighted averages). All math is bigint at 1e4 scale — never float.
 * Mirrors the 2dp money helpers in @hinton/shared-utils.
 */

const RE4 = /^-?\d{1,14}(\.\d{1,4})?$/;

export function isValidDecimal4(v) {
  return typeof v === 'string' && RE4.test(v);
}

/** @returns {bigint} value × 10^4 */
export function toScaled4(v) {
  if (!RE4.test(v)) throw new Error(`Invalid decimal4: ${v}`);
  const negative = v.startsWith('-');
  const abs = negative ? v.slice(1) : v;
  const parts = abs.split('.');
  const whole = parts[0] ?? '';
  const frac = (parts[1] ?? '').padEnd(4, '0').slice(0, 4);
  const scaled = BigInt(whole) * 10000n + BigInt(frac);
  return negative ? -scaled : scaled;
}

/** @param {bigint} s value × 10^4 @returns {string} */
export function fromScaled4(s) {
  const negative = s < 0n;
  const abs = negative ? -s : s;
  const whole = abs / 10000n;
  const frac = (abs % 10000n).toString().padStart(4, '0');
  const r = `${whole}.${frac}`;
  return negative ? `-${r}` : r;
}

/** a + b (4dp, exact) */
export function add4(a, b) {
  return fromScaled4(toScaled4(a) + toScaled4(b));
}

/** a − b (4dp, exact) */
export function sub4(a, b) {
  return fromScaled4(toScaled4(a) - toScaled4(b));
}

/** a × b rounded half-up to 4dp */
export function mul4(a, b) {
  const A = toScaled4(a);
  const B = toScaled4(b);
  const negative = A < 0n !== B < 0n;
  const absA = A < 0n ? -A : A;
  const absB = B < 0n ? -B : B;
  const product = absA * absB; // scale 1e8
  const q = (product + 5000n) / 10000n; // half-up back to 1e4
  const r = fromScaled4(q);
  return negative ? `-${r}` : r;
}

/** a ÷ b rounded half-up to 4dp (b ≠ 0) */
export function div4(a, b) {
  const A = toScaled4(a);
  const B = toScaled4(b);
  if (B === 0n) throw new Error('decimal4 division by zero');
  const negative = A < 0n !== B < 0n;
  const absA = A < 0n ? -A : A;
  const absB = B < 0n ? -B : B;
  const q = (absA * 10000n + absB / 2n) / absB; // (a/b) at 1e4, half-up
  const r = fromScaled4(q);
  return negative ? `-${r}` : r;
}

/** Round a decimal string to exactly 4dp (half-up). */
export function round4(v) {
  return fromScaled4(toScaled4(v));
}

/**
 * Weighted-average cost after receiving `qty` at `unitCost` into a pool of
 * `oldQty` at `oldAvg`. All inputs 4dp strings.
 */
export function weightedAverageCost(oldQty, oldAvg, qty, unitCost) {
  const oldTotal = mul4(oldQty, oldAvg);
  const addTotal = mul4(qty, unitCost);
  const newQty = add4(oldQty, qty);
  if (newQty === '0.0000' || Number(newQty) === 0) return unitCost;
  return div4(add4(oldTotal, addTotal), newQty);
}
