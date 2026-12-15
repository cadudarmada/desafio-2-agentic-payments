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

export class PollingCancelledError extends Error {
  constructor() {
    super('Consulta cancelada pelo usuário.');
    this.name = 'PollingCancelledError';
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
  getTaskStatus(
    taskId: string,
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<TaskStatusResponse>;
  pollTaskUntilDone(
    taskId: string,
    accessToken: string,
    options?: {
      readonly intervalMs?: number;
      readonly maxAttempts?: number;
      readonly signal?: AbortSignal;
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

  async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new PollingCancelledError();
    }
    if (!signal) {
      await sleep(ms);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new PollingCancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void sleep(ms).then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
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

    async getTaskStatus(
      taskId: string,
      accessToken: string,
      signal?: AbortSignal,
    ): Promise<TaskStatusResponse> {
      const data = await requestJson(`/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal !== undefined ? { signal } : {}),
      });
      return taskStatusResponseSchema.parse(data);
    },

    async pollTaskUntilDone(taskId, accessToken, options = {}): Promise<TaskStatusResponse> {
      const intervalMs = options.intervalMs ?? 1200;
      const maxAttempts = options.maxAttempts ?? 60;
      const signal = options.signal;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (signal?.aborted) {
          throw new PollingCancelledError();
        }
        let status: TaskStatusResponse;
        try {
          status = await this.getTaskStatus(taskId, accessToken, signal);
        } catch (error: unknown) {
          if (signal?.aborted) {
            throw new PollingCancelledError();
          }
          throw error;
        }
        if (signal?.aborted) {
          throw new PollingCancelledError();
        }
        options.onUpdate?.(status);
        if (status.status !== 'running') {
          return status;
        }
        if (attempt + 1 < maxAttempts) {
          await sleepWithAbort(intervalMs, signal);
        }
      }

      throw new Error('Tempo limite aguardando conclusão da tarefa.');
    },
  };
}
