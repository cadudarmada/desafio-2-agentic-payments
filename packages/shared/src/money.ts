/**
 * Dinheiro nunca é `number`. USDC vive em unidades mínimas (6 casas) como `bigint`.
 * Reais (preço de produto, frete) vivem em centavos inteiros e entram em PRs futuros.
 */
export const USDC_DECIMALS = 6;

const ONE_USDC = 10n ** BigInt(USDC_DECIMALS);
const USDC_PATTERN = /^(\d+)(?:\.(\d{1,6}))?$/;

/** "0.05" -> 50000n. Rejeita negativos, notação científica e mais de 6 casas decimais. */
export function parseUsdc(input: string): bigint {
  const match = USDC_PATTERN.exec(input.trim());
  if (!match) {
    throw new RangeError(`Invalid USDC amount: "${input}"`);
  }
  const [, whole = '0', fraction = ''] = match;
  return BigInt(whole) * ONE_USDC + BigInt(fraction.padEnd(USDC_DECIMALS, '0'));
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
