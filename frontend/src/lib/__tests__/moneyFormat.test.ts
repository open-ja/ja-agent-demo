import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMoneyExact } from '../moneyFormat.ts';

/**
 * P1-03B: Lossless exact monetary display tests.
 *
 * These import DIRECTLY from the production module `moneyFormat.ts` — zero duplicated logic.
 * Decimal strings must NEVER be routed through `Number(val).toFixed(2)` which silently rounds
 * `12.345` → `12.35` and `0.001` → `0.00`.
 */

test('P1-03B: integer string "128" displays as ¥128.00 (padded to 2 decimals)', () => {
  assert.equal(formatMoneyExact('128'), '¥128.00');
});

test('P1-03B: single-decimal string "128.5" displays as ¥128.50 (padded)', () => {
  assert.equal(formatMoneyExact('128.5'), '¥128.50');
});

test('P1-03B: two-decimal string "128.50" displays as ¥128.50 (preserved)', () => {
  assert.equal(formatMoneyExact('128.50'), '¥128.50');
});

test('P1-03B: three-decimal string "12.345" displays as ¥12.345 (NO rounding)', () => {
  assert.equal(formatMoneyExact('12.345'), '¥12.345');
});

test('P1-03B: tiny decimal "0.001" displays as ¥0.001 (NOT rounded to ¥0.00)', () => {
  assert.equal(formatMoneyExact('0.001'), '¥0.001');
});

test('P1-03B: high-precision decimal preserves all digits verbatim', () => {
  assert.equal(formatMoneyExact('99.999999'), '¥99.999999');
  assert.equal(formatMoneyExact('0.123456789'), '¥0.123456789');
});

test('P1-03B: BIGINT-precision decimal "9007199254740993.01" is preserved EXACTLY', () => {
  // Number('9007199254740993.01') loses precision (> 2^53). Digit-by-digit parsing must not.
  assert.equal(formatMoneyExact('9007199254740993.01'), '¥9,007,199,254,740,993.01');
});

test('P1-03B: thousands separators are added to the integer part', () => {
  assert.equal(formatMoneyExact('1234567.89'), '¥1,234,567.89');
  assert.equal(formatMoneyExact('1000'), '¥1,000.00');
});

test('P1-03B: negative amounts are supported', () => {
  assert.equal(formatMoneyExact('-50.25'), '¥-50.25');
});

test('P1-03B: custom currency prefix is supported', () => {
  assert.equal(formatMoneyExact('128', '$'), '$128.00');
  assert.equal(formatMoneyExact('128.5', '€'), '€128.50');
  assert.equal(formatMoneyExact('128', ''), '128.00');
});

test('P1-03B: non-decimal strings are rejected (returns null)', () => {
  assert.equal(formatMoneyExact('abc'), null);
  assert.equal(formatMoneyExact('1.2.3'), null);
  assert.equal(formatMoneyExact('1e5'), null);
  assert.equal(formatMoneyExact('Infinity'), null);
  assert.equal(formatMoneyExact('NaN'), null);
  assert.equal(formatMoneyExact(''), null);
  assert.equal(formatMoneyExact('  '), null);
  assert.equal(formatMoneyExact(null), null);
  assert.equal(formatMoneyExact(undefined), null);
});

test('P1-03B: number inputs still work via String() conversion', () => {
  assert.equal(formatMoneyExact(128), '¥128.00');
  assert.equal(formatMoneyExact(128.5), '¥128.50');
});

test('P1-03B: leading zeros in fraction are preserved', () => {
  assert.equal(formatMoneyExact('5.007'), '¥5.007');
  assert.equal(formatMoneyExact('5.0'), '¥5.00');
});
