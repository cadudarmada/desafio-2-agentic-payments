import { describe, expect, it } from 'vitest';
import {
  assertBrlCents,
  formatBrlFromCents,
  formatUsdc,
  parseBrlToCents,
  parseUsdc,
  parseUsdcAtomic,
} from '../src/money.js';

describe('parseUsdc', () => {
  it.each([
    ['0.01', 10_000n],
    ['0.03', 30_000n],
    ['0.02', 20_000n],
    ['0.05', 50_000n],
    ['1', 1_000_000n],
    ['0', 0n],
    ['0.000001', 1n],
    [' 0.5 ', 500_000n],
  ])('parses %s', (input, expected) => {
    expect(parseUsdc(input)).toBe(expected);
  });

  it.each(['', '-0.01', '1e3', '0.0000001', 'abc', '1.', '.5', '1,5'])('rejects "%s"', (input) => {
    expect(() => parseUsdc(input)).toThrow(RangeError);
  });
});

describe('parseUsdcAtomic', () => {
  it.each([
    ['0', 0n],
    ['10000', 10_000n],
    ['30000', 30_000n],
    [' 50000 ', 50_000n],
  ])('parses atomic string %s', (input, expected) => {
    expect(parseUsdcAtomic(input)).toBe(expected);
  });

  it.each(['', '-10000', '0.01', '1e4', 'abc'])('rejects "%s"', (input) => {
    expect(() => parseUsdcAtomic(input)).toThrow(RangeError);
  });
});

describe('formatUsdc', () => {
  it.each([
    [10_000n, '0.01'],
    [50_000n, '0.05'],
    [1_000_000n, '1'],
    [1_500_000n, '1.5'],
    [0n, '0'],
    [1n, '0.000001'],
  ])('formats %s as %s', (units, expected) => {
    expect(formatUsdc(units)).toBe(expected);
  });

  it('rejects negative amounts', () => {
    expect(() => formatUsdc(-1n)).toThrow(RangeError);
  });

  it('round-trips with parseUsdc', () => {
    for (const text of ['0.01', '0.03', '0.02', '0.05', '12.345678']) {
      expect(formatUsdc(parseUsdc(text))).toBe(text);
    }
  });
});

describe('BRL cents helpers', () => {
  it('assertBrlCents accepts safe non-negative integers', () => {
    expect(assertBrlCents(0)).toBe(0);
    expect(assertBrlCents(20_000)).toBe(20_000);
  });

  it.each([-1, 19.99, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'assertBrlCents rejects %s',
    (invalid) => {
      expect(() => assertBrlCents(invalid)).toThrow(RangeError);
    },
  );

  it.each([
    ['0', 0],
    ['200', 20_000],
    ['200.00', 20_000],
    ['200,00', 20_000],
    ['180,0', 18_000],
    ['28.5', 2_850],
    [' 28,00 ', 2_800],
    ['1234.56', 123_456],
  ])('parseBrlToCents("%s") -> %d', (input, expected) => {
    expect(parseBrlToCents(input)).toBe(expected);
  });

  it.each(['', '-10', '10.123', '1e3', 'abc', '999999999999999999'])(
    'parseBrlToCents rejects "%s"',
    (invalid) => {
      expect(() => parseBrlToCents(invalid)).toThrow(RangeError);
    },
  );

  it.each([
    [0, 'R$ 0,00'],
    [5, 'R$ 0,05'],
    [2_800, 'R$ 28,00'],
    [18_000, 'R$ 180,00'],
    [20_000, 'R$ 200,00'],
    [123_456, 'R$ 1.234,56'],
    [100_000_000, 'R$ 1.000.000,00'],
  ])('formatBrlFromCents(%d) -> %s', (cents, expected) => {
    expect(formatBrlFromCents(cents)).toBe(expected);
  });

  it('formatBrlFromCents rejects floats and negatives', () => {
    expect(() => formatBrlFromCents(20.5)).toThrow(RangeError);
    expect(() => formatBrlFromCents(-100)).toThrow(RangeError);
  });
});

describe('cenário do teto', () => {
  it('0.03 gasto de um teto de 0.03 deixa saldo zero e bloqueia 0.02', () => {
    const budget = parseUsdc('0.03');
    const spent = parseUsdc('0.03');
    const nextCost = parseUsdc('0.02');
    expect(budget - spent).toBe(0n);
    expect(nextCost > budget - spent).toBe(true);
  });
});
