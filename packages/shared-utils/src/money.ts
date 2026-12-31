/**
 * Decimal-safe money helpers. Money is a string with ≤2 decimals (pg NUMERIC
 * serialization). All arithmetic is exact via bigint minor units — never use
 * JS floats for money anywhere in this codebase.
 */

export type Money = string; // "1234.56"

const MONEY_RE = /^-?\d{1,13}(\.\d{1,2})?$/;

export class MoneyFormatError extends Error {}

function toMinor(money: Money): bigint {
  if (!MONEY_RE.test(money)) throw new MoneyFormatError(`Invalid money: ${money}`);
  const negative = money.startsWith('-');
  const abs = negative ? money.slice(1) : money;
  const parts = abs.split('.');
  const whole = parts[0] ?? '';
  const frac = parts[1] ?? '';
  if (whole === '') throw new MoneyFormatError(`Invalid money: ${money}`);
  const minor = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0') || '0');
  return negative ? -minor : minor;
}

function fromMinor(minor: bigint): Money {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  const out = `${whole}.${frac}`;
  return negative ? `-${out}` : out;
}

export function addMoney(...amounts: Money[]): Money {
  return fromMinor(amounts.reduce((acc, a) => acc + toMinor(a), 0n));
}

export function subtractMoney(a: Money, b: Money): Money {
  return fromMinor(toMinor(a) - toMinor(b));
}

export function compareMoney(a: Money, b: Money): number {
  const x = toMinor(a);
  const y = toMinor(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function isZero(a: Money): boolean {
  return toMinor(a) === 0n;
}

/** qty (≤4 dp) × unitPrice (≤2 dp), rounded half-up to 2 dp — exact scale arithmetic. */
export function multiplyQtyPrice(qty: string, unitPrice: Money): Money {
  const QTY_RE = /^\d{1,12}(\.\d{1,4})?$/;
  if (!QTY_RE.test(qty)) throw new MoneyFormatError(`Invalid quantity: ${qty}`);
  if (qty.startsWith('-')) throw new MoneyFormatError('Quantity must be non-negative');
  const [qWhole, qFrac = ''] = qty.split('.');
  const qScaled = BigInt(qWhole + qFrac.padEnd(4, '0')); // qty × 10^4
  const pMinor = toMinor(unitPrice); // price × 10^2
  // product scale = 10^6; round half-up to minor units (10^2)
  const product = qScaled * pMinor; // (qty×10^4)(price×10^2) = qty×price×10^6
  const half = 5000n; // 0.5 minor unit expressed at 10^6 scale → 10^4/2
  const minor = (product + half) / 10000n;
  return fromMinor(minor);
}

/** Percentage of an amount, e.g. discount. rate = "10" for 10% (up to 2 dp). */
export function applyPercent(amount: Money, rate: string): Money {
  const RATE_RE = /^\d{1,3}(\.\d{1,2})?$/;
  if (!RATE_RE.test(rate)) throw new MoneyFormatError(`Invalid rate: ${rate}`);
  const [rWhole, rFrac = ''] = rate.split('.');
  const rScaled = BigInt(rWhole + rFrac.padEnd(2, '0')); // rate × 10^2
  const aMinor = toMinor(amount); // amount × 10^2
  // result minor = (amount × rate / 100) × 100
  //              = (aMinor/10^2)(rScaled/10^2) × 10^2
  //              = aMinor × rScaled / 10^4
  const product = aMinor * rScaled;
  const half = 5000n; // half-up at the 10^4 scale
  return fromMinor((product + half) / 10000n);
}

export function isMoney(value: string): value is Money {
  return MONEY_RE.test(value);
}

/** Display-only formatting (never used for calculations). */
export function formatMoney(amount: Money, currency = 'LKR', locale = 'en-LK'): string {
  const value = Number(amount);
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value);
}
