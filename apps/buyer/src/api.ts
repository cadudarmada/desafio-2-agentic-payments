import { randomUUID } from 'node:crypto';
import {
  createTaskAcceptedResponseSchema,
  createTaskRequestSchema,
  parseUsdc,
  validateTaskBudget,
} from '@agentic-shop/shared';
import { Hono, type Context } from 'hono';
import { extractBearerToken, type AccessTokenVerifier } from './auth.js';
import type { BuyerRepository } from './repository.js';
import type { WalletBalanceReader } from './wallet-balance.js';

export interface WorkerDispatcher {
  dispatch(payload: { readonly taskId: string }): Promise<void>;
}

export interface BuyerApiAppOptions {
  readonly repository: BuyerRepository;
  readonly tokenVerifier: AccessTokenVerifier;
  readonly workerDispatcher: WorkerDispatcher;
  readonly maxGlobalBudgetUnits: bigint;
  readonly defaultBudgetUsdc?: string;
  readonly walletBalanceReader?: WalletBalanceReader;
  readonly now?: () => string;
  readonly nextTaskId?: () => string;
}

async function parseJsonBody(c: Context): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const data: unknown = await c.req.json();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/**
 * API HTTP do buyer (`POST /tasks` assíncrono `202` e `GET /tasks/:id`).
 * Valida access token Cognito em todas as rotas (regra 11) e nunca extrai teto do texto do chat (regra 6).
 */
export function createBuyerApiApp(options: BuyerApiAppOptions): Hono {
  const now = options.now ?? (() => new Date().toISOString());
  const nextTaskId = options.nextTaskId ?? (() => randomUUID());

  const app = new Hono();

  // Middleware obrigatório de validação JWT (Cognito access token)
  app.use('*', async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }

    try {
      await options.tokenVerifier.verify(token);
    } catch {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }

    await next();
    return undefined;
  });

  app.post('/tasks', async (c) => {
    const rawBody = await parseJsonBody(c);
    if (!rawBody.ok) {
      return c.json({ error: 'INVALID_JSON', details: ['Request body must be valid JSON'] }, 400);
    }

    // Injeta default configurável do servidor quando `budgetUsdc` não é enviado
    const inputObj =
      typeof rawBody.data === 'object' && rawBody.data !== null && !Array.isArray(rawBody.data)
        ? {
            ...(options.defaultBudgetUsdc !== undefined && !('budgetUsdc' in rawBody.data)
              ? { budgetUsdc: options.defaultBudgetUsdc }
              : {}),
            ...(rawBody.data as Record<string, unknown>),
          }
        : rawBody.data;

    const parsed = createTaskRequestSchema.safeParse(inputObj);
    if (!parsed.success) {
      return c.json(
        {
          error: 'INVALID_REQUEST',
          details: parsed.error.issues.map((issue) => issue.message),
        },
        400,
      );
    }

    const taskBudgetUnits = parseUsdc(parsed.data.budgetUsdc);
    const budgetCheck = validateTaskBudget(taskBudgetUnits, options.maxGlobalBudgetUnits);
    if (!budgetCheck.ok) {
      return c.json(
        {
          error: budgetCheck.reasonCode,
          details: ['Requested budgetUsdc exceeds server maximum allowed budget'],
        },
        400,
      );
    }

    const taskId = nextTaskId();
    const createdAt = now();

    await options.repository.createTask({
      taskId,
      task: parsed.data.task,
      taskBudgetUnits: budgetCheck.effectiveBudgetUnits,
      createdAt,
    });

    try {
      await options.workerDispatcher.dispatch({ taskId });
    } catch {
      await options.repository.failTask(taskId, 'Failed to start background buyer worker', now());
      return c.json({ error: 'WORKER_DISPATCH_FAILED' }, 502);
    }

    const accepted = createTaskAcceptedResponseSchema.parse({
      taskId,
      status: 'running',
      createdAt,
    });
    return c.json(accepted, 202);
  });

  app.get('/tasks/:id', async (c) => {
    const taskId = c.req.param('id').trim();
    if (taskId.length === 0) {
      return c.json({ error: 'INVALID_TASK_ID' }, 400);
    }

    const status = await options.repository.getTaskStatus(taskId);
    if (!status) {
      return c.json({ error: 'TASK_NOT_FOUND' }, 404);
    }
    return c.json(status, 200);
  });

  app.get('/wallet/balance', async (c) => {
    if (!options.walletBalanceReader) {
      return c.json({ error: 'WALLET_NOT_CONFIGURED' }, 503);
    }
    try {
      const balance = await options.walletBalanceReader.getBalance();
      return c.json(balance, 200);
    } catch {
      return c.json({ error: 'WALLET_BALANCE_UNAVAILABLE' }, 502);
    }
  });

  return app;
}
