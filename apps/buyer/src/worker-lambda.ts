import { parseUsdc } from '@agentic-shop/shared';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { runBuyerAgent, type BedrockConverseClient } from './agent.js';
import { loadBuyerWorkerConfig } from './config.js';
import { createKmsEvmSigner, type KmsSignerClient } from './kms-signer.js';
import { DynamoBuyerRepository, type BuyerRepository } from './repository.js';
import { createGuardedSellerClient, type FetchLike } from './x402-client.js';

const workerEventSchema = z.object({
  taskId: z.string().min(1),
});

export interface WorkerDependencies {
  readonly repository: BuyerRepository;
  readonly bedrockClient: BedrockConverseClient;
  readonly kmsClient: KmsSignerClient;
  readonly buyerKmsKeyId: string;
  readonly sellerApiUrl: string;
  readonly sellerPayTo: string;
  readonly bedrockModelId: string;
  readonly maxGlobalBudgetUnits: bigint;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => string;
}

export interface WorkerExecutionResult {
  readonly taskId: string;
  readonly status: 'completed' | 'failed' | 'skipped';
}

function toSafeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    // Evita vazar tokens Bearer, JWTs crus ou payloads de assinatura caso algum cliente externo os ecoe
    return error.message
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
      .slice(0, 300);
  }
  return 'Buyer worker failed unexpectedly';
}

/**
 * Executa uma tarefa assíncrona do agente comprador com injeção explícita de dependências.
 */
export async function processBuyerTask(
  rawEvent: unknown,
  deps: WorkerDependencies,
): Promise<WorkerExecutionResult> {
  const { taskId } = workerEventSchema.parse(rawEvent);
  const now = deps.now ?? (() => new Date().toISOString());

  const taskRecord = await deps.repository.getTaskRecord(taskId);
  if (!taskRecord) {
    throw new Error(`Task not found: ${taskId}`);
  }

  // Garante execução no máximo uma vez por taskId (idempotência contra entregas duplicadas)
  const claimed = await deps.repository.claimTaskExecution(taskId, now());
  if (!claimed) {
    return { taskId, status: 'skipped' };
  }

  try {
    const signer = await createKmsEvmSigner({
      keyId: deps.buyerKmsKeyId,
      kmsClient: deps.kmsClient,
    });

    const sellerClient = createGuardedSellerClient({
      sellerApiUrl: deps.sellerApiUrl,
      expectedPayTo: deps.sellerPayTo,
      maxGlobalBudgetUnits: deps.maxGlobalBudgetUnits,
      repository: deps.repository,
      signer,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      now,
    });

    const summary = await runBuyerAgent({
      taskId,
      userTask: taskRecord.task,
      modelId: deps.bedrockModelId,
      bedrockClient: deps.bedrockClient,
      sellerClient,
    });

    await deps.repository.completeTask(taskId, summary, now());
    return { taskId, status: 'completed' };
  } catch (error: unknown) {
    await deps.repository.failTask(taskId, toSafeErrorMessage(error), now());
    return { taskId, status: 'failed' };
  }
}

let cachedDeps: WorkerDependencies | undefined;

/**
 * Handler AWS Lambda da BuyerWorkerFunction (invocada assincronamente pela BuyerApiFunction).
 */
export async function handler(event: unknown): Promise<WorkerExecutionResult> {
  if (!cachedDeps) {
    const config = loadBuyerWorkerConfig();
    const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    cachedDeps = {
      repository: new DynamoBuyerRepository({
        docClient,
        tasksTableName: config.tasksTableName,
        paymentDecisionsTableName: config.paymentDecisionsTableName,
      }),
      bedrockClient: new BedrockRuntimeClient({}),
      kmsClient: new KMSClient({}),
      buyerKmsKeyId: config.buyerKmsKeyId,
      sellerApiUrl: config.sellerApiUrl,
      sellerPayTo: config.sellerPayTo,
      bedrockModelId: config.bedrockModelId,
      maxGlobalBudgetUnits: parseUsdc(config.maxBudgetUsdc),
    };
  }

  return processBuyerTask(event, cachedDeps);
}
