import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { Hono } from 'hono';
import { createSellerApp } from './app.js';
import { createSellerAccessTokenVerifier } from './auth.js';
import { DynamoCatalogStore } from './catalog-store.js';
import { loadSellerConfig } from './config.js';

export type SellerLambdaHandler = ReturnType<typeof handle>;

export function createLambdaHandler(app: Hono): SellerLambdaHandler {
  return handle(app);
}

let cachedHandler: SellerLambdaHandler | undefined;

/**
 * Handler AWS Lambda compatível com API Gateway HTTP API (Payload Format 2.0).
 * A configuração, o store DynamoDB opcional e o verificador Cognito são inicializados de forma lazy.
 */
export async function handler(event: LambdaEvent, lambdaContext?: LambdaContext) {
  if (!cachedHandler) {
    const config = loadSellerConfig();
    const catalogStore =
      config.catalogTableName !== undefined
        ? new DynamoCatalogStore({
            docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
            tableName: config.catalogTableName,
          })
        : undefined;

    const tokenVerifier =
      config.cognitoUserPoolId !== undefined && config.cognitoClientId !== undefined
        ? createSellerAccessTokenVerifier({
            userPoolId: config.cognitoUserPoolId,
            clientId: config.cognitoClientId,
          })
        : undefined;

    cachedHandler = createLambdaHandler(
      createSellerApp({
        payTo: config.payTo,
        network: config.network,
        facilitatorUrl: config.facilitatorUrl,
        ...(catalogStore !== undefined ? { catalogStore } : {}),
        ...(tokenVerifier !== undefined ? { tokenVerifier } : {}),
      }),
    );
  }
  return cachedHandler(event, lambdaContext);
}
