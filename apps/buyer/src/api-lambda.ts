import { parseUsdc } from '@agentic-shop/shared';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { Hono } from 'hono';
import { createBuyerApiApp, type WorkerDispatcher } from './api.js';
import { createCognitoAccessTokenVerifier } from './auth.js';
import { loadBuyerApiConfig } from './config.js';
import { DynamoBuyerRepository } from './repository.js';
import { createKmsWalletBalanceReader } from './wallet-balance.js';

export type BuyerApiLambdaHandler = ReturnType<typeof handle>;

export function createBuyerApiLambdaHandler(app: Hono): BuyerApiLambdaHandler {
  return handle(app);
}

export function createLambdaWorkerDispatcher(params: {
  readonly lambdaClient: Pick<LambdaClient, 'send'>;
  readonly functionName: string;
}): WorkerDispatcher {
  return {
    async dispatch(payload: { readonly taskId: string }): Promise<void> {
      await params.lambdaClient.send(
        new InvokeCommand({
          FunctionName: params.functionName,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify(payload), 'utf8'),
        }),
      );
    },
  };
}

let cachedHandler: BuyerApiLambdaHandler | undefined;

/**
 * Handler AWS Lambda da BuyerApiFunction (`POST /tasks`, `GET /tasks/:id`).
 */
export async function handler(event: LambdaEvent, lambdaContext?: LambdaContext) {
  if (!cachedHandler) {
    const config = loadBuyerApiConfig();
    const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const repository = new DynamoBuyerRepository({
      docClient,
      tasksTableName: config.tasksTableName,
      paymentDecisionsTableName: config.paymentDecisionsTableName,
    });
    const tokenVerifier = createCognitoAccessTokenVerifier({
      userPoolId: config.cognitoUserPoolId,
      clientId: config.cognitoAppClientId,
    });
    const workerDispatcher = createLambdaWorkerDispatcher({
      lambdaClient: new LambdaClient({}),
      functionName: config.buyerWorkerFunctionName,
    });
    const walletBalanceReader =
      config.buyerKmsKeyArn !== undefined
        ? createKmsWalletBalanceReader({
            kmsKeyId: config.buyerKmsKeyArn,
            kmsClient: new KMSClient({}),
            ...(config.baseSepoliaRpcUrl !== undefined ? { rpcUrl: config.baseSepoliaRpcUrl } : {}),
          })
        : undefined;

    const app = createBuyerApiApp({
      repository,
      tokenVerifier,
      workerDispatcher,
      maxGlobalBudgetUnits: parseUsdc(config.maxBudgetUsdc),
      defaultBudgetUsdc: config.defaultBudgetUsdc,
      ...(walletBalanceReader !== undefined ? { walletBalanceReader } : {}),
    });
    cachedHandler = createBuyerApiLambdaHandler(app);
  }

  return cachedHandler(event, lambdaContext);
}
