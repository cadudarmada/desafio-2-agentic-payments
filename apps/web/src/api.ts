import {
  catalogStoresResponseSchema,
  createTaskAcceptedResponseSchema,
  createTaskRequestSchema,
  taskStatusResponseSchema,
  updateCatalogStoresRequestSchema,
  walletBalanceResponseSchema,
  type CatalogStoresResponse,
  type CreateTaskAcceptedResponse,
  type CreateTaskRequest,
  type PromotionalStoreId,
  type TaskStatusResponse,
  type WalletBalanceResponse,
} from '@agentic-shop/shared';
import { stripTrailingSlashes } from './config.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class SessionExpiredError extends Error {
  constructor() {
    super('Sessão expirada ou não autorizada. Faça login novamente no Cognito.');
    this.name = 'SessionExpiredError';
  }
}

/**
 * Sanitiza mensagens de erro antes de renderizá-las na UI, removendo Bearer tokens e JWTs.
 */
export function sanitizeUiError(error: unknown): string {
  const raw = error instanceof Error && error.message.length > 0 ? error.message : String(error);
  const redactedBearer = raw.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  const redactedJwt = redactedBearer.replace(
    /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    '[REDACTED_JWT]',
  );
  return redactedJwt.slice(0, 280);
}

export interface WebApiClient {
  fetchCatalogStores(): Promise<CatalogStoresResponse>;
  updateCatalogStores(
    enabledStoreIds: readonly PromotionalStoreId[],
    accessToken: string,
  ): Promise<CatalogStoresResponse>;
  fetchWalletBalance(accessToken: string): Promise<WalletBalanceResponse>;
  createTask(request: CreateTaskRequest, accessToken: string): Promise<CreateTaskAcceptedResponse>;
  getTaskStatus(taskId: string, accessToken: string): Promise<TaskStatusResponse>;
  pollTaskUntilDone(
    taskId: string,
    accessToken: string,
    options?: {
      readonly intervalMs?: number;
      readonly maxAttempts?: number;
      readonly onUpdate?: (status: TaskStatusResponse) => void;
    },
  ): Promise<TaskStatusResponse>;
}

async function readErrorSummary(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown; details?: unknown };
    if (typeof body.error === 'string' && body.error.length > 0) {
      const firstDetail =
        Array.isArray(body.details) && typeof body.details[0] === 'string'
          ? `: ${body.details[0]}`
          : '';
      return sanitizeUiError(`${body.error}${firstDetail}`);
    }
  } catch {
    // Corpo não-JSON: usa apenas o código HTTP
  }
  return `Erro HTTP ${String(res.status)}`;
}

export function createWebApiClient(params: {
  readonly apiBaseUrl: string;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
}): WebApiClient {
  const baseUrl = stripTrailingSlashes(params.apiBaseUrl);
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const sleep =
    params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function requestJson(path: string, init: RequestInit): Promise<unknown> {
    const res = await fetchImpl(`${baseUrl}${path}`, init);
    if (res.status === 401) {
      throw new SessionExpiredError();
    }
    if (!res.ok) {
      throw new Error(await readErrorSummary(res));
    }
    return res.json();
  }

  return {
    async fetchCatalogStores(): Promise<CatalogStoresResponse> {
      const data = await requestJson('/catalogo/lojas', { method: 'GET' });
      return catalogStoresResponseSchema.parse(data);
    },

    async updateCatalogStores(
      enabledStoreIds: readonly PromotionalStoreId[],
      accessToken: string,
    ): Promise<CatalogStoresResponse> {
      const payload = updateCatalogStoresRequestSchema.parse({ enabledStoreIds });
      const data = await requestJson('/catalogo/lojas', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
      });
      return catalogStoresResponseSchema.parse(data);
    },

    async fetchWalletBalance(accessToken: string): Promise<WalletBalanceResponse> {
      const data = await requestJson('/wallet/balance', {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      return walletBalanceResponseSchema.parse(data);
    },

    async createTask(
      request: CreateTaskRequest,
      accessToken: string,
    ): Promise<CreateTaskAcceptedResponse> {
      const payload = createTaskRequestSchema.parse(request);
      const data = await requestJson('/tasks', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
      });
      return createTaskAcceptedResponseSchema.parse(data);
    },

    async getTaskStatus(taskId: string, accessToken: string): Promise<TaskStatusResponse> {
      const data = await requestJson(`/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      return taskStatusResponseSchema.parse(data);
    },

    async pollTaskUntilDone(taskId, accessToken, options = {}): Promise<TaskStatusResponse> {
      const intervalMs = options.intervalMs ?? 1200;
      const maxAttempts = options.maxAttempts ?? 60;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const status = await this.getTaskStatus(taskId, accessToken);
        options.onUpdate?.(status);
        if (status.status !== 'running') {
          return status;
        }
        if (attempt + 1 < maxAttempts) {
          await sleep(intervalMs);
        }
      }

      throw new Error('Tempo limite aguardando conclusão da tarefa.');
    },
  };
}
