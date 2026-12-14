import type { Construct } from 'constructs';

export const DEFAULT_AWS_REGION = 'us-east-1' as const;
export const BASE_SEPOLIA_NETWORK = 'eip155:84532' as const;
export const DEFAULT_BEDROCK_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0' as const;
export const DEFAULT_SELLER_PAY_TO = '0x52c963439183376b87E891D839527E714C935A66' as const;
export const DEFAULT_WEB_ORIGIN = 'http://localhost:5173' as const;
export const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator' as const;
export const DEFAULT_BUDGET_USDC = '0.05' as const;
export const DEFAULT_MAX_BUDGET_USDC = '0.10' as const;

const FORBIDDEN_SELLER_ADDRESSES = new Set([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
]);

const EVM_ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const USDC_PATTERN = /^\d+(?:\.\d{1,6})?$/;
const COGNITO_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AppStackConfig {
  readonly bedrockModelId: string;
  readonly sellerPayTo: string;
  readonly webOrigin: string;
  readonly facilitatorUrl: string;
  readonly defaultBudgetUsdc: string;
  readonly maxBudgetUsdc: string;
  readonly cognitoDomainPrefix?: string;
}

function readContextString(scope: Construct, key: string): string | undefined {
  const value: unknown = scope.node.tryGetContext(key);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readEnvString(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const value = env[key]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

function assertValidConfig(config: AppStackConfig): AppStackConfig {
  if (!EVM_ADDRESS_PATTERN.test(config.sellerPayTo)) {
    throw new Error(`Invalid sellerPayTo address: "${config.sellerPayTo}"`);
  }
  if (FORBIDDEN_SELLER_ADDRESSES.has(config.sellerPayTo.toLowerCase())) {
    throw new Error(
      `Forbidden burn/zero address for sellerPayTo: "${config.sellerPayTo}". Configure a real seller EVM address.`,
    );
  }
  if (
    config.webOrigin === '*' ||
    (!config.webOrigin.startsWith('http://') && !config.webOrigin.startsWith('https://'))
  ) {
    throw new Error(`Invalid webOrigin (wildcard '*' is forbidden): "${config.webOrigin}"`);
  }
  if (
    !config.facilitatorUrl.startsWith('https://') &&
    !config.facilitatorUrl.startsWith('http://')
  ) {
    throw new Error(`Invalid facilitatorUrl: "${config.facilitatorUrl}"`);
  }
  if (!USDC_PATTERN.test(config.defaultBudgetUsdc)) {
    throw new Error(`Invalid defaultBudgetUsdc: "${config.defaultBudgetUsdc}"`);
  }
  if (!USDC_PATTERN.test(config.maxBudgetUsdc)) {
    throw new Error(`Invalid maxBudgetUsdc: "${config.maxBudgetUsdc}"`);
  }
  if (config.bedrockModelId.length === 0 || config.bedrockModelId.includes('*')) {
    throw new Error(`Invalid bedrockModelId: "${config.bedrockModelId}"`);
  }
  if (
    config.cognitoDomainPrefix !== undefined &&
    !COGNITO_DOMAIN_PATTERN.test(config.cognitoDomainPrefix)
  ) {
    throw new Error(`Invalid cognitoDomainPrefix: "${config.cognitoDomainPrefix}"`);
  }
  return config;
}

/**
 * Resolve configuração da stack com precedência:
 * 1) overrides explícitos (`Partial<AppStackConfig>`)
 * 2) variável de ambiente `SELLER_PAY_TO` (para `sellerPayTo`, sobrescrevendo o `cdk.json`) / contexto CDK (`-c key=value` ou `infra/cdk.json`)
 * 3) variável de ambiente (demais campos)
 * 4) padrão seguro da demo (Base Sepolia, `us-east-1`, Haiku, localhost Vite)
 */
export function resolveStackConfig(
  scope: Construct,
  overrides: Partial<AppStackConfig> = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppStackConfig {
  const cognitoDomainPrefix =
    overrides.cognitoDomainPrefix ??
    readContextString(scope, 'cognitoDomainPrefix') ??
    readEnvString(env, 'COGNITO_DOMAIN_PREFIX');

  const resolved: AppStackConfig = {
    bedrockModelId:
      overrides.bedrockModelId ??
      readContextString(scope, 'bedrockModelId') ??
      readEnvString(env, 'BEDROCK_MODEL_ID') ??
      DEFAULT_BEDROCK_MODEL_ID,
    sellerPayTo:
      overrides.sellerPayTo ??
      readEnvString(env, 'SELLER_PAY_TO') ??
      readContextString(scope, 'sellerPayTo') ??
      DEFAULT_SELLER_PAY_TO,
    webOrigin:
      overrides.webOrigin ??
      readContextString(scope, 'webOrigin') ??
      readEnvString(env, 'WEB_ORIGIN') ??
      DEFAULT_WEB_ORIGIN,
    facilitatorUrl:
      overrides.facilitatorUrl ??
      readContextString(scope, 'facilitatorUrl') ??
      readEnvString(env, 'X402_FACILITATOR_URL') ??
      DEFAULT_FACILITATOR_URL,
    defaultBudgetUsdc:
      overrides.defaultBudgetUsdc ??
      readContextString(scope, 'defaultBudgetUsdc') ??
      readEnvString(env, 'DEFAULT_BUDGET_USDC') ??
      DEFAULT_BUDGET_USDC,
    maxBudgetUsdc:
      overrides.maxBudgetUsdc ??
      readContextString(scope, 'maxBudgetUsdc') ??
      readEnvString(env, 'MAX_BUDGET_USDC') ??
      DEFAULT_MAX_BUDGET_USDC,
    ...(cognitoDomainPrefix !== undefined ? { cognitoDomainPrefix } : {}),
  };

  return assertValidConfig(resolved);
}

/**
 * Monta os ARNs mínimos do Amazon Bedrock para o `modelId` configurado (sem `Resource: '*'`).
 * Para inference profiles cross-region (`us.*`), libera o profile na conta/região e os
 * foundation models correspondentes apenas nas regiões US do profile.
 */
export function buildBedrockModelArns(
  modelId: string,
  partition: string,
  region: string,
  account: string,
): string[] {
  const usPrefix = 'us.';
  if (modelId.startsWith(usPrefix)) {
    const foundationModelId = modelId.slice(usPrefix.length);
    return [
      `arn:${partition}:bedrock:${region}:${account}:inference-profile/${modelId}`,
      `arn:${partition}:bedrock:us-east-1::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:us-east-2::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:us-west-2::foundation-model/${foundationModelId}`,
    ];
  }

  const globalPrefix = 'global.';
  if (modelId.startsWith(globalPrefix)) {
    const foundationModelId = modelId.slice(globalPrefix.length);
    return [
      `arn:${partition}:bedrock:${region}:${account}:inference-profile/${modelId}`,
      `arn:${partition}:bedrock:us-east-1::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:us-east-2::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:us-west-2::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:eu-west-1::foundation-model/${foundationModelId}`,
      `arn:${partition}:bedrock:ap-northeast-1::foundation-model/${foundationModelId}`,
    ];
  }

  return [`arn:${partition}:bedrock:${region}::foundation-model/${modelId}`];
}
