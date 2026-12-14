import { BASE_SEPOLIA_NETWORK, evmAddressSchema } from '@agentic-shop/shared';
import { z } from 'zod';

export const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator' as const;
export const DEFAULT_SELLER_PORT = 3001;

const sellerConfigSchema = z.object({
  payTo: evmAddressSchema,
  /** Apenas Base Sepolia (testnet) é permitida; Base Mainnet é bloqueada. */
  network: z.literal(BASE_SEPOLIA_NETWORK),
  facilitatorUrl: z
    .url()
    .refine(
      (value) => value.startsWith('https://') || value.startsWith('http://'),
      'X402_FACILITATOR_URL must use http or https protocol',
    ),
  port: z.coerce.number().int().min(1).max(65_535),
  catalogTableName: z.string().min(1).optional(),
  cognitoUserPoolId: z.string().min(1).optional(),
  cognitoClientId: z.string().min(1).optional(),
});

export type SellerConfig = z.infer<typeof sellerConfigSchema>;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Carrega e valida a configuração do seller via variáveis de ambiente.
 * Usa `SELLER_PAY_TO` (alinhado ao `.env.example`) com fallback opcional para `PAY_TO_ADDRESS`.
 */
export function loadSellerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SellerConfig {
  const rawPayTo = nonEmpty(env.SELLER_PAY_TO) ?? nonEmpty(env.PAY_TO_ADDRESS);
  const rawNetwork = nonEmpty(env.X402_NETWORK) ?? BASE_SEPOLIA_NETWORK;
  const rawFacilitatorUrl = nonEmpty(env.X402_FACILITATOR_URL) ?? DEFAULT_FACILITATOR_URL;
  const rawPort = nonEmpty(env.PORT) ?? String(DEFAULT_SELLER_PORT);
  const catalogTableName = nonEmpty(env.CATALOG_TABLE_NAME);
  const cognitoUserPoolId = nonEmpty(env.COGNITO_USER_POOL_ID);
  const cognitoClientId = nonEmpty(env.COGNITO_CLIENT_ID) ?? nonEmpty(env.COGNITO_APP_CLIENT_ID);

  return sellerConfigSchema.parse({
    payTo: rawPayTo,
    network: rawNetwork,
    facilitatorUrl: rawFacilitatorUrl,
    port: rawPort,
    ...(catalogTableName !== undefined ? { catalogTableName } : {}),
    ...(cognitoUserPoolId !== undefined ? { cognitoUserPoolId } : {}),
    ...(cognitoClientId !== undefined ? { cognitoClientId } : {}),
  });
}
