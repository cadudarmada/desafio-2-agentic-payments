/**
 * Dinheiro nunca é `float`.
 * - USDC vive em unidades mínimas (6 casas) como `bigint`.
 * - Reais (preços de produto, descontos, frete) vivem em centavos inteiros seguros.
 */
export const USDC_DECIMALS = 6;
export const BRL_CENTS_PER_UNIT = 100;

const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
const USDC_PATTERN = /^(\d+)(?:\.(\d{1,6}))?$/;
const USDC_ATOMIC_PATTERN = /^\d+$/;
const BRL_PATTERN = /^(\d+)(?:[.,](\d{1,2}))?$/;

/** "0.05" -> 50000n. Rejeita negativos, notação científica e mais de 6 casas decimais. */
export function parseUsdc(input: string): bigint {
  const match = USDC_PATTERN.exec(input.trim());
  if (!match) {
    throw new RangeError(`Invalid USDC amount: "${input}"`);
  }
  const [, whole = '0', fraction = ''] = match;
  return BigInt(whole) * ONE_USDC + BigInt(fraction.padEnd(USDC_DECIMALS, '0'));
}

/** "50000" -> 50000n (unidades mínimas inteiras, como no requisito 402 do x402 v2). */
export function parseUsdcAtomic(input: string): bigint {
  const trimmed = input.trim();
  if (!USDC_ATOMIC_PATTERN.test(trimmed)) {
    throw new RangeError(`Invalid atomic USDC amount: "${input}"`);
  }
  return BigInt(trimmed);
}

/** 50000n -> "0.05". Sem zeros à direita. */
export function formatUsdc(units: bigint): string {
  if (units < 0n) {
    throw new RangeError('USDC amount cannot be negative');
  }
  const whole = (units / ONE_USDC).toString();
  const fraction = (units % ONE_USDC).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return fraction === '' ? whole : `${whole}.${fraction}`;
}

/** Garante que o valor em centavos de BRL é um inteiro seguro e não negativo. */
export function assertBrlCents(cents: number): number {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError(`Invalid BRL cents amount: ${String(cents)}`);
  }
  return cents;
}

/** "200.00" ou "200,00" -> 20000 centavos. Usa apenas inteiros, nunca parseFloat. */
export function parseBrlToCents(input: string): number {
  const match = BRL_PATTERN.exec(input.trim());
  if (!match) {
    throw new RangeError(`Invalid BRL amount: "${input}"`);
  }
  const [, whole = '0', fraction = ''] = match;
  const centsBigInt = BigInt(whole) * BigInt(BRL_CENTS_PER_UNIT) + BigInt(fraction.padEnd(2, '0'));
  if (centsBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`BRL amount exceeds safe integer range: "${input}"`);
  }
  return Number(centsBigInt);
}

/** 20000 -> "R$ 200,00". Formatação determinística independente de locale do SO. */
export function formatBrlFromCents(cents: number): string {
  const safe = assertBrlCents(cents);
  const reais = Math.trunc(safe / BRL_CENTS_PER_UNIT)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const centavos = (safe % BRL_CENTS_PER_UNIT).toString().padStart(2, '0');
  return `R$ ${reais},${centavos}`;
}
