import { handle, type LambdaContext, type LambdaEvent } from '@hono/aws-lambda';
import type { Hono } from 'hono';
import { createSellerApp } from './app.js';
import { loadSellerConfig } from './config.js';

export type SellerLambdaHandler = ReturnType<typeof handle>;

export function createLambdaHandler(app: Hono): SellerLambdaHandler {
  return handle(app);
}

let cachedHandler: SellerLambdaHandler | undefined;

/**
 * Handler AWS Lambda compatível com API Gateway HTTP API (Payload Format 2.0).
 * A configuração é carregada de forma lazy na primeira invocação.
 */
export async function handler(event: LambdaEvent, lambdaContext?: LambdaContext) {
  cachedHandler ??= createLambdaHandler(createSellerApp(loadSellerConfig()));
  return cachedHandler(event, lambdaContext);
}
