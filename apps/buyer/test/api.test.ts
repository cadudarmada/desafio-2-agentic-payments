import { generateKeyPairSync } from 'node:crypto';
import {
  BASE_SEPOLIA_NETWORK,
  createTaskAcceptedResponseSchema,
  parseUsdc,
  taskStatusResponseSchema,
} from '@agentic-shop/shared';
import type { ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { InvokeCommand, type LambdaClient } from '@aws-sdk/client-lambda';
import type { LambdaEvent } from '@hono/aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { createSellerApp } from '../../seller/src/app.js';
import { createBuyerApiApp, type WorkerDispatcher } from '../src/api.js';
import {
  createBuyerApiLambdaHandler,
  createLambdaWorkerDispatcher,
  handler as apiLambdaHandler,
} from '../src/api-lambda.js';
import {
  createCognitoAccessTokenVerifier,
  extractBearerToken,
  type AccessTokenVerifier,
} from '../src/auth.js';
import { loadBuyerApiConfig, loadBuyerWorkerConfig, stripTrailingSlashes } from '../src/config.js';
import type { KmsSignerClient } from '../src/kms-signer.js';
import { processBuyerTask } from '../src/worker-lambda.js';
import { InMemoryBuyerRepository } from './helpers.js';

const NOW = '2026-04-01T12:00:00Z';
const SELLER_PAY_TO = '0x1111111111111111111111111111111111111111';

function makeVerifier(validTokens: ReadonlySet<string>): AccessTokenVerifier {
  return {
    verify(token: string) {
      if (validTokens.has(token)) {
        return Promise.resolve({ sub: 'user-invited-1', username: 'convidado@example.com' });
      }
      return Promise.reject(new Error('Invalid, expired, wrong client_id or id token'));
    },
  };
}

function makeApiGatewayV2Event(
  method: string,
  rawPath: string,
  headers: Record<string, string | undefined> = {},
  body: string | null = null,
): LambdaEvent {
  return {
    version: '2.0',
    routeKey: `${method} ${rawPath}`,
    rawPath,
    rawQueryString: '',
    body,
    headers: { host: 'api.example.test', ...headers },
    requestContext: {
      accountId: '123456789012',
      apiId: 'buyer-api',
      authentication: null,
      authorizer: {},
      domainName: 'api.example.test',
      domainPrefix: 'api',
      http: {
        method,
        path: rawPath,
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'vitest',
      },
      requestId: 'req-1',
      routeKey: `${method} ${rawPath}`,
      stage: '$default',
      time: '01/Apr/2026:12:00:00 +0000',
      timeEpoch: 1775044800000,
    },
    isBase64Encoded: false,
  };
}

describe('Buyer API — autenticação Cognito (regra 11) e endpoints /tasks', () => {
  it('rejeita sem token, token inválido/expirado/outro client_id/tipo id com 401 sem criar tarefa', async () => {
    const repo = new InMemoryBuyerRepository();
    const dispatchSpy = vi.fn(() => Promise.resolve());
    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier(new Set(['valid-access-token'])),
      workerDispatcher: { dispatch: dispatchSpy },
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      now: () => NOW,
      nextTaskId: () => 'task-should-not-exist',
    });

    for (const authHeader of [
      undefined,
      'Basic abc',
      'Bearer invalid-token',
      'Bearer expired-token',
      'Bearer wrong-client-id-token',
      'Bearer cognito-id-token-not-access',
    ]) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (authHeader !== undefined) headers.authorization = authHeader;

      const res = await app.request('/tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ task: 'Onde o fone sai mais barato?' }),
      });
      expect(res.status).toBe(401);
    }

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(await repo.getTaskRecord('task-should-not-exist')).toBeNull();

    const getUnauthorized = await app.request('/tasks/task-1');
    expect(getUnauthorized.status).toBe(401);
  });

  it('cria tarefa 202 com access token válido, despacha worker assíncrono e serve GET /tasks/:id', async () => {
    const repo = new InMemoryBuyerRepository();
    const dispatchSpy = vi.fn(() => Promise.resolve());
    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier(new Set(['valid-access-token'])),
      workerDispatcher: { dispatch: dispatchSpy },
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      defaultBudgetUsdc: '0.05',
      now: () => NOW,
      nextTaskId: () => 'task-invited-1',
    });

    const postRes = await app.request('/tasks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer valid-access-token',
      },
      body: JSON.stringify({ task: 'Onde o fone sai mais barato com entrega?' }),
    });
    expect(postRes.status).toBe(202);
    const accepted = createTaskAcceptedResponseSchema.parse(await postRes.json());
    expect(accepted).toEqual({
      taskId: 'task-invited-1',
      status: 'running',
      createdAt: NOW,
    });
    expect(dispatchSpy).toHaveBeenCalledWith({ taskId: 'task-invited-1' });

    const getRes = await app.request('/tasks/task-invited-1', {
      headers: { authorization: 'Bearer valid-access-token' },
    });
    expect(getRes.status).toBe(200);
    const status = taskStatusResponseSchema.parse(await getRes.json());
    expect(status.budgetUsdc).toBe('0.05');
    expect(status.totalSpentUsdc).toBe('0');

    const notFound = await app.request('/tasks/non-existent', {
      headers: { authorization: 'Bearer valid-access-token' },
    });
    expect(notFound.status).toBe(404);
  });

  it('isola tarefas por proprietário (sub do Cognito) e retorna 403 para outro usuário autenticado', async () => {
    const repo = new InMemoryBuyerRepository();
    const dispatchSpy = vi.fn(() => Promise.resolve());
    const multiUserVerifier: AccessTokenVerifier = {
      verify(token: string) {
        if (token === 'token-user-a') {
          return Promise.resolve({ sub: 'sub-user-a', username: 'alice@example.com' });
        }
        if (token === 'token-user-b') {
          return Promise.resolve({ sub: 'sub-user-b', username: 'bob@example.com' });
        }
        return Promise.reject(new Error('Invalid token'));
      },
    };

    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: multiUserVerifier,
      workerDispatcher: { dispatch: dispatchSpy },
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      now: () => NOW,
      nextTaskId: () => 'task-owned-by-a',
    });

    const createRes = await app.request('/tasks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer token-user-a',
      },
      body: JSON.stringify({ task: 'Onde o fone sai mais barato?' }),
    });
    expect(createRes.status).toBe(202);
    expect((await repo.getTaskRecord('task-owned-by-a'))?.ownerSub).toBe('sub-user-a');

    // Dono consegue consultar normalmente
    const ownerGet = await app.request('/tasks/task-owned-by-a', {
      headers: { authorization: 'Bearer token-user-a' },
    });
    expect(ownerGet.status).toBe(200);

    // Outro usuário autenticado recebe 403
    const otherUserGet = await app.request('/tasks/task-owned-by-a', {
      headers: { authorization: 'Bearer token-user-b' },
    });
    expect(otherUserGet.status).toBe(403);
    expect(await otherUserGet.json()).toEqual({ error: 'FORBIDDEN' });

    // Tarefa legada sem ownerSub também falha fechado com 403
    await repo.createTask({
      taskId: 'task-legacy-no-owner',
      task: 'Tarefa sem dono',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const legacyGet = await app.request('/tasks/task-legacy-no-owner', {
      headers: { authorization: 'Bearer token-user-a' },
    });
    expect(legacyGet.status).toBe(403);
  });

  it('rejeita JSON inválido, payload inválido, budgetUsdc acima do teto global e trata falha no dispatch', async () => {
    const repo = new InMemoryBuyerRepository();
    const failingDispatcher: WorkerDispatcher = {
      dispatch: vi.fn(() => Promise.reject(new Error('Lambda invoke error'))),
    };
    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier(new Set(['ok'])),
      workerDispatcher: failingDispatcher,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      now: () => NOW,
      nextTaskId: () => 'task-dispatch-fail',
    });

    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer ok',
    };

    expect(
      (await app.request('/tasks', { method: 'POST', headers: authHeaders, body: '{bad' })).status,
    ).toBe(400);

    expect(
      (
        await app.request('/tasks', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ task: '' }),
        })
      ).status,
    ).toBe(400);

    const overMax = await app.request('/tasks', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ task: 'Fone', budgetUsdc: '0.50' }),
    });
    expect(overMax.status).toBe(400);
    expect(await overMax.json()).toMatchObject({ error: 'BUDGET_EXCEEDED' });

    const dispatchFail = await app.request('/tasks', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ task: 'Fone', budgetUsdc: '0.05' }),
    });
    expect(dispatchFail.status).toBe(502);
    const failedTask = await repo.getTaskStatus('task-dispatch-fail');
    expect(failedTask?.status).toBe('failed');
  });

  it('funciona via adapter AWS Lambda API Gateway v2 e LambdaWorkerDispatcher', async () => {
    const repo = new InMemoryBuyerRepository();
    const sendLambdaMock = vi.fn(() => Promise.resolve({ StatusCode: 202 }));
    const dispatcher = createLambdaWorkerDispatcher({
      lambdaClient: { send: sendLambdaMock as LambdaClient['send'] },
      functionName: 'BuyerWorkerFunction',
    });

    const app = createBuyerApiApp({
      repository: repo,
      tokenVerifier: makeVerifier(new Set(['ok'])),
      workerDispatcher: dispatcher,
      maxGlobalBudgetUnits: parseUsdc('0.10'),
      now: () => NOW,
      nextTaskId: () => 'task-lambda-1',
    });

    const lambdaHandler = createBuyerApiLambdaHandler(app);
    const res = await lambdaHandler(
      makeApiGatewayV2Event(
        'POST',
        '/tasks',
        { 'content-type': 'application/json', authorization: 'Bearer ok' },
        JSON.stringify({ task: 'Fone com entrega', budgetUsdc: '0.05' }),
      ),
    );
    expect(res.statusCode).toBe(202);
    expect(sendLambdaMock).toHaveBeenCalledTimes(1);
    const sentCommand = (sendLambdaMock.mock.calls as unknown[][])[0]?.[0];
    expect(sentCommand).toBeInstanceOf(InvokeCommand);
  });
});

describe('Buyer Worker handler e configuração', () => {
  it('executa tarefa no worker até completed e marca failed com erro seguro quando falha', async () => {
    const repo = new InMemoryBuyerRepository();
    await repo.createTask({
      taskId: 'task-w1',
      task: 'Cabo USB-C barato',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });

    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const spkiDer = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
    const kmsClient: KmsSignerClient = {
      send: vi.fn((cmd: unknown) => {
        if (cmd instanceof GetPublicKeyCommand) {
          return Promise.resolve({ PublicKey: spkiDer });
        }
        return Promise.reject(new Error('Unexpected KMS command'));
      }),
    } as unknown as KmsSignerClient;

    const sellerApp = createSellerApp({ payTo: SELLER_PAY_TO });
    let turn = 0;
    const bedrockClient = {
      send: vi.fn((): Promise<ConverseCommandOutput> => {
        turn += 1;
        if (turn === 1) {
          return Promise.resolve({
            $metadata: {},
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            metrics: { latencyMs: 1 },
            output: {
              message: {
                role: 'assistant',
                content: [{ toolUse: { toolUseId: 't1', name: 'consultar_ofertas', input: {} } }],
              },
            },
          });
        }
        return Promise.resolve({
          $metadata: {},
          stopReason: 'tool_use',
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          metrics: { latencyMs: 1 },
          output: {
            message: {
              role: 'assistant',
              content: [
                {
                  toolUse: {
                    toolUseId: 't2',
                    name: 'finalizar_resposta',
                    input: {
                      answer: 'Loja A vende por R$ 35,00 com frete grátis.',
                      winningStoreId: 'loja-a',
                      winningTotalCents: 3_500,
                      paidDataImpact: [],
                    },
                  },
                },
              ],
            },
          },
        });
      }),
    };

    const result = await processBuyerTask(
      { taskId: 'task-w1' },
      {
        repository: repo,
        bedrockClient,
        kmsClient,
        buyerKmsKeyId: 'alias/agentic-shop-buyer',
        sellerApiUrl: 'http://seller.local',
        sellerPayTo: SELLER_PAY_TO,
        bedrockModelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        maxGlobalBudgetUnits: parseUsdc('0.10'),
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? new URL(input) : input;
          return sellerApp.request(`${url.pathname}${url.search}`, init);
        },
        now: () => NOW,
      },
    );

    expect(result).toEqual({ taskId: 'task-w1', status: 'completed' });
    const completed = await repo.getTaskStatus('task-w1');
    expect(completed?.status).toBe('completed');
    expect(completed?.totalSpentUsdc).toBe('0');

    // Reexecução duplicada do mesmo taskId é ignorada (idempotência contra retries assíncronos)
    const duplicateResult = await processBuyerTask(
      { taskId: 'task-w1' },
      {
        repository: repo,
        bedrockClient,
        kmsClient,
        buyerKmsKeyId: 'alias/agentic-shop-buyer',
        sellerApiUrl: 'http://seller.local',
        sellerPayTo: SELLER_PAY_TO,
        bedrockModelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        maxGlobalBudgetUnits: parseUsdc('0.10'),
        now: () => NOW,
      },
    );
    expect(duplicateResult).toEqual({ taskId: 'task-w1', status: 'skipped' });

    // Simula falha sanitizando token Bearer e JWT cru se aparecerem na mensagem de erro
    const dynamicRawJwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTEifQ', 'sig_xyz'].join('.');
    await repo.createTask({
      taskId: 'task-w2',
      task: 'Falha',
      taskBudgetUnits: parseUsdc('0.05'),
      createdAt: NOW,
    });
    const failedResult = await processBuyerTask(
      { taskId: 'task-w2' },
      {
        repository: repo,
        bedrockClient,
        kmsClient: {
          send: vi.fn(() =>
            Promise.reject(new Error(`Upstream failed with Bearer secret123 and ${dynamicRawJwt}`)),
          ),
        },
        buyerKmsKeyId: 'alias/agentic-shop-buyer',
        sellerApiUrl: 'http://seller.local',
        sellerPayTo: SELLER_PAY_TO,
        bedrockModelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
        maxGlobalBudgetUnits: parseUsdc('0.10'),
        now: () => NOW,
      },
    );
    expect(failedResult).toEqual({ taskId: 'task-w2', status: 'failed' });
    const failed = await repo.getTaskStatus('task-w2');
    expect(failed?.errorMessage).toContain('Bearer [REDACTED]');
    expect(failed?.errorMessage).toContain('[REDACTED_JWT]');
    expect(failed?.errorMessage).not.toContain('secret123');
    expect(failed?.errorMessage).not.toContain('sig_xyz');

    await expect(
      processBuyerTask(
        { taskId: 'missing-task' },
        {
          repository: repo,
          bedrockClient,
          kmsClient,
          buyerKmsKeyId: 'alias/agentic-shop-buyer',
          sellerApiUrl: 'http://seller.local',
          sellerPayTo: SELLER_PAY_TO,
          bedrockModelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
          maxGlobalBudgetUnits: parseUsdc('0.10'),
          now: () => NOW,
        },
      ),
    ).rejects.toThrow(/Task not found/);
  });

  it('initializes lazy BuyerApiLambda handler and rejects unauthenticated requests with 401', async () => {
    const prevEnv = {
      TASKS_TABLE_NAME: process.env.TASKS_TABLE_NAME,
      PAYMENT_DECISIONS_TABLE_NAME: process.env.PAYMENT_DECISIONS_TABLE_NAME,
      BUYER_WORKER_FUNCTION_NAME: process.env.BUYER_WORKER_FUNCTION_NAME,
      COGNITO_USER_POOL_ID: process.env.COGNITO_USER_POOL_ID,
      COGNITO_APP_CLIENT_ID: process.env.COGNITO_APP_CLIENT_ID,
    };

    process.env.TASKS_TABLE_NAME = 'TasksTable';
    process.env.PAYMENT_DECISIONS_TABLE_NAME = 'PaymentDecisionsTable';
    process.env.BUYER_WORKER_FUNCTION_NAME = 'BuyerWorkerFunction';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TestPool';
    process.env.COGNITO_APP_CLIENT_ID = 'test-client-id';

    try {
      const verifier = createCognitoAccessTokenVerifier({
        userPoolId: 'us-east-1_TestPool',
        clientId: 'test-client-id',
      });
      await expect(verifier.verify('not-a-valid-jwt')).rejects.toThrow();

      const res = await apiLambdaHandler(makeApiGatewayV2Event('POST', '/tasks'));
      expect(res.statusCode).toBe(401);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          Reflect.deleteProperty(process.env, k);
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it('validates buyer API/worker env configs, stripTrailingSlashes and extractBearerToken', () => {
    expect(stripTrailingSlashes('https://api.example.test')).toBe('https://api.example.test');
    expect(stripTrailingSlashes('https://api.example.test/')).toBe('https://api.example.test');
    expect(stripTrailingSlashes('https://api.example.test/////')).toBe('https://api.example.test');
    expect(stripTrailingSlashes('////')).toBe('');
    expect(stripTrailingSlashes('')).toBe('');

    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Basic xyz')).toBeNull();
    expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');

    const apiCfg = loadBuyerApiConfig({
      TASKS_TABLE_NAME: 'Tasks',
      PAYMENT_DECISIONS_TABLE_NAME: 'Decisions',
      BUYER_WORKER_FUNCTION_NAME: 'Worker',
      COGNITO_USER_POOL_ID: 'us-east-1_abc',
      COGNITO_APP_CLIENT_ID: 'client123',
    });
    expect(apiCfg.defaultBudgetUsdc).toBe('0.05');

    const workerCfg = loadBuyerWorkerConfig({
      TASKS_TABLE_NAME: 'Tasks',
      PAYMENT_DECISIONS_TABLE_NAME: 'Decisions',
      BUYER_KMS_KEY_ID: 'alias/agentic-shop-buyer',
      SELLER_API_URL: 'https://api.example.test////',
      SELLER_PAY_TO: SELLER_PAY_TO,
      X402_NETWORK: BASE_SEPOLIA_NETWORK,
      BEDROCK_MODEL_ID: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    });
    expect(workerCfg.sellerApiUrl).toBe('https://api.example.test');

    expect(() =>
      loadBuyerWorkerConfig({
        TASKS_TABLE_NAME: 'Tasks',
        PAYMENT_DECISIONS_TABLE_NAME: 'Decisions',
        BUYER_KMS_KEY_ID: 'alias/agentic-shop-buyer',
        SELLER_API_URL: 'https://api.example.test',
        SELLER_PAY_TO: SELLER_PAY_TO,
        X402_NETWORK: 'eip155:8453',
        BEDROCK_MODEL_ID: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      }),
    ).toThrow();
  });
});
