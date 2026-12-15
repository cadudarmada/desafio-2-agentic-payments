import { randomUUID } from 'node:crypto';
import {
  createTaskAcceptedResponseSchema,
  createTaskRequestSchema,
  formatUsdc,
  parseUsdc,
  taskStatusResponseSchema,
  validateTaskBudget,
} from '@agentic-shop/shared';
import { Hono, type Context } from 'hono';
import { extractBearerToken, type AccessTokenVerifier, type VerifiedAccessToken } from './auth.js';
import type { BuyerRepository } from './repository.js';
import type { WalletBalanceReader } from './wallet-balance.js';

export interface BuyerApiEnv {
  readonly Variables: {
    auth: VerifiedAccessToken;
  };
}

export type BuyerApiApp = Hono<BuyerApiEnv>;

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
export function createBuyerApiApp(options: BuyerApiAppOptions): BuyerApiApp {
  const now = options.now ?? (() => new Date().toISOString());
  const nextTaskId = options.nextTaskId ?? (() => randomUUID());

  const app = new Hono<BuyerApiEnv>();

  // Middleware obrigatório de validação JWT (Cognito access token)
  app.use('*', async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return c.json({ error: 'UNAUTHORIZED' }, 401);
    }

    try {
      const verified = await options.tokenVerifier.verify(token);
      if (verified.sub.trim().length === 0) {
        return c.json({ error: 'UNAUTHORIZED' }, 401);
      }
      c.set('auth', verified);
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
    const ownerSub = c.get('auth').sub;

    await options.repository.createTask({
      taskId,
      ownerSub,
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

    const taskRecord = await options.repository.getTaskRecord(taskId);
    if (!taskRecord) {
      return c.json({ error: 'TASK_NOT_FOUND' }, 404);
    }
    if (taskRecord.ownerSub !== c.get('auth').sub) {
      return c.json({ error: 'FORBIDDEN' }, 403);
    }

    const decisions = await options.repository.listDecisions(taskId);
    const status = taskStatusResponseSchema.parse({
      taskId: taskRecord.taskId,
      task: taskRecord.task,
      status: taskRecord.status,
      budgetUsdc: formatUsdc(taskRecord.taskBudgetUnits),
      totalSpentUsdc: formatUsdc(taskRecord.confirmedSpentUnits),
      pendingReservedUsdc: formatUsdc(taskRecord.pendingReservedUnits),
      result: taskRecord.result,
      decisions,
      errorMessage: taskRecord.errorMessage,
      createdAt: taskRecord.createdAt,
      updatedAt: taskRecord.updatedAt,
    });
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
