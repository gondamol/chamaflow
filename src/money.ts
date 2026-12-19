/**
 * Integer-cents money helpers (same module as hustledesk/src/lib/money.ts).
 *
 * All ledger arithmetic, aggregation and comparison goes through here. Amounts
 * are held as integer minor units ("cents"; for KES, cents of a shilling).
 * Storage keeps the existing shape (major-unit numbers in the chama JSON), so
 * values are converted at the edges with `toCents` / `fromCents`.
 *
 * Rounding rule (documented, tested): half-up, away from zero, to the cent.
 * Flat loan interest is computed once on the principal and rounded to the cent.
 *
 * Decimal inputs are parsed exactly from their decimal text (no float
 * multiplication), so 1.005 becomes 101 cents, not 100.
 */

export type Cents = number;

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const TEN = BigInt(10);
const HUNDRED = BigInt(100);

type Decimal = { value: bigint; scale: number };

/** Parse a decimal string/number exactly into value / 10^scale. */
function parseDecimal(input: string | number | null | undefined): Decimal | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    input = String(input);
  }
  const s = input
    .trim()
    .replace(/^(kes|ksh|kshs|usd|eur)\.?\s*/i, '')
    .replace(/[,\s_]/g, '');
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s);
  if (!m || (m[2] === '' && (m[3] === undefined || m[3] === ''))) return null;
  const sign = m[1] === '-' ? -ONE : ONE;
  const intPart = m[2] || '0';
  const frac = m[3] || '';
  const exp = m[4] ? Number(m[4]) : 0;
  let value = BigInt(intPart + frac) * sign;
  let scale = frac.length - exp;
  if (scale < 0) {
    value *= TEN ** BigInt(-scale);
    scale = 0;
  }
  return { value, scale };
}

/** Round num/den half-up (away from zero). den must be > 0. */
function divRoundHalfUp(num: bigint, den: bigint): bigint {
  const neg = num < ZERO;
  const a = neg ? -num : num;
  const q = (a * TWO + den) / (den * TWO);
  return neg ? -q : q;
}

function toSafeNumber(v: bigint): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError('Amount out of range');
  return n;
}

/**
 * Parse a user- or API-supplied amount (e.g. "1,250.50", "KES 799", 17.98,
 * an M-Pesa callback `Amount`) into integer cents. Invalid input yields 0.
 */
export function parseMoney(input: string | number | null | undefined): Cents {
  const d = parseDecimal(input);
  if (!d) return 0;
  // cents = value * 100 / 10^scale
  return toSafeNumber(divRoundHalfUp(d.value * HUNDRED, TEN ** BigInt(d.scale)));
}

/** Major-unit number (as stored today) -> integer cents. */
export function toCents(major: number | string | null | undefined): Cents {
  return parseMoney(major);
}

/** Integer cents -> major-unit number for storage/compat (e.g. 1798 -> 17.98). */
export function fromCents(cents: Cents): number {
  return Number.isFinite(cents) ? Math.round(cents) / 100 : 0;
}

/** cents x factor (quantity, fraction), rounded half-up to the cent. */
export function multiplyCents(cents: Cents, factor: number | string): Cents {
  const d = parseDecimal(factor);
  if (!d) return 0;
  return toSafeNumber(divRoundHalfUp(BigInt(Math.round(cents)) * d.value, TEN ** BigInt(d.scale)));
}

/** ratePercent % of cents (e.g. 16 => 16% VAT), rounded half-up to the cent. */
export function percentOf(cents: Cents, ratePercent: number | string): Cents {
  const d = parseDecimal(ratePercent);
  if (!d) return 0;
  return toSafeNumber(
    divRoundHalfUp(BigInt(Math.round(cents)) * d.value, HUNDRED * TEN ** BigInt(d.scale)),
  );
}

export function sumCents(values: Iterable<Cents>): Cents {
  let total = 0;
  for (const v of values) total += Math.round(v || 0);
  return total;
}

/** Fixed 2-dp string from cents, e.g. for CSV: 1798 -> "17.98", -5 -> "-0.05". */
export function centsToFixed(cents: Cents): string {
  const c = Math.round(cents || 0);
  const sign = c < 0 ? '-' : '';
  const a = Math.abs(c);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

export function formatCents(cents: Cents, currency = 'KES'): string {
  const value = fromCents(Number.isFinite(cents) ? cents : 0);
  try {
    return new Intl.NumberFormat('en-KE', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency} ${centsToFixed(cents)}`;
  }
}

/** M-Pesa STK amounts are whole shillings; round cents half-up to a whole unit (min 1). */
export function wholeUnitsForMpesa(cents: Cents): number {
  return Math.max(1, toSafeNumber(divRoundHalfUp(BigInt(Math.round(cents)), HUNDRED)));
}

/**
 * Parse a money form field into a major-unit number normalised to the cent,
 * for storage in the existing (major-unit) shape. "12.345" -> 12.35.
 */
export function parseAmountInput(value: string): number {
  return fromCents(Math.max(0, parseMoney(value)));
}

/** Sum major-unit amounts exactly, returning cents. */
export function sumAmounts<T>(rows: readonly T[], pick: (row: T) => number): Cents {
  let total = 0;
  for (const r of rows) total += toCents(pick(r) || 0);
  return total;
}
