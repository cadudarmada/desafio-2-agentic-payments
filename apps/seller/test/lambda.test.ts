import { pathToFileURL } from 'node:url';
import {
  BASE_SEPOLIA_NETWORK,
  offersResponseSchema,
  paymentRequiredResponseSchema,
} from '@agentic-shop/shared';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { LambdaEvent } from '@hono/aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSellerApp } from '../src/app.js';
import { createLambdaHandler, handler } from '../src/lambda.js';
import { isMainModule, startSellerServer } from '../src/server.js';

const TEST_PAY_TO = '0x1111111111111111111111111111111111111111';

function makeApiGatewayV2Event(method: string, rawPath: string): LambdaEvent {
  return {
    version: '2.0',
    routeKey: `${method} ${rawPath}`,
    rawPath,
    rawQueryString: '',
    body: null,
    headers: { host: 'api.example.test' },
    requestContext: {
      accountId: '123456789012',
      apiId: 'seller-api',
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

function makeMockFacilitator(): FacilitatorClient {
  return {
    getSupported: vi.fn(async () =>
      Promise.resolve({
        kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_SEPOLIA_NETWORK }],
        extensions: [],
        signers: {},
      }),
    ),
    verify: vi.fn(async () => Promise.resolve({ isValid: true })),
    settle: vi.fn(async () =>
      Promise.resolve({
        success: true,
        transaction: '0x' + 'a'.repeat(64),
        network: BASE_SEPOLIA_NETWORK,
      }),
    ),
  };
}

describe('AWS Lambda adapter compatibility', () => {
  const originalPayTo = process.env.SELLER_PAY_TO;

  afterEach(() => {
    if (originalPayTo === undefined) {
      delete process.env.SELLER_PAY_TO;
    } else {
      process.env.SELLER_PAY_TO = originalPayTo;
    }
  });

  it('serves GET /ofertas (200) and GET /agregador/cupons (402) via API Gateway HTTP API v2 event', async () => {
    const app = createSellerApp({
      payTo: TEST_PAY_TO,
      facilitatorClient: makeMockFacilitator(),
    });
    const lambdaHandler = createLambdaHandler(app);

    const offersResult = await lambdaHandler(makeApiGatewayV2Event('GET', '/ofertas'));
    expect(offersResult.statusCode).toBe(200);
    const parsedOffers = offersResponseSchema.parse(JSON.parse(offersResult.body));
    expect(parsedOffers.paidEndpoints).toHaveLength(3);

    const unpaidResult = await lambdaHandler(makeApiGatewayV2Event('GET', '/agregador/cupons'));
    expect(unpaidResult.statusCode).toBe(402);

    const headers = unpaidResult.headers;
    const headerKey = Object.keys(headers).find((key) => key.toLowerCase() === 'payment-required');
    expect(headerKey).toBeDefined();
    const rawHeader = headerKey ? headers[headerKey] : undefined;
    const headerValue = typeof rawHeader === 'string' ? rawHeader : undefined;
    expect(headerValue).toBeTruthy();

    const decoded = decodePaymentRequiredHeader(headerValue ?? '');
    const validated = paymentRequiredResponseSchema.parse(decoded);
    expect(validated.accepts[0]?.network).toBe(BASE_SEPOLIA_NETWORK);
    expect(validated.accepts[0]?.amount).toBe('10000');
  });

  it('initializes default lazy handler from env vars and serves GET /ofertas', async () => {
    process.env.SELLER_PAY_TO = TEST_PAY_TO;
    const result = await handler(makeApiGatewayV2Event('GET', '/ofertas'));
    expect(result.statusCode).toBe(200);
  });
});

describe('Local Node server helper', () => {
  it('starts on ephemeral port, detects main module check, and shuts down cleanly', async () => {
    expect(isMainModule(undefined, 'file:///app/server.ts')).toBe(false);
    const samplePath = process.argv[1] ?? 'server.ts';
    expect(isMainModule(samplePath, pathToFileURL(samplePath).href)).toBe(true);

    const app = createSellerApp({
      payTo: TEST_PAY_TO,
      facilitatorClient: makeMockFacilitator(),
    });

    await new Promise<void>((resolve, reject) => {
      const server = startSellerServer({
        app,
        port: 0,
        onListen: ({ port }) => {
          expect(port).toBeGreaterThan(0);
          server.close((err) => {
            if (err) {
              reject(err);
              return;
            }
            resolve();
          });
        },
      });
    });
  });
});
