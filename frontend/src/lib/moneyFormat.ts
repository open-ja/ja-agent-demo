/**
 * P1-03B: Lossless exact monetary display.
 *
 * Decimal strings from the backend (Java BigDecimal) must NEVER be routed through
 * `Number(val).toFixed(2)` — that silently rounds `12.345` → `12.35` and `0.001` → `0.00`,
 * displaying a DIFFERENT amount than what the backend executes. This module parses decimal
 * strings digit-by-digit and pads to at least 2 fractional digits WITHOUT rounding away
 * precision: `"128"` → `"128.00"`, `"128.5"` → `"128.50"`, `"12.345"` → `"12.345"`.
 */

/**
 * Formats a raw monetary value as an exact decimal string with thousands separators.
 *
 * - Accepts `string | number`; numbers are stringified first (no arithmetic is performed).
 * - Preserves ALL fractional digits verbatim (no rounding, no precision loss).
 * - Pads the fraction to at least 2 digits: `"128"` → `"128.00"`, `"128.5"` → `"128.50"`.
 * - Adds thousands separators to the integer part.
 * - Returns null for non-decimal input (scientific notation, hex, Infinity, NaN, empty).
 *
 * @param raw - The raw value (string or number) from the backend.
 * @param currencyPrefix - Optional currency symbol prepended to the result (default `'¥'`).
 */
export function formatMoneyExact(raw: unknown, currencyPrefix = '¥'): string | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  // Validate a plain decimal: optional sign, digits, optional fractional part. Rejects
  // scientific notation, hex, Infinity, NaN — anything that isn't an exact decimal literal.
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const [, sign, integerPart, fractionPart] = match;
  // Pad to at least 2 fractional digits; preserve ALL digits when more than 2 exist.
  const fraction = (fractionPart ?? '').padEnd(2, '0');
  // Add thousands separators to the integer part for readability.
  const groupedInteger = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${currencyPrefix}${sign === '-' ? '-' : ''}${groupedInteger}.${fraction}`;
}
