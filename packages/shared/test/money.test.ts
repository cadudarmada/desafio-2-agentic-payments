import { describe, expect, it } from 'vitest';
import { formatUsdc, parseUsdc } from '../src/money.js';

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

describe('cenário do teto', () => {
  it('0.03 gasto de um teto de 0.03 deixa saldo zero e bloqueia 0.02', () => {
    const budget = parseUsdc('0.03');
    const spent = parseUsdc('0.03');
    const nextCost = parseUsdc('0.02');
    expect(budget - spent).toBe(0n);
    expect(nextCost > budget - spent).toBe(true);
  });
});
