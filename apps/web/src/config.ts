import { usdcDecimalSchema } from '@agentic-shop/shared';
import { z } from 'zod';

export const DEFAULT_WEB_REDIRECT_URI = 'http://localhost:5173' as const;
export const DEFAULT_WEB_MAX_BUDGET_USDC = '0.10' as const;

/** Remove barras finais em tempo linear O(n), sem regex sujeita a ReDoS. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

const httpUrlSchema = z
  .url()
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    'URL must use http or https protocol',
  );

const webConfigSchema = z
  .object({
    apiBaseUrl: httpUrlSchema,
    cognitoDomain: z
      .url()
      .refine((value) => value.startsWith('https://'), 'VITE_COGNITO_DOMAIN must use https://'),
    cognitoClientId: z.string().min(1),
    cognitoRedirectUri: httpUrlSchema,
    maxBudgetUsdc: usdcDecimalSchema,
  })
  .strict();

export type WebConfig = z.infer<typeof webConfigSchema>;

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeCognitoDomain(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const withScheme =
    raw.startsWith('https://') || raw.startsWith('http://') ? raw : `https://${raw}`;
  return stripTrailingSlashes(withScheme);
}

/**
 * Carrega e valida as variáveis públicas `VITE_*` com Zod.
 * Nenhum `client_secret`, chave privada ou token sensível é lido no frontend.
 */
export function loadWebConfig(env: Readonly<Record<string, unknown>>): WebConfig {
  const rawApiBase = nonEmpty(env.VITE_API_BASE_URL);
  const rawRedirect = nonEmpty(env.VITE_COGNITO_REDIRECT_URI) ?? DEFAULT_WEB_REDIRECT_URI;
  const rawMaxBudget = nonEmpty(env.VITE_MAX_BUDGET_USDC) ?? DEFAULT_WEB_MAX_BUDGET_USDC;

  return webConfigSchema.parse({
    apiBaseUrl: rawApiBase !== undefined ? stripTrailingSlashes(rawApiBase) : undefined,
    cognitoDomain: normalizeCognitoDomain(nonEmpty(env.VITE_COGNITO_DOMAIN)),
    cognitoClientId: nonEmpty(env.VITE_COGNITO_CLIENT_ID),
    cognitoRedirectUri: stripTrailingSlashes(rawRedirect),
    maxBudgetUsdc: rawMaxBudget,
  });
}
