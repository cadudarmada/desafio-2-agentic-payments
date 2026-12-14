import {
  BASE_SEPOLIA_NETWORK,
  DEFAULT_BUDGET_USDC,
  evmAddressSchema,
  parseUsdc,
  usdcDecimalSchema,
} from '@agentic-shop/shared';
import { z } from 'zod';

export const DEFAULT_MAX_BUDGET_USDC = '0.10' as const;

const httpUrlSchema = z
  .url()
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    'URL must use http or https protocol',
  );

const buyerApiConfigSchema = z
  .object({
    tasksTableName: z.string().min(1),
    paymentDecisionsTableName: z.string().min(1),
    buyerWorkerFunctionName: z.string().min(1),
    cognitoUserPoolId: z.string().min(1),
    cognitoAppClientId: z.string().min(1),
    defaultBudgetUsdc: usdcDecimalSchema,
    maxBudgetUsdc: usdcDecimalSchema,
    buyerKmsKeyArn: z.string().min(1).optional(),
    baseSepoliaRpcUrl: httpUrlSchema.optional(),
  })
  .refine((cfg) => parseUsdc(cfg.defaultBudgetUsdc) <= parseUsdc(cfg.maxBudgetUsdc), {
    error: 'DEFAULT_BUDGET_USDC cannot exceed MAX_BUDGET_USDC',
    path: ['defaultBudgetUsdc'],
  });

const buyerWorkerConfigSchema = z
  .object({
    tasksTableName: z.string().min(1),
    paymentDecisionsTableName: z.string().min(1),
    buyerKmsKeyId: z.string().min(1),
    sellerApiUrl: httpUrlSchema,
    sellerPayTo: evmAddressSchema,
    network: z.literal(BASE_SEPOLIA_NETWORK),
    bedrockModelId: z.string().min(1),
    defaultBudgetUsdc: usdcDecimalSchema,
    maxBudgetUsdc: usdcDecimalSchema,
  })
  .refine((cfg) => parseUsdc(cfg.defaultBudgetUsdc) <= parseUsdc(cfg.maxBudgetUsdc), {
    error: 'DEFAULT_BUDGET_USDC cannot exceed MAX_BUDGET_USDC',
    path: ['defaultBudgetUsdc'],
  });

export type BuyerApiConfig = z.infer<typeof buyerApiConfigSchema>;
export type BuyerWorkerConfig = z.infer<typeof buyerWorkerConfigSchema>;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** Remove barras finais em tempo linear O(n), sem regex sujeita a ReDoS. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function loadBuyerApiConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BuyerApiConfig {
  const buyerKmsKeyArn = nonEmpty(env.BUYER_KMS_KEY_ARN) ?? nonEmpty(env.BUYER_KMS_KEY_ID);
  const rawRpcUrl = nonEmpty(env.BASE_SEPOLIA_RPC_URL);
  const baseSepoliaRpcUrl = rawRpcUrl !== undefined ? stripTrailingSlashes(rawRpcUrl) : undefined;

  return buyerApiConfigSchema.parse({
    tasksTableName: nonEmpty(env.TASKS_TABLE_NAME),
    paymentDecisionsTableName: nonEmpty(env.PAYMENT_DECISIONS_TABLE_NAME),
    buyerWorkerFunctionName: nonEmpty(env.BUYER_WORKER_FUNCTION_NAME),
    cognitoUserPoolId: nonEmpty(env.COGNITO_USER_POOL_ID),
    cognitoAppClientId: nonEmpty(env.COGNITO_APP_CLIENT_ID),
    defaultBudgetUsdc: nonEmpty(env.DEFAULT_BUDGET_USDC) ?? DEFAULT_BUDGET_USDC,
    maxBudgetUsdc: nonEmpty(env.MAX_BUDGET_USDC) ?? DEFAULT_MAX_BUDGET_USDC,
    ...(buyerKmsKeyArn !== undefined ? { buyerKmsKeyArn } : {}),
    ...(baseSepoliaRpcUrl !== undefined ? { baseSepoliaRpcUrl } : {}),
  });
}

export function loadBuyerWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BuyerWorkerConfig {
  const rawSellerUrl = nonEmpty(env.SELLER_API_URL);
  const normalizedSellerUrl =
    rawSellerUrl !== undefined ? stripTrailingSlashes(rawSellerUrl) : undefined;
  return buyerWorkerConfigSchema.parse({
    tasksTableName: nonEmpty(env.TASKS_TABLE_NAME),
    paymentDecisionsTableName: nonEmpty(env.PAYMENT_DECISIONS_TABLE_NAME),
    buyerKmsKeyId: nonEmpty(env.BUYER_KMS_KEY_ID),
    sellerApiUrl: normalizedSellerUrl,
    sellerPayTo: nonEmpty(env.SELLER_PAY_TO),
    network: nonEmpty(env.X402_NETWORK) ?? BASE_SEPOLIA_NETWORK,
    bedrockModelId: nonEmpty(env.BEDROCK_MODEL_ID),
    defaultBudgetUsdc: nonEmpty(env.DEFAULT_BUDGET_USDC) ?? DEFAULT_BUDGET_USDC,
    maxBudgetUsdc: nonEmpty(env.MAX_BUDGET_USDC) ?? DEFAULT_MAX_BUDGET_USDC,
  });
}
